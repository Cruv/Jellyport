/**
 * One process for each data folder: `server/db/lock.ts`. The second process is a real one wherever
 * the operating system decides.
 */
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Records } from '../server/contracts.js';
import { openRecords } from '../server/db/index.js';
import { MIGRATIONS } from '../server/db/migrations.js';
import { takeLock, type Lock } from '../server/db/lock.js';
import { openDataFolder } from '../server/db/open.js';
import { claimDemoFolder, refuseDemoData } from '../server/demo.js';
import { createApp, type AppOptions } from '../server/main.js';
import { OwnCopy } from '../server/own-copy.js';
import { startupFailureDetail, StartError } from '../server/startup.js';
import { runCommand } from './fixtures/command.js';
import { startProcess, startWholeApp, stopAll } from './fixtures/db-lock.js';
import { materializeOldVolume } from './fixtures/old-volume/index.js';
import { startRoutes } from './fixtures/routes.js';

vi.setConfig({ testTimeout: 60_000 });

const LOCK = 'jellyport-1.lock';
const REFUSED = 'already_running';
/** What lies in the folder while the app runs on it, and once it is closed. */
const CLOSED = ['jellyport-1.db', 'jellyport-1.key', LOCK];
const OPEN = ['jellyport-1.db', 'jellyport-1.db-shm', 'jellyport-1.db-wal', ...CLOSED.slice(1)];

let root: string;
let folder: string;
const closing: (() => unknown)[] = [];
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'jellyport-lock-'));
  folder = join(root, 'data');
});
afterEach(async () => {
  await stopAll();
  for (const close of closing.splice(0).reverse()) await close();
  rmSync(root, { recursive: true, force: true });
});

/** Opens the records in the process of the test, which holds them until the test is over. */
async function open(observe_only = false, data_dir = folder): Promise<Records> {
  const records = await openRecords({ data_dir, observe_only });
  closing.push(() => records.close());
  return records;
}
/** `open`, or the code of the failure. What was opened is closed at once. */
async function tryHere(data_dir = folder): Promise<string> {
  try {
    (await openRecords({ data_dir, observe_only: false })).close();
    return 'open';
  } catch (error) {
    return String((error as { code?: unknown }).code);
  }
}
/** As a person does it. A write in this process would itself free the lock that it holds. */
const writeFileByAnother = (path: string, line: string) =>
  execFileSync('/bin/sh', ['-c', 'echo "$1" > "$2"', 'sh', line, path]);
const names = (path = folder) => readdirSync(path).sort();
/**
 * Every file with its times and content. The lock is only looked at from outside, because reading
 * it here would free it if this process holds it.
 */
const all = (path = folder) =>
  readdirSync(path, { recursive: true, encoding: 'utf8' })
    .sort()
    .map((name) => {
      const file = join(path, name);
      const { ino, mode, size, mtimeMs } = lstatSync(file);
      const whole = lstatSync(file).isFile() && name !== LOCK;
      return [name, ino, mode, size, mtimeMs, whole && readFileSync(file, 'latin1')];
    });

