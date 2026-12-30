/**
 * Moving, copying and End Emby in the test world: `startWork` with the rules of `server/work/move.ts`,
 * the real transfer, and two nightly files that a test makes. For `tests-ts/work-move*.test.ts`.
 *
 *   const { work, files, ... } = await startMove();
 *   files.night();                                  // both files, from what is on the servers now
 *   const id = move('bramble', ['bramble', 1]);
 *   await work.settle();
 */
import type {
  CopySource,
  EmbyHistory,
  FileId,
  FileReady,
  Fingerprint,
  RunReading,
} from '../../server/contracts.js';
import type {
  AccountId,
  MediaServer,
  MovePair,
  PlainText,
  Refusal,
  ServerId,
  Slot,
  WorkId,
} from '../../server/http/answers.js';
import type { WorkCode } from '../../server/http/codes.js';
import type { MediaItem } from '../../server/media.js';
import { refuse } from '../../server/refuse.js';
import { transfer } from '../../server/transfer.js';
import { makeRules } from '../../server/work/make.js';
import {
  moveRules,
  turnOffRules,
  type MoveOptions,
  type NightlyFiles,
} from '../../server/work/move.js';
import type { StepRules, WorkPlans } from '../../server/work/engine.js';
import { startWork, type WorkOptions, type WorkWorld } from './work.js';
import type { Fault, World, WorldCall } from './world.js';

export const HOUR = 3600_000;
type NotReady = Extract<FileReady, { ready: false }>;
type Reason = NotReady['reason'];

const withSeriesIds = (titles: readonly MediaItem[]): MediaItem[] => {
  const series = new Map(titles.map((title) => [title.Id, title.ProviderIds]));
  return titles.map((title) => {
    const SeriesProviderIds = title.SeriesId ? series.get(title.SeriesId) : undefined;
    return structuredClone(SeriesProviderIds ? { ...title, SeriesProviderIds } : title);
  });
};
/** What each account on the pretend Emby has watched, as the real reader gives it. */
const watched = ({ emby }: World) =>
  new Map(
    [...emby.state.accounts.values()].map(({ id, marks }) => [
      id,
      withSeriesIds(emby.state.titles).flatMap(({ RunTimeTicks: _length, ...title }) => {
        const Played = marks.get(title.Id)?.Played === true && title.Type !== 'Series';
        const IsFavorite = marks.get(title.Id)?.IsFavorite === true;
        return Played || IsFavorite ? [{ ...title, UserData: { Played, IsFavorite } }] : [];
      }),
    ]),
  );

/** The two nightly classes, as far as a copy sees them. A file keeps what it was made from. */
export class PretendFiles implements NightlyFiles {
  private nights = 0;
  private readonly seen: Fingerprint[] = [];
  private newest: { history: FileReady; items: FileReady } = {
    history: { ready: false, reason: 'no_file', last_good_at: null },
    items: { ready: false, reason: 'no_file', last_good_at: null },
  };
  private readonly histories = new Map<
    FileId,
    { readonly at: number; readonly entries: ReturnType<typeof watched> }
  >();
  private readonly catalogs = new Map<
    FileId,
    { readonly at: number; readonly items: MediaItem[] }
  >();
  /** Which files were opened, in order. */
  readonly opened: { readonly file: FileId; readonly account?: string }[] = [];
  /** Runs while a history is being read. */
  meanwhile: (() => void) | null = null;

  constructor(
    private readonly world: () => World,
    private readonly now: () => number,
  ) {}

  /** Both files are made anew and read. `known`: the app has seen this very Emby file before. */
  night({
    made_at = this.now(),
    import_began_at = made_at,
    leave_out = [],
    fingerprint = `emby file ${this.nights + 1}`,
  }: {
    made_at?: number;
    import_began_at?: number;
    leave_out?: readonly string[];
    fingerprint?: Fingerprint;
  } = {}): void {
    this.nights++;
    const { emby, jellyfin } = this.world();
    const entries = watched(this.world());
    for (const name of leave_out) entries.delete(emby.state.get(name).id);
    const history = `history-${this.nights}` as FileId;
    const items = `items-${this.nights}` as FileId;
    this.histories.set(history, { at: made_at, entries });
    this.catalogs.set(items, { at: made_at, items: withSeriesIds(jellyfin.state.titles) });
    if (!this.seen.includes(fingerprint)) this.seen.push(fingerprint);
    const file = (id: FileId, fingerprint: Fingerprint): FileReady => ({
      ready: true,
      id,
      fingerprint,
      made_at: new Date(made_at).toISOString(),
      import_began_at: new Date(import_began_at).toISOString(),
    });
    this.newest = {
      history: file(history, fingerprint),
      items: file(items, `jellyfin file ${this.nights}`),
    };
  }
  /** From now on this file cannot be used. */
  spoil(which: 'history' | 'items', reason: Reason): void {
    this.newest[which] = { ready: false, reason, last_good_at: null };
  }

