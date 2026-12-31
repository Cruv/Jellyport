import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  settingsAt,
  verifyBackup,
  type BackupVerification,
} from '../server/backup-verification.js';
import { SecretCipher } from '../server/crypto.js';
import { openRecords } from '../server/db/index.js';
import { MIGRATIONS } from '../server/db/migrations.js';
import { SETTING_NAMES } from '../server/http/answers.js';
import { OwnCopy } from '../server/own-copy.js';
import { runCommand } from './fixtures/command.js';
import { materializeOldVolume, VARIANTS } from './fixtures/old-volume/index.js';

vi.setConfig({ testTimeout: 60_000 });
// Every call is the real one, until a test puts something in between.
vi.mock('node:fs', async (original) => {
  const real = await original<typeof import('node:fs')>();
  return { ...real, copyFileSync: vi.fn(real.copyFileSync), closeSync: vi.fn(real.closeSync) };
});

const paths: string[] = [];
function directory() {
  const path = mkdtempSync(join(tmpdir(), 'jellyport-offline-verifier-'));
  paths.push(path);
  return path;
}
afterEach(() => {
  for (const path of paths.splice(0)) rmSync(path, { recursive: true, force: true });
});

const PRESENT = { database: 'jellyport-1.db', key: 'jellyport-1.key' };
const OLD = { database: 'jellyport.db', key: 'secret.key' };
const layouts = { present: PRESENT, old: OLD };
const NEWEST = { hour: 1, minute: 2 };

/**
 * A backup with committed changes that are only in its `-wal`, as a running app leaves it. The live
 * folder is another one with the same files.
 */
async function retained(layout: keyof typeof layouts) {
  const { database, key } = layouts[layout];
  const names = [key, database, `${database}-wal`];
  const live = directory();
  if (layout === 'old') materializeOldVolume('full', live);
  else {
    const records = await openRecords({ data_dir: live, observe_only: false });
    const checkpoint = new DatabaseSync(join(live, database));
    checkpoint.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    checkpoint.close();
    records.change((change) => {
      change.saveSetting('backups', { ...change.setting('backups'), jellyfin: NEWEST });
      // More pages than one, so that a commit has frames before its last.
      for (let n = 0; n < 200; n++) change.addPerson(`somebody-${n}`, null);
    });
    // The files as they lie there while the app runs.
    const copies = names.map((name) => readFileSync(join(live, name)));
    records.close();
    rmSync(live, { recursive: true });
    mkdirSync(live);
    names.forEach((name, index) => writeFileSync(join(live, name), copies[index]!));
  }
  const backup = directory();
  for (const name of names) copyFileSync(join(live, name), join(backup, name));
  const contents = (folder: string) => names.map((name) => readFileSync(join(folder, name)));
  return { live, backup, names, wal: join(backup, `${database}-wal`), contents };
}
/** A complete backup of the present version without a `-wal`, and the folder it is of. */
async function complete() {
  const live = directory();
  (await openRecords({ data_dir: live, observe_only: false })).close();
  const backup = directory();
  for (const name of Object.values(PRESENT)) copyFileSync(join(live, name), join(backup, name));
  return { live, backup };
}
function edit(backup: string, sql: string) {
  const db = new DatabaseSync(join(backup, PRESENT.database));
  db.exec(`PRAGMA foreign_keys = OFF; ${sql}`);
  db.close();
}