describe('a second process on a data folder', () => {
  it.each([
    ['an app beside an app', false, false],
    ['an observe-only start beside an app', false, true],
    ['an app beside an observe-only start', true, false],
  ])('is refused: %s', async (_title, holds, observe_only) => {
    await open(holds);
    const second = await startProcess();
    const before = all();
    const asked = Date.now();
    expect(await second.open(folder, { observe_only })).toBe(REFUSED);
    // It waits a second for two starts at the same moment, and no longer: it hears no signal yet.
    expect(Date.now() - asked).toBeLessThan(5_000);
    expect(all()).toEqual(before);
    expect(names()).toEqual(OPEN);
    closing.pop()!();
    expect(await second.open(folder, { observe_only })).toBe('open');
  });

  it('is refused in the same process too, and that does not free the folder for others', async () => {
    await open();
    expect(await tryHere()).toBe(REFUSED);
    expect(await (await startProcess()).open(folder)).toBe(REFUSED);
  });

  it('gets in at once after the first was killed', async () => {
    const second = await startProcess();
    for (let round = 0; round < 3; round++) {
      const first = await startProcess();
      expect(await first.open(folder)).toBe('open');
      await first.kill();
      expect(await second.open(folder)).toBe('open');
      await second.close();
    }
  });

  it('is refused while the first is paused', async () => {
    const [first, second] = await Promise.all([startProcess(), startProcess()]);
    expect(await first.open(folder)).toBe('open');
    first.pause();
    expect(await second.open(folder)).toBe(REFUSED);
    first.resume();
    expect(await first.close()).toBe('closed');
    expect(await second.open(folder)).toBe('open');
  });

  it('is refused for as long as the first has its records, also after garbage was collected', async () => {
    const [first, second] = await Promise.all([startProcess(), startProcess()]);
    expect(await first.open(folder)).toBe('open');
    expect(await first.collect()).toBe('collected');
    expect(await second.open(folder)).toBe(REFUSED);
  });

  it('gets in if the first closes within a second', async () => {
    const [first, second] = await Promise.all([startProcess(), startProcess()]);
    expect(await first.open(folder)).toBe('open');
    const answer = second.open(folder);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await first.close()).toBe('closed');
    expect(await answer).toBe('open');
  });
});

describe('two first starts', () => {
  it('at the same moment: one makes the records, and the other changes nothing', async () => {
    const both = await Promise.all([startProcess(), startProcess()]);
    for (let round = 0; round < 8; round++) {
      const data_dir = join(root, `round-${round}`);
      const answers = await Promise.all(both.map((one) => one.open(data_dir)));
      // The first still holds the folder here, so the other did not come in after it.
      expect(answers.toSorted()).toEqual([REFUSED, 'open']);
      expect(names(data_dir)).toEqual(OPEN);
      await both[answers.indexOf('open')]!.close();
      expect(names(data_dir)).toEqual(CLOSED);
      // The key and the database belong together.
      expect(await tryHere(data_dir)).toBe('open');
    }
  });

  it.each([
    ['without an old version', 1, false],
    ['without an old version', 2, false],
    ['with an old version', 1, true],
    ['with an old version', 4, true],
    ['with an old version', 8, true],
  ] as const)(
    '%s, the first held after step %i: it finishes, and the other changes nothing',
    async (_title, stop_after, old) => {
      if (old) materializeOldVolume('full', folder);
      const [first, second] = await Promise.all([startProcess(), startProcess()]);
      expect(await first.open(folder, { stop_after })).toBe('stopped');
      const before = all();
      expect(before.map(([name]) => name)).toContain(LOCK);
      expect(await second.open(folder)).toBe(REFUSED);
      expect(all()).toEqual(before);
      expect(await first.goOn()).toBe('open');
      await first.close();
      expect(names().filter((name) => name.startsWith('jellyport-1'))).toEqual(CLOSED);
      expect(await second.open(folder)).toBe('open');
    },
  );
});