  /** This file is not there any more. */
  lose(file: string): void {
    if (!this.histories.delete(file as FileId) && !this.catalogs.delete(file as FileId))
      throw new Error('No such file.');
  }

  private old(at: number): boolean {
    return this.now() - at > 48 * HOUR;
  }
  private file(which: 'history' | 'items'): FileReady {
    const file = this.newest[which];
    return file.ready && this.old(Date.parse(file.made_at))
      ? { ready: false, reason: 'file_too_old', last_good_at: file.made_at }
      : file;
  }
  async ready() {
    return {
      history: this.file('history'),
      items: this.file('items'),
      known_history: this.known(),
    };
  }
  known = (): readonly Fingerprint[] => [...this.seen];

  async history(...[file, account]: Parameters<NightlyFiles['history']>) {
    this.opened.push({ file, account });
    await Promise.resolve();
    this.meanwhile?.();
    this.meanwhile = null;
    const found = this.histories.get(file);
    const no = (reason: Reason | 'account_not_in_file') => ({
      ok: false as const,
      refusal: refuse('history_not_ready', { reason, made_at: null }),
    });
    if (!found) return no('file_unreadable');
    if (this.old(found.at)) return no('file_too_old');
    const entries = found.entries.get(account);
    if (!entries) return no('account_not_in_file');
    const from: CopySource = {
      server_id: this.world().emby.state.id as ServerId<'emby'>,
      account_id: account,
    };
    const value: EmbyHistory = { file, made_at: new Date(found.at).toISOString(), from, entries };
    return { ok: true as const, value };
  }
  async items(...[file]: Parameters<NightlyFiles['items']>) {
    this.opened.push({ file });
    const found = this.catalogs.get(file);
    if (!found || this.old(found.at))
      return {
        ok: false as const,
        refusal: refuse('items_not_ready', { reason: 'file_too_old', made_at: null }),
      };
    return {
      ok: true as const,
      value: {
        file,
        made_at: new Date(found.at).toISOString(),
        server_id: this.world().jellyfin.state.id as ServerId<'jellyfin'>,
        items: found.items,
      },
    };
  }
}

export interface MoveWorldOptions extends Pick<WorkOptions, 'timeoutMs'> {
  /** Other files than the pretended ones. */
  readonly files?: (work: () => WorkWorld) => NightlyFiles;
  /**
   * For a copy that opens its client, sends nothing, and is done again by the same step. The guard of
   * `work.ts` counts `openTransfer` by itself and does not see that nothing followed. The guard of
   * the copy, which asks the same, stays.
   */
  readonly reopens?: true;
  /** The rules of 2.6 for the work `turn_off`, put beside those of End Emby. */
  readonly turn_off?: StepRules<'turn_off'>;
  readonly plans?: WorkPlans;
  /** The table with the mistake: the `make_account` of `makeRules`. */
  readonly wrong_make_account?: true;
}

