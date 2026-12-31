import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Records } from '../server/contracts.js';
import { openRecords } from '../server/db/index.js';
import { claimDemoFolder } from '../server/demo.js';
import type { Secret, ServerId } from '../server/http/answers.js';
import { OwnCopy, type OwnCopyHooks } from '../server/own-copy.js';

const DAY = 24 * 60 * 60_000;
/** Noon, in whatever time zone the tests run. */
const NOON = new Date(2030, 5, 10, 12).getTime();
const KEY = 'jellyport-1.key';
const API_KEY = 'invented-api-key' as Secret;

let root: string;
let data: string;
let backups: string;
let records: Records;
const copies = new Set<OwnCopy>();
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'jellyport-own-copy-'));
  data = join(root, 'data');
  backups = join(data, 'backups');
  records = await openRecords({ data_dir: data, observe_only: false });
});
afterEach(async () => {
  vi.useRealTimers();
  for (const copy of copies) await copy.close();
  copies.clear();
  records.close();
  rmSync(root, { recursive: true, force: true });
});
function ownCopy(hooks: OwnCopyHooks = {}, folder = data) {
  const copy = new OwnCopy(folder, hooks);
  copies.add(copy);
  return copy;
}
/** One copy a day, from the first day on. */
function nights(count: number, from = 0) {
  for (let night = from; night < from + count; night++)
    expect(ownCopy({ now: () => NOON + night * DAY }).run().good).toBe(true);
}
const names = () => (existsSync(backups) ? readdirSync(backups).sort() : []);
const nameOf = (time: number) =>
  `jellyport-1.${new Date(time).toISOString().replace(/[:.]/g, '-')}.db`;
const cutShort = (path: string) => truncateSync(path, statSync(path).size - 4096);
/** Damage that only SQLite's own check finds: the settings can still be read. */
const lastPageEmpty = (path: string) =>
  writeFileSync(path, readFileSync(path).fill(0, statSync(path).size - 4096));
/** Damage that only the encrypted row shows: the file is sound, but not for this key. */
function forAnotherKey(path: string) {
  const db = new DatabaseSync(path);
  db.exec("UPDATE settings SET encrypted = zeroblob(120) WHERE name = 'first_start'");
  db.close();
}

describe('a copy', () => {
  it('is whole, can be used with the saved key, and holds what was last committed', async () => {
    const people = records.change((change) => [
      change.addPerson('juniper', null).person,
      change.addPerson('marlowe', null).person,
    ]);
    // Somebody else is in the middle of a change.
    const writer = new DatabaseSync(join(data, 'jellyport-1.db'));
    writer.exec("BEGIN IMMEDIATE; UPDATE people SET name = 'unfinished'");
    const status = ownCopy({ now: () => NOON }).run();
    writer.exec('ROLLBACK');
    writer.close();
    expect(status).toEqual({ at: new Date(NOON).toISOString(), good: true, kept: 1 });
    expect(names()).toEqual([nameOf(NOON)]);

    const restored = join(root, 'restored');
    mkdirSync(restored);
    copyFileSync(join(backups, nameOf(NOON)), join(restored, 'jellyport-1.db'));
    copyFileSync(join(data, KEY), join(restored, KEY));
    const again = await openRecords({ data_dir: restored, observe_only: false });
    try {
      expect(again.view()).toEqual(records.view());
      expect(again.view().people.map(({ name }) => name)).toEqual(['juniper', 'marlowe']);
      // An ID is never given twice, also after the database was restored.
      const next = again.change((change) => change.addPerson('sorrel', null).person);
      expect(people).not.toContain(next);
    } finally {
      again.close();
    }
  });

  it('carries the highest ID ever used', () => {
    const live = new DatabaseSync(join(data, 'jellyport-1.db'));
    records.change((change) => change.addPerson('juniper', null));
    live.exec('DELETE FROM people');
    live.close();
    ownCopy({ now: () => NOON }).run();
    const copy = new DatabaseSync(join(backups, nameOf(NOON)), { readOnly: true });
    expect(copy.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'people'").get()).toEqual({
      seq: 1,
    });
    copy.close();
  });

  it('can be read by nobody else, whatever the mask of the process', () => {
    const before = process.umask(0);
    const modes: number[] = [];
    const mode = (path: string) => statSync(path).mode & 0o777;
    try {
      ownCopy({ now: () => NOON, written: (path) => modes.push(mode(path)) }).run();
    } finally {
      process.umask(before);
    }
    expect([...modes, mode(join(backups, nameOf(NOON)))]).toEqual([0o600, 0o600]);
    expect(mode(backups)).toBe(0o700);
  });

  it('never brings the key along, nor anything in plain text that is secret', () => {
    records.change((change) =>
      change.saveSetting('emby', {
        state: 'connected',
        url: 'http://emby.test',
        key: API_KEY,
        server_id: 'emby-server' as ServerId<'emby'>,
      }),
    );
    nights(3);
    const key = readFileSync(join(data, KEY), 'utf8').trim();
    expect(names()).toHaveLength(3);
    for (const name of names()) {
      expect(name).toMatch(/\.db$/);
      const bytes = readFileSync(join(backups, name));
      for (const secret of [key, Buffer.from(key, 'base64url'), API_KEY])
        expect(bytes.includes(secret)).toBe(false);
    }
  });

  it('leaves the live database as it is', () => {
    const files = ['jellyport-1.db', 'jellyport-1.db-wal', KEY];
    const bytes = () => files.map((name) => readFileSync(join(data, name)));
    records.change((change) => change.addPerson('juniper', null));
    const before = bytes();
    ownCopy().run();
    expect(bytes()).toEqual(before);
    records.change((change) => change.addPerson('marlowe', null));
    expect(records.view().people).toHaveLength(2);
  });
});