describe('the lock file', () => {
  const lock = () => join(folder, LOCK);

  it('is private and empty, has no other file beside it, and stays', async () => {
    const records = await open();
    expect(statSync(lock()).mode & 0o777).toBe(0o600);
    expect(statSync(lock()).size).toBe(0);
    expect(names()).toEqual(OPEN);
    const { ino } = statSync(lock());
    records.close();
    expect(names()).toEqual(CLOSED);
    expect(statSync(lock())).toMatchObject({ ino, size: 0 });
  });

  it.skipIf(process.getuid?.() === 0).each([
    ['cannot be written', 0o400],
    ['cannot be read', 0o000],
  ])('that %s is a failed start, and not a folder without a lock', async (_title, mode) => {
    mkdirSync(folder);
    writeFileSync(lock(), '');
    chmodSync(lock(), mode);
    // The code that says so for every other file of the folder.
    expect(await tryHere()).toBe('EACCES');
    expect(names()).toEqual([LOCK]);
    chmodSync(lock(), 0o600);
    expect(await tryHere()).toBe('open');
  });

  it.skipIf(process.getuid?.() === 0)('that cannot be made is a failed start', async () => {
    mkdirSync(folder);
    chmodSync(folder, 0o500);
    try {
      expect(await tryHere()).toBe('EACCES');
    } finally {
      chmodSync(folder, 0o700);
    }
    expect(names()).toEqual([]);
  });

  it('with a text in it does not stop the start, and holds the folder all the same', async () => {
    mkdirSync(folder);
    writeFileSync(lock(), 'Somebody wrote a line in here.\n');
    await open();
    expect(statSync(lock()).size).toBe(0);
    expect(await (await startProcess()).open(folder)).toBe(REFUSED);
  });

  it.each([
    ['another text', Buffer.from('x')],
    ['zeros', Buffer.alloc(5_000)],
    ['the beginning of a database', Buffer.from('SQLite format 3\0')],
    ['half a database', 'half'],
    ['a database', 'whole'],
  ])('with %s in it does not stop the start either', async (_title, content) => {
    mkdirSync(folder);
    const other = join(root, 'other.db');
    const db = new DatabaseSync(other);
    db.exec('CREATE TABLE a (b)');
    db.close();
    const whole = readFileSync(other);
    const bytes = content === 'half' ? whole.subarray(0, whole.length / 2) : whole;
    writeFileSync(lock(), typeof content === 'string' ? bytes : content);
    expect(await tryHere()).toBe('open');
  });

  it('is still held after this process tried again, whatever somebody wrote in it', async () => {
    const second = await startProcess();
    await open();
    for (let round = 0; round < 20; round++) {
      writeFileByAnother(lock(), 'Somebody wrote a line in here.');
      // Both at once: the second would get in as soon as the try here had freed the lock.
      expect(await Promise.all([second.open(folder), tryHere()])).toEqual([REFUSED, REFUSED]);
    }
    expect(await second.open(folder)).toBe(REFUSED);
  });

  it('with a text in it lets exactly one of two starts at the same moment in', async () => {
    const both = await Promise.all([startProcess(), startProcess()]);
    for (let round = 0; round < 4; round++) {
      folder = join(root, `round-${round}`);
      mkdirSync(folder);
      writeFileSync(lock(), 'Somebody wrote a line in here.\n');
      const answers = await Promise.all(both.map((one) => one.open(folder)));
      expect(answers.toSorted()).toEqual([REFUSED, 'open']);
      await both[answers.indexOf('open')]!.close();
    }
  });

  it.each(['a link to the key', 'a link to nothing', 'a folder'])(
    'that is %s is refused by its name, and nothing is touched',
    async (what) => {
      expect(await tryHere()).toBe('open');
      const nothing = join(root, 'nothing');
      rmSync(lock());
      if (what === 'a folder') mkdirSync(lock());
      else symlinkSync(what === 'a link to nothing' ? nothing : 'jellyport-1.key', lock());
      const before = all();
      const { code, said } = await startWholeApp(folder);
      expect(code).toBe(1);
      expect(said).toBe(
        `Jellyport could not start. ${startupFailureDetail(new StartError('lock_not_a_file'))}\n`,
      );
      expect(said).toContain(LOCK);
      // The key and all else, to the byte.
      expect(all()).toEqual(before);
      expect(existsSync(nothing)).toBe(false);
      rmSync(lock(), { recursive: true });
      expect(await tryHere()).toBe('open');
    },
  );

  it('is held by nothing that only looks like a lock', () => {
    // @ts-expect-error Only `takeLock` makes one.
    const made_up: Lock = { close() {}, isOpen: false };
    // @ts-expect-error Nor is a connection one.
    const connection: Lock = new DatabaseSync(':memory:');
    connection.close();
    expect(made_up).toBeDefined();
  });

  it('is free again, in the same process, after a start that failed later', async () => {
    expect(await tryHere()).toBe('open');
    const key = join(folder, 'jellyport-1.key');
    copyFileSync(key, join(root, 'key'));
    rmSync(key);
    expect(await tryHere()).toBe('key_missing');
    writeFileSync(key, 'not a key');
    expect(await tryHere()).toBe('key_does_not_fit');
    copyFileSync(join(root, 'key'), key);
    const broken = { version: 2, up: () => expect.fail('broken') };
    await expect(
      openDataFolder(
        { data_dir: folder, observe_only: false },
        { migrations: [...MIGRATIONS, broken] },
      ),
    ).rejects.toThrow('broken');
    expect(await tryHere()).toBe('open');
  });

  it('is free again after a first start that failed half-way', async () => {
    const after = (step: number) => {
      if (step === 2) throw new Error('broken');
    };
    await expect(
      openDataFolder({ data_dir: folder, observe_only: false }, { after }),
    ).rejects.toThrow('broken');
    expect(await tryHere()).toBe('open');
  });

  it('is given back after the records are closed, not before', async () => {
    const records = await open();
    const close = DatabaseSync.prototype.close;
    /** Whether the records still had their journal when each connection was closed. */
    const journal: boolean[] = [];
    const spy = vi.spyOn(DatabaseSync.prototype, 'close').mockImplementation(function (
      this: DatabaseSync,
    ) {
      journal.push(existsSync(join(folder, 'jellyport-1.db-wal')));
      close.call(this);
    });
    try {
      records.close();
      records.close();
    } finally {
      spy.mockRestore();
    }
    expect(journal).toEqual([true, false]);
  });

  it('never stands in the way of the same process, however often it closes and opens', async () => {
    const start = Date.now();
    for (let round = 0; round < 50; round++) expect(await tryHere()).toBe('open');
    // Not one of them waited for the one before.
    expect(Date.now() - start).toBeLessThan(20_000);
  });
});

