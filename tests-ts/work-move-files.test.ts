/**
 * End Emby with files on disk that the real readers open (I), and both kinds of `turn_off` in the one
 * table of the engine.
 */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { FileId, FileReady, Fingerprint } from '../server/contracts.js';
import { readSnapshotHistory } from '../server/emby-snapshot-reader.js';
import type { ServerId } from '../server/http/answers.js';
import { importPluginBackup } from '../server/plugin-backup.js';
import { importJellyfinBackupCatalog } from '../server/jellyfin-backup-reader.js';
import {
  buildJellyfinCatalogIndex,
  readJellyfinCatalogCandidates,
} from '../server/jellyfin-catalog-index.js';
import type { MediaItem } from '../server/media.js';
import { refuse } from '../server/refuse.js';
import type { StepRules } from '../server/work/engine.js';
import { turnOffRules, type NightlyFiles } from '../server/work/move.js';
import { startMove, type MoveWorld } from './fixtures/move.js';
import { MINUTE, type WorkWorld } from './fixtures/work.js';

const NAME = 'juniper';
const NEW = 'The ivory anchor 9';

let m: MoveWorld;
afterEach(() => m.work.close());

/** What the two nightly classes do with a file, with the readers they use. */
class RealFiles implements NightlyFiles {
  private n = 0;
  private readonly seen: Fingerprint[] = [];
  private readonly read = new Map<
    string,
    { readonly made_at: string; readonly identities: Record<string, number> }
  >();
  private history_file: FileReady = { ready: false, reason: 'no_file', last_good_at: null };
  private items_file: FileReady = { ready: false, reason: 'no_file', last_good_at: null };
  constructor(private readonly work: () => WorkWorld) {}

  private path = (id: string) => join(this.work().world.folders.snapshots, `${id}.db`);

  /** Emby and Jellyfin make their backups at this time, and both are read. */
  async night(at: number): Promise<void> {
    const { world } = this.work();
    this.n++;
    world.files.makeEmby({ at: new Date(at) });
    world.files.makeJellyfin({ at: new Date(at) });
    const [history, items] = [`history-${this.n}`, `items-${this.n}`];
    const { identities, backup_fingerprint } = await importPluginBackup(
      world.files.emby_folder,
      this.path(history),
      world.emby.state.id,
    );
    const made_at = new Date(at).toISOString();
    this.read.set(history, { made_at, identities });
    const archives = readdirSync(world.files.jellyfin_folder).sort();
    await importJellyfinBackupCatalog(
      join(world.files.jellyfin_folder, archives.at(-1)!),
      this.path(items),
      { requireFreshBackup: true },
    );
    await buildJellyfinCatalogIndex(this.path(items));
    const file = (id: string, fingerprint: Fingerprint): FileReady => ({
      ready: true,
      id: id as FileId,
      fingerprint,
      made_at,
      import_began_at: new Date(at + MINUTE).toISOString(),
    });
    this.seen.push(backup_fingerprint);
    this.history_file = file(history, backup_fingerprint);
    this.items_file = file(items, `items ${this.n}`);
  }
  async ready() {
    return { history: this.history_file, items: this.items_file, known_history: this.known() };
  }
  known = () => [...this.seen];

  async history(...[file, account]: Parameters<NightlyFiles['history']>) {
    const { made_at, identities } = this.read.get(file)!;
    if (!Object.hasOwn(identities, account))
      return {
        ok: false as const,
        refusal: refuse('history_not_ready', { reason: 'account_not_in_file', made_at: null }),
      };
    const { items } = readSnapshotHistory(this.path(file), account, identities, 'played_favorites');
    const from = {
      server_id: this.work().world.emby.state.id as ServerId<'emby'>,
      account_id: account,
    };
    return { ok: true as const, value: { file, made_at, from, entries: items } };
  }
  async items(...[file, history]: Parameters<NightlyFiles['items']>) {
    const items: MediaItem[] = await readJellyfinCatalogCandidates(this.path(file), [
      ...history.entries,
    ]);
    const server_id = this.work().world.jellyfin.state.id as ServerId<'jellyfin'>;
    return { ok: true as const, value: { file, made_at: history.made_at, server_id, items } };
  }
}

describe('End Emby with real files', () => {
  it('reads what a disabled account has watched from the backup of the next night', async () => {
    let files!: RealFiles;
    m = await startMove({ files: (work) => (files = new RealFiles(work)) });
    const { work } = m;
    m.linkBoth(NAME);
    const real_now = Date.now();
    // A backup is read when it is six minutes old, by the clock of this machine. So the work is in
    // the past, and the second backup is made after it.
    await files.night(real_now - 60 * MINUTE);
    await work.later(-30 * MINUTE);
    const first = m.copy(NAME, [NAME, NAME]);
    await work.settle();
    expect(work.work(first).state).toBe('done');
    const id = m.endEmby(NAME, [NAME, NAME]);
    await work.settle();
    expect(work.work(id)).toMatchObject({ state: 'waiting', waits_for: 'next_emby_file' });
    expect(m.emby(NAME).policy.IsDisabled).toBe(true);
    expect(m.marked(NAME)).not.toContain(NEW);

    m.watch(NAME, NEW);
    await files.night(real_now - 10 * MINUTE);
    await work.settle();
    expect(work.work(id).code).toBeNull();
    expect(work.steps(id)).toEqual(['turn_off done', 'send_emby_off done', 'copy done']);
    expect(m.marked(NAME)).toEqual(expect.arrayContaining([NEW, ...m.expected(NAME)]));
    // Everything came from the file: Emby was asked for no title.
    expect(
      work.world.calls.filter(({ service, call }) => service === 'emby' && call === 'titles'),
    ).toEqual([]);
    expect(work.world.files.changes()).toEqual([]);
  });
});