describe('a damaged copy', () => {
  it.each([
    ['cut short', cutShort],
    ['damaged in one page', lastPageEmpty],
    ['for another key', forAnotherKey],
    ['empty', (path: string) => truncateSync(path, 0)],
  ])('that is %s is reported, is not counted, and costs no good one', (_, damage) => {
    nights(7);
    const good = names();
    const failed = NOON + 7 * DAY;
    const copy = ownCopy({ now: () => failed, written: damage });
    const reported = { at: new Date(failed).toISOString(), good: false, kept: 7 };
    expect(copy.run()).toEqual(reported);
    expect(copy.status()).toEqual(reported);
    expect(names()).toEqual([...good, `${nameOf(failed)}.damaged`]);
    // It is still known after a restart.
    const restarted = ownCopy({ now: () => failed + 1 });
    restarted.start();
    expect(restarted.status()).toEqual(reported);
    // Another one takes its place, and a good one ends it.
    ownCopy({ now: () => failed + DAY, written: damage }).run();
    expect(names()).toEqual([...good, `${nameOf(failed + DAY)}.damaged`]);
    nights(1, 9);
    expect(names()).toEqual([...good.slice(1), nameOf(NOON + 9 * DAY)]);
  });

  it('that went bad where it lies is not one of the seven', () => {
    nights(7);
    const all = names();
    lastPageEmpty(join(backups, all[3]!));
    const copy = ownCopy({ now: () => NOON + 6 * DAY + 1 });
    copy.start();
    expect(copy.status()).toMatchObject({ good: true, kept: 6 });
    nights(1, 7);
    // Seven good ones again, and none was given up for the damaged one.
    expect(names()).toEqual([...all, nameOf(NOON + 7 * DAY)]);
    nights(1, 8);
    expect(names()).toEqual([...all.slice(1), nameOf(NOON + 7 * DAY), nameOf(NOON + 8 * DAY)]);
    // It goes when it is older than the seventh good one.
    nights(3, 9);
    expect(names()).toHaveLength(7);
    expect(names()).not.toContain(all[3]);
  });

  it('that is the newest is reported at the start', () => {
    nights(2);
    cutShort(join(backups, nameOf(NOON + DAY)));
    const copy = ownCopy({ now: () => NOON + DAY + 1 });
    expect(copy.status()).toBeNull();
    copy.start();
    expect(copy.status()).toEqual({
      at: new Date(NOON + DAY).toISOString(),
      good: false,
      kept: 1,
    });
  });

  it('is all there is while the live key is gone, and nothing is removed', () => {
    nights(7);
    const good = names();
    const key = readFileSync(join(data, KEY));
    writeFileSync(join(data, KEY), randomBytes(32).toString('base64url'));
    for (const day of [7, 8, 9])
      expect(ownCopy({ now: () => NOON + day * DAY }).run()).toMatchObject({
        good: false,
        kept: 0,
      });
    expect(names().slice(0, 7)).toEqual(good);
    writeFileSync(join(data, KEY), key);
    expect(ownCopy({ now: () => NOON + 10 * DAY }).run()).toMatchObject({ good: true, kept: 7 });
  });
});

