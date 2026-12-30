import { DatabaseSync } from 'node:sqlite';
import {
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { SecretCipher } from './crypto.js';
import { databaseVersion, migrate, MIGRATIONS } from './db/migrations.js';
import { readOldConnections } from './db/old-connections.js';
import { place, Vault } from './db/vault.js';

/** The files of the present layout, and of the one before version 1.0 (decision C). */
const layouts = {
  present: { database: 'jellyport-1.db', key: 'jellyport-1.key', verify: verifyPresent },
  old: { database: 'jellyport.db', key: 'secret.key', verify: verifyOld },
} as const;
type Layout = (typeof layouts)[keyof typeof layouts];

const invalidDatabase =
  'The backup database could not be read. Obtain a complete offline Jellyport backup and include its WAL if present.';
const invalidKey = ({ key }: Layout) =>
  `Restore the ${key} that was saved with this Jellyport database.`;
const invalidSchema =
  'The SQLite file uses an unrecognized Jellyport schema. Verify it with the corresponding Jellyport version.';
const invalidRecord =
  'An encrypted record in the backup is damaged or out of its place. Obtain another backup.';
const invalidWal =
  'The retained SQLite WAL is malformed, incomplete, or could not be replayed. Obtain a complete checkpointed or offline Jellyport backup.';
const quote = (value: string) => '"' + value.replaceAll('"', '""') + '"';

export interface BackupVerification {
  format: 2;
  verified_at: string;
  /** Which of the two databases it was: a folder used by both versions holds both. */
  database: Layout['database'];
  encrypted_records: number;
}

function within(directory: string, path: string): boolean {
  const suffix = relative(directory, path);
  return !isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith(`..${sep}`);
}

/** `missing` is the error for a file that has to be there. Without it the file may be missing. */
function fingerprint(file: string, missing?: string): string | null {
  try {
    const stat = lstatSync(file, { bigint: true });
    if (!stat.isFile()) throw new Error('Invalid backup file');
    return JSON.stringify([stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String));
  } catch (error) {
    if (!missing && (error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(missing ?? invalidDatabase);
  }
}

/** Validate the retained WAL before SQLite has a chance to ignore a damaged tail. */
function verifyRetainedWal(database: string, wal: string): number {
  const length = lstatSync(wal).size;
  const databaseHeader = Buffer.alloc(20);
  const source = openSync(database, 'r');
  try {
    if (
      readSync(source, databaseHeader, 0, databaseHeader.length, 0) !== databaseHeader.length ||
      !databaseHeader.subarray(0, 16).equals(Buffer.from('SQLite format 3\0')) ||
      databaseHeader[18] !== 2 ||
      databaseHeader[19] !== 2
    )
      throw new Error(invalidWal);
  } finally {
    closeSync(source);
  }
  const fd = openSync(wal, 'r');
  try {
    const header = Buffer.alloc(32);
    if (
      !Number.isSafeInteger(length) ||
      length <= header.length ||
      readSync(fd, header, 0, header.length, 0) !== header.length
    )
      throw new Error(invalidWal);
    const magic = header.readUInt32BE(0);
    const pageSize = header.readUInt32BE(8);
    const basePageSize = databaseHeader.readUInt16BE(16);
    if (
      (magic !== 0x377f0682 && magic !== 0x377f0683) ||
      header.readUInt32BE(4) !== 3_007_000 ||
      pageSize !== (basePageSize === 1 ? 65_536 : basePageSize) ||
      pageSize < 512 ||
      pageSize > 65_536 ||
      (pageSize & (pageSize - 1)) !== 0
    )
      throw new Error(invalidWal);
    const frameSize = 24 + pageSize;
    if ((length - header.length) % frameSize !== 0) throw new Error(invalidWal);

    // The header and every frame use one cumulative checksum. Its word order
    // comes from the magic number, while the stored checksum fields are always BE.
    const word =
      magic === 0x377f0682
        ? (buffer: Buffer, offset: number) => buffer.readUInt32LE(offset)
        : (buffer: Buffer, offset: number) => buffer.readUInt32BE(offset);
    let first = 0;
    let second = 0;
    const checksum = (buffer: Buffer, start: number, end: number) => {
      for (let offset = start; offset < end; offset += 8) {
        first = (first + word(buffer, offset) + second) >>> 0;
        second = (second + word(buffer, offset + 4) + first) >>> 0;
      }
    };
    checksum(header, 0, 24);
    if (header.readUInt32BE(24) !== first || header.readUInt32BE(28) !== second)
      throw new Error(invalidWal);
    const salt = header.subarray(16, 24);
    const frame = Buffer.alloc(frameSize);
    let pagesAtCommit = 0;
    for (let offset = header.length; offset < length; offset += frameSize) {
      if (readSync(fd, frame, 0, frameSize, offset) !== frameSize) throw new Error(invalidWal);
      const page = frame.readUInt32BE(0);
      pagesAtCommit = frame.readUInt32BE(4);
      if (
        page === 0 ||
        page === 0xffffffff ||
        pagesAtCommit === 0xffffffff ||
        !frame.subarray(8, 16).equals(salt)
      )
        throw new Error(invalidWal);
      checksum(frame, 0, 8);
      checksum(frame, 24, frameSize);
      if (frame.readUInt32BE(16) !== first || frame.readUInt32BE(20) !== second)
        throw new Error(invalidWal);
    }
    if (!pagesAtCommit) throw new Error(invalidWal);
    return (length - header.length) / frameSize;
  } finally {
    closeSync(fd);
  }
}

function confirmWalReplay(database: string, frames: number): void {
  // A checkpoint on scratch confirms SQLite adopted the complete validated
  // frame chain, including when the final commit keeps the same database size.
  const db = new DatabaseSync(database, { allowExtension: false });
  try {
    db.exec('PRAGMA trusted_schema=OFF');
    const result = db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get();
    if (result?.busy !== 0 || result.log !== frames || result.checkpointed !== frames)
      throw new Error(invalidWal);
  } finally {
    db.close();
  }
}

/** Opens the scratch copy and never upgrades it. Returns how many encrypted records were read. */
function verifyDatabase(database: string, layout: Layout, encodedKey: string): number {
  let cipher: SecretCipher;
  try {
    cipher = new SecretCipher(encodedKey);
  } catch {
    throw new Error(invalidKey(layout));
  }
  const db = new DatabaseSync(database, { readOnly: true, allowExtension: false });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON');
    const integrity = db.prepare('PRAGMA integrity_check(1)').get();
    if (!integrity || Object.values(integrity)[0] !== 'ok') throw new Error(invalidDatabase);
    return layout.verify(db, cipher);
  } catch (error) {
    // SQLite's own text is not for the owner.
    throw (error as NodeJS.ErrnoException).code ? new Error(invalidDatabase) : error;
  } finally {
    db.close();
  }
}

const tablesOf = (db: DatabaseSync) =>
  db
    .prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'")
    .all()
    .map((row) => String(row.name));

/** The tables of a new database of this version. */
function tablesAt(version: number): readonly string[] {
  const db = new DatabaseSync(':memory:');
  try {
    migrate(
      db,
      MIGRATIONS.filter((migration) => migration.version <= version),
    );
    return tablesOf(db);
  } finally {
    db.close();
  }
}

/**
 * The rows of `settings` in a new database, by the version that brought them. A version that adds a
 * setting gets its own entry, so that an older backup is not asked for it. A test compares the
 * newest with `SETTING_NAMES`.
 */
const settingsFrom: ReadonlyMap<number, readonly string[]> = new Map([
  [
    1,
    [
      'signin',
      'jellyfin',
      'emby',
      'discord',
      'plans',
      'switches',
      'backups',
      'folders',
      'first_start',
    ],
  ],
]);

/** Every setting that a database of this version has. */
export const settingsAt = (version: number): readonly string[] =>
  [...settingsFrom].flatMap(([from, names]) => (from <= version ? names : []));

/** Every table with an `encrypted` column, and the place each value was sealed for. */
const sealed: Readonly<Record<string, (row: Record<string, unknown>) => string>> = {
  settings: (row) => place.setting(String(row.name)),
  steps: (row) =>
    place.step({ work_id: Number(row.work_id), n: Number(row.n), attempt: Number(row.attempt) }),
  logins: (row) => place.login(Number(row.account_id)),
  saved_state: (row) => place.savedState(String(row.name)),
};

function verifyPresent(db: DatabaseSync, cipher: SecretCipher): number {
  const version = databaseVersion(db);
  const tables = tablesOf(db);
  const encrypted = tables.filter((table) =>
    db
      .prepare(`PRAGMA table_info(${quote(table)})`)
      .all()
      .some(({ name }) => name === 'encrypted'),
  );
  if (
    version < 1 ||
    version > MIGRATIONS.at(-1)!.version ||
    tables.toSorted().join() !== tablesAt(version).toSorted().join() ||
    encrypted.toSorted().join() !== Object.keys(sealed).toSorted().join()
  )
    throw new Error(invalidSchema);
  if (db.prepare('PRAGMA foreign_key_check').get()) throw new Error(invalidDatabase);
  const vault = new Vault(cipher);
  const settings = new Map(
    db
      .prepare('SELECT name, encrypted FROM settings')
      .all()
      .map(({ name, encrypted }) => [name, encrypted]),
  );
  if (!settingsAt(version).every((name) => settings.has(name))) throw new Error(invalidSchema);
  // One of them tells a wrong key from one damaged record.
  try {
    vault.open(place.setting('first_start'), settings.get('first_start') as Uint8Array);
  } catch {
    throw new Error(invalidKey(layouts.present));
  }
  let checked = 0;
  for (const table of encrypted)
    for (const row of db
      .prepare(`SELECT * FROM ${quote(table)} WHERE encrypted IS NOT NULL`)
      .iterate()) {
      try {
        vault.open(sealed[table]!(row), row.encrypted as Uint8Array);
      } catch {
        throw new Error(invalidRecord);
      }
      checked++;
    }
  return checked;
}

function verifyOld(db: DatabaseSync, cipher: SecretCipher): number {
  let checked = 0;
  const verify = (value: unknown) => {
    try {
      if (!(typeof value === 'string' || value instanceof Uint8Array)) throw new Error();
      cipher.decrypt(value);
      checked++;
    } catch {
      throw new Error(invalidKey(layouts.old));
    }
  };
  const tables = tablesOf(db);
  if (
    databaseVersion(db) !== 0 ||
    !['settings', 'jobs', 'accounts'].every((name) => tables.includes(name))
  )
    throw new Error(invalidSchema);
  for (const table of tables) {
    const columns = db.prepare(`PRAGMA table_info(${quote(table)})`).all();
    const field = table === 'accounts' ? 'password' : 'encrypted';
    if (!columns.some(({ name }) => name === field)) continue;
    for (const row of db
      .prepare(`SELECT ${field} FROM ${quote(table)} WHERE ${field} IS NOT NULL`)
      .iterate())
      verify(row[field]);
  }
  if (tables.includes('subscriptions'))
    for (const row of db
      .prepare(
        `SELECT json_extract(payload,'$._stripe_entitlement_encrypted') AS token
        FROM subscriptions WHERE json_type(payload,'$._stripe_entitlement_encrypted') IS NOT NULL`,
      )
      .iterate())
      verify(Buffer.from(String(row.token), 'base64'));
  if (!checked)
    throw new Error('The database contains no encrypted records to prove that its key matches.');
  // What the first start of this version would do with it. It reads and writes nothing.
  const { first_start } = readOldConnections(db, cipher, new Date().toISOString());
  if (first_start.code === 'old_connections_unreadable')
    throw new Error(
      'The database passed SQLite integrity checks but this Jellyport version could not read its connections.',
    );
  return checked;
}

/**
 * SQLite works only on a disposable copy, including a retained WAL. The key is read and not copied.
 *
 * DECISION: a folder that both versions used holds both databases. The present one is verified,
 * because it is the one this version would open, and the answer names it. Any of its files selects
 * it, also the key alone: a backup that lost the present database is no backup of the old one.
 */
export function verifyBackup(backup: string, live: string, receipt?: string): BackupVerification {
  const source = realpathSync(backup);
  const livePath = (() => {
    try {
      return realpathSync(live);
    } catch {
      return resolve(live);
    }
  })();
  if (within(livePath, source) || within(source, livePath))
    throw new Error(
      'Choose an offline backup directory separate from the operating data directory.',
    );
  const output = receipt
    ? join(realpathSync(dirname(resolve(receipt))), basename(receipt))
    : undefined;
  if (output && (within(source, output) || within(livePath, output)))
    throw new Error(
      'Save the verification receipt outside the operating data and backup directories.',
    );
  const layout =
    [layouts.present.database, `${layouts.present.database}-wal`, layouts.present.key].some(
      (name) => existsSync(join(source, name)),
    ) || !existsSync(join(source, layouts.old.database))
      ? layouts.present
      : layouts.old;
  const database = join(source, layout.database);
  const key = join(source, layout.key);
  const fingerprints = () => [
    fingerprint(database, invalidDatabase),
    fingerprint(key, invalidKey(layout)),
    fingerprint(`${database}-wal`),
  ];
  const before = fingerprints();
  if (fingerprint(`${database}-journal`))
    throw new Error('The backup has a rollback journal. Obtain a clean offline copy.');
  if (lstatSync(key).size > 128) throw new Error(invalidKey(layout));
  const scratch = mkdtempSync(join(tmpdir(), 'jellyport-backup-verify-'));
  try {
    const copy = join(scratch, layout.database);
    copyFileSync(database, copy);
    if (before[2]) copyFileSync(`${database}-wal`, `${copy}-wal`);
    const encodedKey = readFileSync(key, 'utf8');
    if (
      fingerprints().some((value, index) => value !== before[index]) ||
      fingerprint(`${database}-journal`)
    )
      throw new Error('The backup changed during verification. Retry with a stable offline copy.');
    const walFrames = before[2] ? verifyRetainedWal(copy, `${copy}-wal`) : null;
    const encrypted_records = verifyDatabase(copy, layout, encodedKey);
    if (walFrames !== null) confirmWalReplay(copy, walFrames);
    const result: BackupVerification = {
      format: 2,
      verified_at: new Date().toISOString(),
      database: layout.database,
      encrypted_records,
    };
    if (output) {
      const temporary = join(dirname(output), `.jellyport-verified-${randomUUID()}`);
      try {
        writeFileSync(temporary, new SecretCipher(encodedKey).encrypt(result), {
          flag: 'wx',
          mode: 0o600,
        });
        renameSync(temporary, output);
      } finally {
        rmSync(temporary, { force: true });
      }
    }
    return result;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