describe('what decides about the folder once it is held', () => {
  /** What it finds. It is called while the folder is held, or this would get the lock. */
  const look = (seen: string[][]) => (): undefined => {
    seen.push(names());
    expect(() => takeLock(join(folder, LOCK))).toThrow(REFUSED);
  };

  it('answers at once: an `async` function, whose refusal would come too late, is no value', () => {
    type Asked = NonNullable<Parameters<typeof openRecords>[0]['once_held']>;
    const plain: Asked = () => {
      refuseDemoData(folder);
    };
    // @ts-expect-error It would answer after the records are open.
    const late: Asked = async () => refuseDemoData(folder);
    expect([plain, late]).toHaveLength(2);
  });

  it.each([
    ['an app', false],
    ['an observe-only start', true],
  ])('is asked once, before the first write of the first start: %s', async (_title, observe) => {
    const seen: string[][] = [];
    const once_held = look(seen);
    materializeOldVolume('full', folder);
    const old = names();
    (await openRecords({ data_dir: folder, observe_only: observe, once_held })).close();
    expect(seen).toEqual([[LOCK, ...old].sort()]);
  });

  it.each([
    ['an app', false],
    ['an observe-only start', true],
  ])('is asked once, before an upgrade and before leftovers go: %s', async (_title, observe) => {
    expect(await tryHere()).toBe('open');
    mkdirSync(join(folder, 'jellyport-1.tmp-left'));
    const before = names();
    const seen: string[][] = [];
    const options = { data_dir: folder, observe_only: observe, once_held: look(seen) };
    const second = { version: 2, up: () => {} };
    (await openDataFolder(options, { migrations: [...MIGRATIONS, second] })).close();
    expect(seen).toEqual([before]);
    expect(names()).toEqual(['jellyport-1.db', 'jellyport-1.db.version-1', ...CLOSED.slice(1)]);
  });

  it('is never asked when another holds the folder', async () => {
    expect(await (await startProcess()).open(folder)).toBe('open');
    const once_held = vi.fn();
    await expect(
      openRecords({ data_dir: folder, observe_only: false, once_held }),
    ).rejects.toMatchObject({ code: REFUSED });
    expect(once_held).not.toHaveBeenCalled();
  });

  it('ends the start with its own error, and the folder is free with nothing written', async () => {
    const error = new StartError('demo_data_found');
    const once_held = () => {
      throw error;
    };
    await expect(openRecords({ data_dir: folder, observe_only: false, once_held })).rejects.toBe(
      error,
    );
    expect(names()).toEqual([LOCK]);
    expect(await tryHere()).toBe('open');
  });
});