describe('the seven that are kept', () => {
  it('lose only the oldest to the eighth, and files of others stay', () => {
    mkdirSync(backups);
    const others = [
      'jellyport-1.db',
      'jellyport-1.2020-01-01.db',
      'my jellyport-1.2020-01-01T04-00-00-000Z.db',
      'jellyport-1.2020-01-01T04-00-00-000Z.db.old',
      'jellyport-1.2020-99-01T04-00-00-000Z.db',
      'notes.txt',
    ];
    for (const name of others) writeFileSync(join(backups, name), 'of somebody else');
    // The names of ours, but a folder and a link.
    mkdirSync(join(backups, nameOf(NOON - 9 * DAY)));
    symlinkSync(join(backups, 'notes.txt'), join(backups, nameOf(NOON - 8 * DAY)));
    const before = names();
    nights(7);
    const own = () => names().filter((name) => !before.includes(name));
    const seven = own();
    expect(seven).toHaveLength(7);
    nights(1, 7);
    expect(own()).toEqual([...seven.slice(1), nameOf(NOON + 7 * DAY)]);
    expect(names().filter((name) => before.includes(name))).toEqual(before);
    for (const name of others)
      expect(readFileSync(join(backups, name), 'utf8')).toBe('of somebody else');
  });

  it('are not all from a time when the clock was wrong', () => {
    nights(7, 3650);
    expect(ownCopy({ now: () => NOON }).run()).toMatchObject({ good: true, kept: 7 });
    expect(names()).toContain(nameOf(NOON));
    nights(1, 1);
    expect(names().slice(0, 2)).toEqual([nameOf(NOON), nameOf(NOON + DAY)]);
  });
});

describe('a copy that cannot be made', () => {
  it('leaves nothing behind and is reported', () => {
    records.close();
    rmSync(join(data, 'jellyport-1.db'));
    expect(ownCopy({ now: () => NOON }).run()).toEqual({
      at: new Date(NOON).toISOString(),
      good: false,
      kept: 0,
    });
    expect(names()).toEqual([]);
    expect(existsSync(join(data, 'jellyport-1.db'))).toBe(false);
  });

  it('makes no data folder and has no default for one', () => {
    const missing = join(root, 'missing');
    expect(ownCopy({}, missing).run().good).toBe(false);
    expect(existsSync(missing)).toBe(false);
    for (const empty of ['', ' '])
      expect(() => new OwnCopy(empty)).toThrow(
        expect.objectContaining({ code: 'data_dir_missing' }),
      );
  });

  it('never stops the start, also if the folder is no folder', () => {
    writeFileSync(backups, 'a file');
    const copy = ownCopy({ now: () => NOON });
    copy.start();
    expect(copy.status()).toMatchObject({ good: false, kept: 0 });
    expect(copy.run()).toMatchObject({ good: false, kept: 0 });
    expect(readFileSync(backups, 'utf8')).toBe('a file');
  });

  it.each(['start', 'run'] as const)('is cleared away by the next %s', (next) => {
    nights(1);
    for (const end of ['.new', '.new-journal'])
      writeFileSync(join(backups, nameOf(NOON - DAY) + end), 'half');
    ownCopy({ now: () => NOON })[next]();
    expect(names()).toEqual([nameOf(NOON)]);
  });

  /** Another process that makes copies of this database. It says one word when it has begun. */
  async function killed(body: string, after: number) {
    const url = JSON.stringify(
      pathToFileURL(join(import.meta.dirname, '../server/own-copy.ts')).href,
    );
    const script = join(root, 'run.mts');
    writeFileSync(
      script,
      `import { writeSync } from 'node:fs';
       import { OwnCopy } from ${url};
       ${body}`,
    );
    const child = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), script], {
      env: { ...process.env, FOLDER: data },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const gone = new Promise((resolve) => child.once('exit', resolve));
    await new Promise((resolve) => child.stdout.once('data', resolve));
    await new Promise((resolve) => setTimeout(resolve, after));
    child.kill('SIGKILL');
    await gone;
  }

  it('has no name of its own yet when the process is killed inside it', async () => {
    nights(1);
    // It stands still between writing the file and checking it, so the kill always lands there.
    await killed(
      `new OwnCopy(process.env.FOLDER, {
         written: () => {
           writeSync(1, 'inside');
           Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
         },
       }).run();`,
      0,
    );
    const left = names();
    expect(left).toHaveLength(2);
    expect(left.filter((name) => name.endsWith('.db'))).toEqual([nameOf(NOON)]);
    expect(left.filter((name) => name.endsWith('.db.new'))).toHaveLength(1);
    const copy = ownCopy();
    copy.start();
    expect(names()).toEqual([nameOf(NOON)]);
    expect(copy.status()).toMatchObject({ good: true, kept: 1 });
  });

  it('leaves no half file under its name, wherever the kill lands', async () => {
    records.change((change) => {
      for (let n = 0; n < 4000; n++) change.addPerson(`somebody-${n}-${'x'.repeat(400)}`, null);
    });
    for (let kill = 0; kill < 12; kill++) {
      await killed(
        `const copy = new OwnCopy(process.env.FOLDER);
         copy.run();
         writeSync(1, 'ready');
         for (;;) copy.run();`,
        3 + kill * 5,
      );
      for (const name of names().filter((name) => name.endsWith('.db'))) {
        const db = new DatabaseSync(join(backups, name), { readOnly: true });
        expect(db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
        expect(db.prepare('SELECT count(*) AS n FROM people').get()).toEqual({ n: 4000 });
        db.close();
      }
    }
    const copy = ownCopy();
    copy.start();
    expect(names().every((name) => name.endsWith('.db'))).toBe(true);
    expect(copy.status()).toMatchObject({ good: true });
    // A kill before the oldest was removed left eight. The next copy sees to it.
    expect(copy.run()).toMatchObject({ good: true, kept: 7 });
    expect(names()).toHaveLength(7);
  }, 60_000);
});