describe('the one table of the engine', () => {
  it('has the rules of End Emby and those of the work `turn_off` side by side', async () => {
    const asked: string[] = [];
    const other: StepRules<'turn_off'> = {
      lane: 'other',
      independent: true,
      first_facts: (item) => ({ item, planned: null, is_on: null }),
      relies_on: () => null,
      async check({ work }) {
        asked.push(work.kind);
        return { how: 'stop', refusal: refuse('unexpected') };
      },
      async settle() {
        throw new Error('Nothing of it was sent.');
      },
    };
    m = await startMove({
      turn_off: other,
      plans: {
        turn_off: {
          steps: () => [{ n: 1, action: 'turn_off', item: 0 }],
          reason_gone: () => null,
          may_try_again: () => false,
        },
      },
    });
    m.linkBoth(NAME);
    m.files.night();
    const copy = m.copy(NAME, [NAME, NAME]);
    await m.work.settle();
    expect(m.work.work(copy).state).toBe('done');
    const ending = m.endEmby(NAME, [NAME, NAME]);
    await m.work.settle();
    expect(m.work.steps(ending)[0]).toBe('turn_off done');
    expect(asked).toEqual([]);
    const off = m.work.create({
      person_id: m.work.person(NAME).id,
      kind: 'turn_off',
      asked: { accounts: [m.id('jellyfin', NAME)], because: 'owner' },
      by: 'owner',
      request_id: 'request-off',
    });
    await m.work.settle();
    expect(asked).toEqual(['turn_off']);
    expect(m.work.work(off)).toMatchObject({ state: 'stopped', code: 'unexpected' });
    expect(m.jellyfin(NAME).policy.IsDisabled).toBe(false);
  });

  /** Two new accounts for one person, with free access. */
  async function moveOfTwo(options: Parameters<typeof startMove>[0]) {
    m = await startMove(options);
    m.work.keep('fenwick', 'free');
    m.work.link('emby', 'fenwick', 'fenwick', 1);
    m.work.link('emby', 'fenwick_2', 'fenwick', 2);
    m.files.night();
    const id = m.move('fenwick', ['fenwick', [1, 'first']], ['fenwick_2', [2, 'second']]);
    await m.work.settle();
    return id;
  }
  const made = () => m.writes('make_account').map(({ target }) => target);

  it('with the `make_account` of `moveRules` lets a move do both accounts', async () => {
    const id = await moveOfTwo({});
    expect(m.work.work(id)).toMatchObject({ state: 'done', code: null });
    expect(made()).toEqual(['first', 'second']);
    expect(m.work.log).toEqual([]);
  });

  it('with that of `makeRules` stops a move at its first copy, and says why', async () => {
    const id = await moveOfTwo({ wrong_make_account: true });
    expect(m.work.log).toContain(`unexpected work/copy ${id} WrongMakeAccount`);
    // A fault is tried again for an hour, like every other.
    for (let n = 0; n < 8; n++) await m.work.later(10 * MINUTE);
    expect(m.work.work(id)).toMatchObject({ state: 'stopped', code: 'unexpected' });
    expect(made()).toEqual(['first']);
    expect(m.writes('set_marks')).toEqual([]);
  });

  it('asks the rules of its own work what came of a request, and what was lost', () => {
    const seen: string[] = [];
    const rules = (name: string) =>
      ({
        lane: 'other',
        first_facts: (item: number) => ({ item, planned: null, is_on: null }),
        relies_on: () => void seen.push(`${name} relies_on`),
        check: () => void seen.push(`${name} check`),
        settle: () => void seen.push(`${name} settle`),
        lost: () => void seen.push(`${name} lost`),
      }) as unknown as StepRules<'turn_off'>;
    const both = turnOffRules(rules('end'), rules('off'));
    for (const kind of ['end_emby', 'turn_off'] as const) {
      const work = { kind } as never;
      const records = { work: () => work } as never;
      both.relies_on(records, work, 0);
      void both.check({ work } as never);
      void both.settle!({ work_id: 1 } as never, records);
      both.lost!(records, { work_id: 1 } as never);
    }
    const all = ['relies_on', 'check', 'settle', 'lost'];
    expect(seen).toEqual([
      ...all.map((name) => `end ${name}`),
      ...all.map((name) => `off ${name}`),
    ]);
  });
});