/** On POSIX systems a process that opens and closes the lock file has lost its lock. */
describe('nothing that walks through the data folder opens the lock file', () => {
  const stillHeld = async () => expect(await (await startProcess()).open(folder)).toBe(REFUSED);

  it('the nightly copy, which has no lock with it and starts in another folder', async () => {
    await open();
    const copies = new OwnCopy(folder);
    closing.push(() => copies.close());
    copies.start();
    expect(copies.run()).toMatchObject({ good: true, kept: 1 });
    await stillHeld();
    const [copy, ...more] = names(join(folder, 'backups'));
    expect(more).toEqual([]);
    const restored = join(root, 'restored');
    mkdirSync(restored);
    copyFileSync(join(folder, 'backups', copy!), join(restored, 'jellyport-1.db'));
    copyFileSync(join(folder, 'jellyport-1.key'), join(restored, 'jellyport-1.key'));
    await open(false, restored);
    await stillHeld();
  });

  it('the copy before an upgrade', async () => {
    expect(await tryHere()).toBe('open');
    // What a stopped start left behind is removed on the way.
    mkdirSync(join(folder, 'jellyport-1.tmp-left'));
    const second = {
      version: 2,
      up: (db: DatabaseSync) => db.exec("ALTER TABLE people ADD COLUMN added TEXT DEFAULT 'x'"),
    };
    const records = await openDataFolder(
      { data_dir: folder, observe_only: false },
      { migrations: [...MIGRATIONS, second] },
    );
    closing.push(() => records.close());
    expect(names()).toEqual([
      'jellyport-1.db',
      'jellyport-1.db-shm',
      'jellyport-1.db-wal',
      'jellyport-1.db.version-1',
      'jellyport-1.key',
      LOCK,
    ]);
    await stillHeld();
  });

  it('the first start beside an old version', async () => {
    materializeOldVolume('full', folder);
    await open();
    await stillHeld();
  });

  it('the checks that tell a demo from a real folder', async () => {
    await open();
    expect(() => refuseDemoData(folder)).not.toThrow();
    // A demo is refused in this very process, after it has looked at everything.
    expect(() => claimDemoFolder(folder)).toThrow('demo_folder_refused');
    await stillHeld();
  });

  it.each([
    ['the whole app', { demo: false }],
    ['the whole app that only looks', { demo: false, observeOnly: true }],
    ['the whole app as a demo', { demo: true }],
  ])('%s', async (_title, options) => {
    const app = await createApp({ dataDir: folder, log: () => {}, ...options });
    closing.push(() => app.close());
    await stillHeld();
    closing.pop();
    await app.close();
    expect(await (await startProcess()).open(folder)).toBe('open');
  });
});