describe.each(['present', 'old'] as const)('a backup in the %s layout', (layout) => {
  const { database, key } = layouts[layout];

  it('is verified by the command, with a receipt, and both folders stay as they are', async () => {
    const { live, backup, names, contents } = await retained(layout);
    const before = [contents(live), contents(backup)];
    const receipt = join(directory(), 'backup.verified');
    const result = runCommand(
      'verify-backup-cli.ts',
      ['--backup', backup, '--receipt', receipt],
      live,
    );
    expect(result.status, result.stderr).toBe(0);
    const verified = JSON.parse(result.stdout) as BackupVerification;
    expect(verified).toEqual({
      format: 2,
      verified_at: expect.any(String),
      database,
      encrypted_records: expect.any(Number),
    });
    expect(verified.encrypted_records).toBeGreaterThan(1);
    expect([contents(live), contents(backup)]).toEqual(before);
    for (const folder of [live, backup])
      expect(
        readdirSync(folder)
          .filter((name) => !name.endsWith('-shm'))
          .sort(),
      ).toEqual(names.toSorted());
    const own = new SecretCipher(readFileSync(join(live, key), 'utf8'));
    expect(own.decrypt(readFileSync(receipt))).toEqual(verified);
    const foreign = new SecretCipher(randomBytes(32).toString('base64url'));
    expect(() => foreign.decrypt(readFileSync(receipt))).toThrow();
  });

  it('leaves nothing in the temporary folder, also when it is refused', async () => {
    const { live, backup } = await retained(layout);
    const scratch = directory();
    const before = process.env.TMPDIR;
    process.env.TMPDIR = scratch;
    try {
      // Fails late, after the copy was made.
      writeFileSync(join(backup, key), randomBytes(32).toString('base64url'));
      expect(() => verifyBackup(backup, live)).toThrow(key);
    } finally {
      if (before === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = before;
    }
    expect(readdirSync(scratch)).toEqual([]);
  });

  it.each([
    'empty file',
    'partial header',
    'partial frame',
    'damaged checksum',
    'damaged salt',
    'lost all frames',
    'truncated before commit',
  ])('is refused with a %s WAL over a sound older database, without a receipt', async (damage) => {
    const { live, backup, wal, contents } = await retained(layout);
    const data = readFileSync(wal);
    expect(data.length).toBeGreaterThan(32 + 24);
    if (damage === 'damaged checksum') data[32 + 24]! ^= 1;
    if (damage === 'damaged salt') data[32 + 8]! ^= 1;
    let length = data.length;
    if (damage === 'empty file') length = 0;
    if (damage === 'lost all frames') length = 32;
    if (damage === 'partial header') length = 31;
    if (damage === 'partial frame') length--;
    if (damage === 'truncated before commit') {
      const frameSize = 24 + data.readUInt32BE(8);
      for (let offset = 32; offset < data.length; offset += frameSize)
        if (data.readUInt32BE(offset + 4) === 0) {
          length = offset + frameSize;
          break;
        }
      expect(length).toBeLessThan(data.length);
    }
    writeFileSync(wal, data.subarray(0, length));
    const before = [contents(live), contents(backup)];
    const receipt = join(directory(), 'backup.verified');
    expect(() => verifyBackup(backup, live, receipt)).toThrow(/WAL/);
    expect(existsSync(receipt)).toBe(false);
    expect([contents(live), contents(backup)]).toEqual(before);
  });

  it('is refused with another key, without one, damaged, or with a rollback journal', async () => {
    const { live, backup, wal } = await retained(layout);
    const saved = readFileSync(join(backup, key));
    for (const wrong of [randomBytes(32).toString('base64url'), 'damaged', 'x'.repeat(200)]) {
      writeFileSync(join(backup, key), wrong);
      expect(() => verifyBackup(backup, live)).toThrow(`${key} that was saved`);
    }
    rmSync(join(backup, key));
    expect(() => verifyBackup(backup, live)).toThrow(`${key} that was saved`);
    writeFileSync(join(backup, key), saved);
    writeFileSync(join(backup, `${database}-journal`), '');
    expect(() => verifyBackup(backup, live)).toThrow(/rollback journal/);
    rmSync(join(backup, `${database}-journal`));
    rmSync(wal);
    writeFileSync(join(backup, database), 'not a database');
    expect(() => verifyBackup(backup, live)).toThrow(/could not be read/);
    rmSync(join(backup, database));
    expect(() => verifyBackup(backup, live)).toThrow(/could not be read/);
  });
});

it.each(['present', 'old'] as const)(
  'refuses a backup in the %s layout that changes while it is copied',
  async (layout) => {
    const { database } = layouts[layout];
    const { live, backup } = await retained(layout);
    const { copyFileSync: copy } = await vi.importActual<typeof fs>('node:fs');
    for (const change of [
      () => writeFileSync(join(backup, `${database}-journal`), ''),
      () => writeFileSync(join(backup, database), 'x', { flag: 'a' }),
    ]) {
      vi.mocked(fs.copyFileSync).mockImplementationOnce((from, to) => {
        copy(from, to);
        change();
      });
      expect(() => verifyBackup(backup, live)).toThrow(/changed during verification/);
      rmSync(join(backup, `${database}-journal`), { force: true });
    }
  },
);

it.each(['present', 'old'] as const)(
  'refuses a backup in the %s layout whose WAL SQLite did not take',
  async (layout) => {
    const { database } = layouts[layout];
    const { live, backup } = await retained(layout);
    const { closeSync: close } = await vi.importActual<typeof fs>('node:fs');
    const scratch = directory();
    vi.stubEnv('TMPDIR', scratch);
    try {
      // Its own check of the WAL ends with the second file it closes. Then the WAL is lost, and what
      // is left is an older database that is sound.
      vi.mocked(fs.closeSync)
        .mockImplementationOnce(close)
        .mockImplementationOnce((file) => {
          close(file);
          rmSync(join(scratch, readdirSync(scratch)[0]!, `${database}-wal`));
        });
      expect(() => verifyBackup(backup, live)).toThrow(/could not be replayed/);
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

describe('a backup of the present version', () => {
  it('has every encrypted record read in its own place', async () => {
    const { live, backup } = await complete();
    expect(verifyBackup(backup, live).encrypted_records).toBe(9);
    edit(
      backup,
      `UPDATE settings SET encrypted = (SELECT encrypted FROM settings WHERE name = 'emby')
       WHERE name = 'jellyfin'`,
    );
    expect(() => verifyBackup(backup, live)).toThrow(/damaged or out of its place/);
  });

  it.each([
    ['a newer version', 'PRAGMA user_version = 2', /unrecognized Jellyport schema/],
    ['no version', 'PRAGMA user_version = 0', /unrecognized Jellyport schema/],
    ['a table missing', 'DROP TABLE saved_state', /unrecognized Jellyport schema/],
    ['the history missing', 'DROP TABLE history', /unrecognized Jellyport schema/],
    ['the answers missing', 'DROP TABLE answers', /unrecognized Jellyport schema/],
    ['a foreign table', 'CREATE TABLE more (id INTEGER)', /unrecognized Jellyport schema/],
    ['the first start missing', "DELETE FROM settings WHERE name = 'first_start'", /unrecognized/],
    ['a setting missing', "DELETE FROM settings WHERE name = 'jellyfin'", /unrecognized/],
    [
      'an answer of nobody',
      "INSERT INTO answers VALUES (99, 'many_new', '1', '2030-01-01')",
      /could not be read/,
    ],
  ])('is refused with %s', async (_, sql, message) => {
    const { live, backup } = await complete();
    edit(backup, sql);
    expect(() => verifyBackup(backup, live)).toThrow(message);
  });

  it('is asked for the settings of its own version, not for those of a later one', async () => {
    expect(settingsAt(MIGRATIONS.at(-1)!.version).toSorted()).toEqual(SETTING_NAMES.toSorted());
    const { live, backup } = await complete();
    vi.resetModules();
    vi.doMock('../server/http/answers.js', async (original) => ({
      ...(await original<object>()),
      SETTING_NAMES: [...SETTING_NAMES, 'of a later version'],
    }));
    try {
      const later = await import('../server/backup-verification.js');
      expect(later.verifyBackup(backup, live).encrypted_records).toBe(9);
    } finally {
      vi.doUnmock('../server/http/answers.js');
      vi.resetModules();
    }
  });

  it('is refused with damage that only the check of SQLite finds', async () => {
    const { live, backup } = await complete();
    const file = join(backup, PRESENT.database);
    const bytes = readFileSync(file);
    writeFileSync(file, bytes.fill(0, bytes.length - 4096));
    expect(() => verifyBackup(backup, live)).toThrow(/could not be read/);
  });

  it('is the one that counts in a folder that the old app used before', async () => {
    const { live, backup } = await complete();
    materializeOldVolume('full', join(backup, 'old'));
    for (const name of readdirSync(join(backup, 'old')))
      copyFileSync(join(backup, 'old', name), join(backup, name));
    expect(verifyBackup(backup, live).database).toBe(PRESENT.database);
    // Never the old one in place of a damaged present one.
    rmSync(join(backup, PRESENT.key));
    expect(() => verifyBackup(backup, live)).toThrow('jellyport-1.key that was saved');
    writeFileSync(join(backup, `${PRESENT.database}-wal`), '');
    rmSync(join(backup, PRESENT.database));
    expect(() => verifyBackup(backup, live)).toThrow(/could not be read/);
    // The key alone says so too.
    rmSync(join(backup, `${PRESENT.database}-wal`));
    copyFileSync(join(live, PRESENT.key), join(backup, PRESENT.key));
    expect(() => verifyBackup(backup, live)).toThrow(/could not be read/);
    rmSync(join(backup, PRESENT.key));
    expect(verifyBackup(backup, live).database).toBe(OLD.database);
  });

  it('can be a nightly copy that was put beside the saved key', async () => {
    const live = directory();
    const records = await openRecords({ data_dir: live, observe_only: false });
    expect(new OwnCopy(live).run().good).toBe(true);
    records.close();
    const backup = directory();
    const [copy] = readdirSync(join(live, 'backups'));
    copyFileSync(join(live, 'backups', copy!), join(backup, PRESENT.database));
    copyFileSync(join(live, PRESENT.key), join(backup, PRESENT.key));
    expect(verifyBackup(backup, live).encrypted_records).toBe(9);
  });
});

it.each(VARIANTS)('verifies the old volume %s', (variant) => {
  const backup = directory();
  materializeOldVolume(variant, backup);
  expect(verifyBackup(backup, directory()).database).toBe(OLD.database);
});

describe('a backup of the old version', () => {
  /** The invented volume with one change, and its cipher. */
  function changed(change: (db: DatabaseSync, cipher: SecretCipher) => void) {
    const backup = directory();
    materializeOldVolume('full', backup);
    const db = new DatabaseSync(join(backup, OLD.database));
    db.exec('PRAGMA foreign_keys = OFF');
    change(db, new SecretCipher(readFileSync(join(backup, OLD.key), 'utf8')));
    db.close();
    return () => verifyBackup(backup, directory());
  }
  const tables = (db: DatabaseSync) =>
    db
      .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all()
      .map(({ name }) => String(name));

  it('is refused when nothing in it can prove that the key matches', () => {
    const verify = changed((db) => {
      for (const table of tables(db)) db.exec(`DELETE FROM "${table}"`);
    });
    expect(verify).toThrow(/no encrypted records/);
  });

  it('is refused when the first start could read none of its connections', () => {
    const verify = changed((db, cipher) => {
      // They can be decrypted, but are not what the old app wrote.
      for (const table of ['settings', 'auth_state', 'media_server_identities'])
        db.prepare(`UPDATE ${table} SET encrypted = ?`).run(cipher.encrypt('something else'));
    });
    expect(verify).toThrow(/could not read its connections/);
  });

  it.each([
    'DROP TABLE settings',
    'DROP TABLE jobs',
    'DROP TABLE accounts',
    'PRAGMA user_version = 1',
  ])('is refused after %s', (sql) => {
    expect(changed((db) => db.exec(sql))).toThrow(/unrecognized Jellyport schema/);
  });
});

describe('the command', () => {
  const verify = (args: string[], live: string | null) =>
    runCommand('verify-backup-cli.ts', args, live);

  it('refuses the operating folder, anything in it, and a receipt in either', async () => {
    const { live, backup } = await complete();
    const inside = join(live, 'backups');
    mkdirSync(inside);
    for (const source of [live, inside])
      expect(() => verifyBackup(source, live)).toThrow(/separate from the operating/);
    expect(() => verifyBackup(live, inside)).toThrow(/separate from the operating/);
    for (const folder of [live, backup]) {
      const before = readdirSync(folder).sort();
      expect(() => verifyBackup(backup, live, join(folder, 'never'))).toThrow(
        /outside the operating/,
      );
      expect(readdirSync(folder).sort()).toEqual(before);
    }
    const result = verify(['--backup', live], live);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('separate from the operating');
  });

  it('has no default for the operating folder', async () => {
    const { backup } = await complete();
    const result = verify(['--backup', backup], null);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('JELLYPORT_DATA_DIR is not set');
  });

  it('names no path and repeats nothing when it fails', async () => {
    const { live } = await complete();
    const missing = join(live, 'private-folder');
    for (const args of [['--backup', missing], ['--private-folder', 'x'], []]) {
      const result = verify(args, live);
      expect(result.status).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr).not.toContain('private-folder');
    }
  });
});