export async function startMove(options: MoveWorldOptions = {}) {
  let work: WorkWorld | null = null;
  const now = () => work?.now() ?? Date.now();
  const files = new PretendFiles(() => work!.world, now);
  const used = options.files?.(() => work!) ?? files;
  const hooks: {
    /** Runs when a copy has its result, before that is written down. */
    copied: (() => void) | null;
  } = { copied: null };
  let bot: MoveOptions['discord'] | null = null;
  work = await startWork({
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    sends: options.reopens ? [] : ['openTransfer'],
    more({ records, gate, discord, guard }) {
      bot = discord;
      /** What a reading of 2.1 does: a whole list, and then it is saved. */
      const read: RunReading = async (service) => {
        if (service === 'discord') throw new Error('Not asked for here.');
        const list = await gate.accounts(service);
        if (!list.whole) return { ok: false, refusal: list.refusal };
        work!.read(service);
        return { ok: true, value: { at: list.read_at } };
      };
      const make = makeRules({ gate, discord, read, unanswered: () => 0, now });
      const rules = moveRules({
        gate,
        discord,
        transfer: guard(
          {
            ...transfer,
            async copy(request: Parameters<typeof transfer.copy>[0]) {
              const result = await transfer.copy(request);
              hooks.copied?.();
              return result;
            },
          },
          ['copy'],
        ),
        files: used,
        read,
        make,
        now,
        log: (line) => void work!.log.push(line),
      });
      return {
        plans: {
          move: rules.move,
          copy: rules.copy_again,
          end_emby: rules.end_emby,
          ...options.plans,
        },
        rules: {
          make_account: options.wrong_make_account ? make.make_account : rules.make_account,
          apply_template: make.apply_template,
          copy: rules.copy,
          turn_off: options.turn_off
            ? turnOffRules(rules.turn_off, options.turn_off)
            : rules.turn_off,
          send_emby_off: rules.send_emby_off,
        },
      };
    },
  });
  const it = work;
  it.records.change((change) => change.saveSetting('folders', it.world.folder_pairs));

  const id = <S extends MediaServer>(server: S, name: string) => {
    const found = it.records
      .view()
      .accounts.find((account) => account.server === server && account.name === name);
    if (!found) throw new Error('No such account.');
    return found.id as AccountId<S>;
  };
  const create = <K extends 'move' | 'copy' | 'end_emby'>(
    kind: K,
    person: string,
    pairs: readonly MovePair[],
  ): WorkId =>
    it.create({
      person_id: it.person(person).id,
      kind,
      asked: { pairs },
      by: 'owner',
      request_id: `request-${Math.random()}`,
    } as Parameters<typeof it.create>[0]);
  /** An account by its name; a slot, alone or with a typed name, for one that is to be made. */
  type To = string | Slot | readonly [Slot, PlainText];
  const pair = ([emby, to]: readonly [string, To]): MovePair => ({
    emby: id('emby', emby),
    jellyfin:
      typeof to === 'string'
        ? id('jellyfin', to)
        : typeof to === 'number'
          ? { slot: to, typed_name: null }
          : { slot: to[0], typed_name: to[1] },
  });
  type Pairs = readonly (readonly [string, To])[];

  return {
    work: it,
    files,
    hooks,
    /** The Discord module of now: another one after each start. */
    get discord() {
      return bot!;
    },
    id,
    pair,
    create,
    move: (person: string, ...pairs: Pairs) => create('move', person, pairs.map(pair)),
    copy: (person: string, ...pairs: Pairs) => create('copy', person, pairs.map(pair)),
    endEmby: (person: string, ...pairs: Pairs) => create('end_emby', person, pairs.map(pair)),

    /** Both accounts of this name are theirs, in this slot. */
    linkBoth(name: string, person = name, slot: Slot = 1): void {
      it.link('emby', name, person, slot);
      it.link('jellyfin', name, person, slot);
    },
    record: (server: MediaServer, name: string) =>
      it.records
        .view()
        .accounts.find((account) => account.server === server && account.name === name)!,
    emby: (name: string) => it.world.emby.state.get(name),
    jellyfin: (name: string) => it.world.jellyfin.state.get(name),
    /** The titles with this mark on Jellyfin, by name. */
    marked(name: string, mark: 'Played' | 'IsFavorite' = 'Played'): string[] {
      const { state } = it.world.jellyfin;
      const { marks } = state.get(name);
      return state.titles
        .filter((title) => marks.get(title.Id)?.[mark] === true)
        .map(({ Name }) => Name!)
        .sort();
    },
    /** Those that a copy from this Emby account can bring: they are once on Jellyfin. */
    expected(name: string, mark: 'Played' | 'IsFavorite' = 'Played'): string[] {
      const { emby, jellyfin } = it.world;
      const { marks } = emby.state.get(name);
      return emby.state.titles
        .filter(({ Id }) => marks.get(Id)?.[mark] === true)
        .map(({ Name }) => Name!)
        .filter((title) => jellyfin.state.titles.filter(({ Name }) => Name === title).length === 1)
        .sort();
    },
    watch(name: string, title: string): void {
      const { state } = it.world.emby;
      state
        .get(name)
        .marks.set(state.titles.find(({ Name }) => Name === title)!.Id, { Played: true });
    },
    /** What was written: without sessions, and without what Discord is sent at every start. */
    writes: (...calls: WorldCall['call'][]) =>
      it.world.writes.filter(({ call, session }) =>
        calls.length ? calls.includes(call) : !session && call !== 'set_commands',
      ),
    fault: (
      service: 'emby' | 'jellyfin',
      call: WorldCall['call'],
      fault: Fault,
      rest: { readonly skip?: number; readonly times?: number } = {},
    ) => it.world.inject({ service, call, fault, ...rest }),
    stopped: (id: WorkId): Refusal<WorkCode> | null => it.work(id).facts.stopped,
    tryAgain: async (id: WorkId, names: Parameters<typeof it.engine.again>[1] = null) => {
      const answer = it.engine.again(id, names);
      await it.engine.idle();
      return answer;
    },
    /** "Leave it" of 2.3: the work ends and its step stays `unknown`. */
    leave: (id: WorkId) =>
      it.records.change((change) =>
        change.endWork(id, { state: 'stopped', refusal: refuse('result_unknown') }),
      ),
  };
}
export type MoveWorld = Awaited<ReturnType<typeof startMove>>;