describe('a second whole app', () => {
  it('says so and ends with code 1 while the first runs, and starts once it has stopped', async () => {
    const t = await startRoutes({ empty: true });
    closing.push(() => t.close());
    const { data } = t.world.folders;
    // The tests look at the records beside the app without its lock. That must not free or hold it.
    await t.open();
    const saved = t.saved();
    const refused = await startWholeApp(data);
    expect(refused).toMatchObject({
      code: 1,
      said: `Jellyport could not start. ${startupFailureDetail(new StartError(REFUSED))}\n`,
    });
    expect(t.saved()).toEqual(saved);
    expect((await t.send('GET', '/health')).status).toBe(200);

    await t.joined.stop();
    const second = await startWholeApp(data);
    expect(second).toMatchObject({ code: null, said: 'Jellyport listening on port 0.\n' });
    expect(await second.stop()).toBe(0);
  });

  it('cannot come from anywhere in the product but the one place that takes the lock', () => {
    const server = join(import.meta.dirname, '../server');
    const files = readdirSync(server, { recursive: true, encoding: 'utf8' }).filter((name) =>
      name.endsWith('.ts'),
    );
    const having = (what: RegExp) =>
      files.filter((name) => what.test(readFileSync(join(server, name), 'utf8'))).sort();
    // The class is declared in one file and known in one other, which makes its records with a lock.
    expect(having(/\bSqliteRecords\b/)).toEqual(['db/open.ts', 'db/records.ts']);
    expect(having(/['"`][^'"`]*\/records(\.[jt]s)?['"`]/)).toEqual(['db/open.ts']);
    expect(having(/\bnew SqliteRecords\b/)).toEqual([]);
    expect(having(/\bnew LockedRecords\b/)).toEqual(['db/open.ts']);
    expect(having(/\btakeLock\(/)).toEqual(['db/lock.ts', 'db/open.ts']);

    // Nor does anything else name the lock file, because reading it frees it. Comments may.
    const code = (name: string) =>
      readFileSync(join(server, name), 'utf8')
        .replace(/^\s*\/\*.*?\*\//gm, '')
        .replace(/^\s*(?:\/\*|\*|\/\/).*$/gm, '')
        .replace(/\s\/\/\s.*$/gm, '');
    const naming = (what: RegExp) => files.filter((name) => what.test(code(name))).sort();
    expect(naming(/jellyport-1\.lock/i)).toEqual(['db/files.ts', 'startup.ts']);
    // The property of `DataFiles`, however it is reached: `.lock`, `{ lock }` or `['lock']`.
    expect(naming(/(?<!jellyport-1\.)\block\b/)).toEqual(['db/files.ts', 'db/open.ts']);
  });
});

describe('the two sides', () => {
  /** Starts the whole app here and stops it. Answers `open` or the code of the failure. */
  const app = async (options: AppOptions): Promise<string> => {
    try {
      await (await createApp({ dataDir: folder, log: () => {}, ...options })).close();
      return 'open';
    } catch (error) {
      return String((error as { code?: unknown }).code);
    }
  };
  const MARK = 'jellyport-demo';

  it('take a folder with nothing but the lock file for an empty one', async () => {
    mkdirSync(folder);
    writeFileSync(join(folder, LOCK), '');
    expect(() => refuseDemoData(folder)).not.toThrow();
    expect(await app({ demo: true })).toBe('open');
    expect(names()).toEqual([...CLOSED, MARK]);
  });

  it('a demo that starts again leaves its mark as it is', async () => {
    expect(await app({ demo: true })).toBe('open');
    const mark = () => {
      const { ino, mtimeNs, ctimeNs } = statSync(join(folder, MARK), { bigint: true });
      return { ino, mtimeNs, ctimeNs };
    };
    const before = mark();
    expect(await app({ demo: true })).toBe('open');
    expect(mark()).toEqual(before);
  });

  it('a demo beside a running real app is refused as any other, and changes nothing', async () => {
    await open();
    const before = all();
    expect(await startWholeApp(folder, true)).toMatchObject({
      code: 1,
      said: `start demo\nJellyport could not start. ${startupFailureDetail(new StartError(REFUSED))}\n`,
    });
    expect(all()).toEqual(before);
    expect(names()).toEqual(OPEN);
  });

  it('a demo leaves no mark in a folder where a real first start has only just begun', async () => {
    const first = await startProcess();
    expect(await first.open(folder, { stop_after: 1 })).toBe('stopped');
    expect(names()).toEqual([LOCK]);
    expect(await app({ demo: true })).toBe(REFUSED);
    expect(names()).toEqual([LOCK]);
    expect(await first.goOn()).toBe('open');
    await first.close();
    expect(await app({ demo: false })).toBe('open');
  });

  it('a demo and a real first start at the same moment: the folder belongs to one of them', async () => {
    const [real, demo] = await Promise.all([startProcess(), startProcess()]);
    // The first start of each loads the whole app.
    await Promise.all([real.app(join(root, 'a'), false), demo.app(join(root, 'b'), true)]);
    await Promise.all([real.close(), demo.close()]);
    for (let round = 0; round < 8; round++) {
      folder = join(root, `round-${round}`);
      const at = Date.now() + 20;
      // The demo begins a little before the real one, with it, or a little later.
      const answers = await Promise.all([
        real.app(folder, false, at),
        demo.app(folder, true, at + (round % 4) - 1),
      ]);
      const is_demo = answers[1] === 'open';
      expect(answers.filter((answer) => answer === 'open')).toHaveLength(1);
      expect(existsSync(join(folder, MARK))).toBe(is_demo);
      await Promise.all([real.close(), demo.close()]);
      expect(await app({ demo: false })).toBe(is_demo ? 'demo_data_found' : 'open');
      expect(await app({ demo: true })).toBe(is_demo ? 'open' : 'demo_folder_refused');
    }
  });

  it.each([
    ['with its lock file', false, false],
    ['from before there was a lock file', true, false],
    ['of the old version', false, true],
  ])('a demo refuses a real folder %s, and leaves it free', async (_title, without, old) => {
    if (old) materializeOldVolume('full', folder);
    else expect(await tryHere()).toBe('open');
    if (without) rmSync(join(folder, LOCK));
    const files = () => all().filter(([name]) => name !== LOCK);
    const before = files();
    expect(await app({ demo: true })).toBe('demo_folder_refused');
    expect(files()).toEqual(before);
    expect(statSync(join(folder, LOCK)).size).toBe(0);
    expect(await tryHere()).toBe('open');
  });

  it.each([
    ['a real start', false],
    ['an observe-only start', true],
  ])('%s refuses the folder of a demo, and leaves it free', async (_title, observeOnly) => {
    expect(await app({ demo: true })).toBe('open');
    const before = all();
    expect(await app({ demo: false, observeOnly })).toBe('demo_data_found');
    expect(all()).toEqual(before);
    const demo = await createApp({ dataDir: folder, demo: true, log: () => {} });
    closing.push(() => demo.close());
    // The demo has looked at its own old records on the way, and still holds the folder.
    expect(await (await startProcess()).open(folder)).toBe(REFUSED);
  });

  it('are still told apart with the lock file there', async () => {
    expect(await app({ demo: true })).toBe('open');
    expect(() => refuseDemoData(folder)).toThrow('demo_data_found');
    expect(() => claimDemoFolder(folder)).not.toThrow();
    folder = join(root, 'real');
    expect(await tryHere()).toBe('open');
    expect(names()).toEqual(CLOSED);
    expect(() => claimDemoFolder(folder)).toThrow('demo_folder_refused');
    expect(() => refuseDemoData(folder)).not.toThrow();
    expect(names()).toEqual(CLOSED);
  });
});

describe('the commands', () => {
  it('reset-auth is refused beside the running app with its code and sentence', async () => {
    const records = await open();
    const before = all();
    const { status, stdout, stderr } = runCommand('reset-auth.ts', [], folder);
    expect({ status, stdout }).toEqual({ status: 1, stdout: '' });
    expect(stderr).toContain(startupFailureDetail(new StartError(REFUSED)));
    expect(all()).toEqual(before);
    records.close();
    expect(runCommand('reset-auth.ts', [], folder).status).toBe(0);
  });

  it('verify-backup-cli reads a copy beside the running app, and takes and frees nothing', async () => {
    await open();
    const backup = join(root, 'backup');
    // Copied by another program, as an owner does: the lock file comes along, without a lock.
    expect(await tryHere(join(root, 'elsewhere'))).toBe('open');
    cpSync(join(root, 'elsewhere'), backup, { recursive: true });
    const before = [all(), all(backup)];
    const { status, stdout } = runCommand('verify-backup-cli.ts', ['--backup', backup], folder);
    expect(status).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({ database: 'jellyport-1.db' });
    expect([all(), all(backup)]).toEqual(before);
    expect(await (await startProcess()).open(folder)).toBe(REFUSED);
    expect(await tryHere(backup)).toBe('open');
  });
});
