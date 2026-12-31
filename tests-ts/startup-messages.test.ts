import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openRecords } from '../server/db/index.js';
import { START_FAILURE_CODES } from '../server/http/codes.js';
import { StartError, startupFailureDetail } from '../server/startup.js';

const GENERAL = 'Check the data volume and configuration.';
let folder: string;
beforeEach(() => (folder = mkdtempSync(join(tmpdir(), 'jellyport-startup-'))));
afterEach(() => rmSync(folder, { recursive: true, force: true }));

async function thrown(action: () => unknown): Promise<unknown> {
  try {
    await action();
  } catch (error) {
    return error;
  }
  throw new Error('Expected an error.');
}
const open = () => openRecords({ data_dir: folder, observe_only: false });
const files = () =>
  Object.fromEntries(
    readdirSync(folder).map((name) => [name, readFileSync(join(folder, name)).toString('base64')]),
  );
const path = (name: string) => join(folder, name);

it('gives each code its own fixed message', () => {
  const messages = START_FAILURE_CODES.map((code) => startupFailureDetail(new StartError(code)));
  expect(new Set(messages).size).toBe(START_FAILURE_CODES.length);
  expect(messages).not.toContain(GENERAL);
});

it('does not recognise our own errors by their text, and repeats no unknown text', () => {
  for (const code of START_FAILURE_CODES)
    expect(startupFailureDetail(new Error(code))).toBe(GENERAL);
  expect(
    startupFailureDetail(Object.assign(new Error('/private/path'), { code: 'toString' })),
  ).toBe(GENERAL);
  expect(startupFailureDetail(null)).toBe(GENERAL);
});

it('keeps the messages for errors of the operating system and SQLite', () => {
  const of = (code: string) => startupFailureDetail(Object.assign(new Error('secret'), { code }));
  expect(of('EACCES')).toMatch(/^Permission denied\./);
  expect(of('EROFS')).toMatch(/read-only/);
  expect(of('ENOSPC')).toMatch(/no free space/);
  expect(of('EADDRINUSE')).toMatch(/already in use/);
  expect(of('ERR_SQLITE_ERROR')).toMatch(/could not be opened/);
});

// The owner of every file, `root`, can read it whatever its mode is.
it.skipIf(process.getuid?.() === 0)(
  'names the old key if that is what cannot be read',
  async () => {
    writeFileSync(path('jellyport.db'), 'old');
    writeFileSync(path('secret.key'), 'old', { mode: 0o000 });
    const message = startupFailureDetail(await thrown(open));
    expect(message).toMatch(/^Permission denied\..* secret\.key /);
    expect(message).not.toContain(folder);
    expect(readdirSync(folder).sort()).toEqual([
      'jellyport-1.key',
      'jellyport-1.lock',
      'jellyport.db',
      'secret.key',
    ]);
    const ours = Object.assign(new Error('x'), { code: 'EACCES', path: path('jellyport-1.key') });
    expect(startupFailureDetail(ours)).toMatch(/jellyport-1\.key/);
  },
);

describe('a database and a key that do not belong together', () => {
  const doesNotFit = startupFailureDetail(new StartError('key_does_not_fit'));

  beforeEach(async () => {
    const records = await open();
    records.change((change) => change.addPerson('Somebody', null));
    records.close();
  });

  it('refuses a database without its key, and makes no new key for it', async () => {
    rmSync(path('jellyport-1.key'));
    const before = files();
    const error = await thrown(open);
    expect(startupFailureDetail(error)).toBe(startupFailureDetail(new StartError('key_missing')));
    expect(files()).toEqual(before);
  });

  // Both errors come from the real cipher, whose text names the old file `secret.key`.
  it.each([
    ['damaged', 'damaged'],
    ['another one', Buffer.alloc(32, 9).toString('base64url')],
  ])('refuses a key that is %s, and writes nothing', async (_, content) => {
    writeFileSync(path('jellyport-1.key'), content);
    const before = files();
    const error = await thrown(open);
    expect(startupFailureDetail(error)).toBe(doesNotFit);
    expect(doesNotFit).toMatch(/jellyport-1\.key/);
    expect(files()).toEqual(before);
  });

  it('writes nothing with a wrong key while changes are still in the -wal', async () => {
    const records = await open();
    records.change((change) => change.addPerson('Somebody else', null));
    const live = ['jellyport-1.db', 'jellyport-1.db-wal'].map(
      (name) => [name, readFileSync(path(name))] as const,
    );
    const key = readFileSync(path('jellyport-1.key'));
    records.close();
    for (const [name, content] of live) writeFileSync(path(name), content);
    writeFileSync(path('jellyport-1.key'), Buffer.alloc(32, 9).toString('base64url'));
    const before = files();
    expect(startupFailureDetail(await thrown(open))).toBe(doesNotFit);
    expect(files()).toEqual(before);

    writeFileSync(path('jellyport-1.key'), key);
    const again = await open();
    expect(again.view().people.map((person) => person.name)).toEqual(['Somebody', 'Somebody else']);
    again.close();
  });

  it('refuses a damaged key that is there before the database, and makes none', async () => {
    rmSync(path('jellyport-1.db'));
    writeFileSync(path('jellyport-1.key'), 'damaged');
    const before = files();
    expect(startupFailureDetail(await thrown(open))).toBe(doesNotFit);
    expect(files()).toEqual(before);
  });

  it('refuses a database without its `first_start` row', async () => {
    const db = new DatabaseSync(path('jellyport-1.db'));
    db.exec("DELETE FROM settings WHERE name = 'first_start'");
    db.close();
    expect(startupFailureDetail(await thrown(open))).toBe(doesNotFit);
  });

  it('refuses a database from a newer version, and writes nothing', async () => {
    const db = new DatabaseSync(path('jellyport-1.db'));
    db.exec('PRAGMA user_version = 2');
    db.close();
    const before = files();
    const error = await thrown(open);
    expect(error).toMatchObject({ code: 'database_too_new' });
    expect(files()).toEqual(before);
  });

  it('refuses a file that is no database', async () => {
    writeFileSync(path('jellyport-1.db'), 'not a database '.repeat(1000));
    expect(startupFailureDetail(await thrown(open))).toMatch(/database could not be opened/);
  });
});