describe('the timer', () => {
  const at = (hour: number, minute = 0, day = 10) => new Date(2030, 5, day, hour, minute).getTime();
  async function wait(ms: number) {
    await vi.advanceTimersByTimeAsync(ms);
  }

  it('makes one copy after four at night, every night, and none after it was closed', async () => {
    vi.useFakeTimers({ now: at(3, 30) });
    // There is one from yesterday.
    ownCopy({ now: () => at(4, 1, 9) }).run();
    const copy = ownCopy();
    copy.start();
    copy.start();
    await wait(29 * 60_000);
    expect(names()).toHaveLength(1);
    await wait(2 * 60_000);
    expect(names()).toHaveLength(2);
    await wait(DAY - 5 * 60_000);
    expect(names()).toHaveLength(2);
    await wait(10 * 60_000);
    expect(names()).toHaveLength(3);
    await copy.close();
    expect(vi.getTimerCount()).toBe(0);
    await wait(3 * DAY);
    expect(names()).toHaveLength(3);
  });

  it('makes up for a missed night, also for the first', async () => {
    vi.useFakeTimers({ now: at(15) });
    const copy = ownCopy();
    copy.start();
    expect(names()).toEqual([]);
    await wait(60_000);
    expect(names()).toHaveLength(1);
    await copy.close();
    vi.setSystemTime(at(15, 0, 13));
    const later = ownCopy();
    later.start();
    await wait(60_000);
    expect(names()).toHaveLength(2);
  });

  it('tries again an hour after a failure, not every minute', async () => {
    vi.useFakeTimers({ now: at(15) });
    let tries = 0;
    const copy = ownCopy({ written: (path) => (tries++, cutShort(path)) });
    copy.start();
    await wait(50 * 60_000);
    expect(tries).toBe(1);
    await wait(20 * 60_000);
    expect(tries).toBe(2);
  });
});

describe('the folder of a demo', () => {
  async function startDemo(folder: string) {
    const claim = claimDemoFolder(folder);
    const opened = await openRecords({ data_dir: folder, observe_only: false });
    claim.seal();
    return opened;
  }

  it('is still accepted at the next start after a copy was made in it', async () => {
    const demo = join(root, 'demo');
    for (let start = 0; start < 3; start++) {
      const opened = await startDemo(demo);
      const copy = ownCopy({ now: () => NOON + start * DAY }, demo);
      copy.start();
      expect(copy.run()).toMatchObject({ good: true, kept: start + 1 });
      await copy.close();
      opened.close();
    }
  });

  it('is never what a copy makes of a real one', async () => {
    const refused = expect.objectContaining({ code: 'demo_folder_refused' });
    nights(1);
    records.close();
    expect(() => claimDemoFolder(data)).toThrow(refused);
    // Also when only the copies are left.
    for (const name of readdirSync(data))
      if (name !== 'backups') rmSync(join(data, name), { force: true });
    expect(() => claimDemoFolder(data)).toThrow(refused);

    // Nor a demo's folder whose mark somebody took away, once a copy was made there.
    const demo = join(root, 'demo');
    (await startDemo(demo)).close();
    rmSync(join(demo, 'jellyport-demo'));
    ownCopy({}, demo).run();
    expect(() => claimDemoFolder(demo)).toThrow(refused);
  });
});
