/**
 * Opens the records: the first start, every later start, and upgrades (C). The old installation is
 * only ever read, from a copy.
 */
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
} from 'node:fs';
import { copyFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import type { OpenRecords, Records, SettingValues } from '../contracts.js';
import { SecretCipher } from '../crypto.js';
import { SETTING_NAMES } from '../http/answers.js';
import { StartError } from '../startup.js';
import {
  createPrivateFile,
  dataFiles,
  flush,
  placeKey,
  removeDatabase,
  removeLeftovers,
  setAsideStrayJournal,
  type DataFiles,
} from './files.js';
import { takeLock, type Lock } from './lock.js';
import { databaseVersion, migrate, MIGRATIONS, type Migration } from './migrations.js';
import { isDamage, newInstallation, readOldConnections } from './old-connections.js';
import { SqliteRecords } from './records.js';
import { place, Vault } from './vault.js';

/** The nine steps of "Reading the old connections, once" (C). */
export type FirstStartStep = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;

/** What the tests replace. The app opens the records with `openRecords`, which has no such door. */
export interface OpenHooks {
  readonly after?: (step: FirstStartStep) => void;
  readonly freeBytes?: (folder: string) => number;
  readonly migrations?: readonly Migration[];
}

export const openRecords: OpenRecords = (options) => openDataFolder(options);

export async function openDataFolder(
  options: Parameters<OpenRecords>[0],
  hooks: OpenHooks = {},
): Promise<Records> {
  // An empty name would mean the present folder.
  if (!options.data_dir?.trim()) throw new StartError('data_dir_missing');
  const files = dataFiles(options.data_dir);
  mkdirSync(files.folder, { recursive: true, mode: 0o700 });
  // Before anything in the folder is looked at, because another process may be changing it.
  const lock = takeLock(files.lock);
  try {
    options.once_held?.();
    const migrations = hooks.migrations ?? MIGRATIONS;
    if (!existsSync(files.database)) await firstStart(files, migrations, hooks);
    return openDatabase(files, migrations, options.observe_only, lock);
  } catch (error) {
    lock.close();
    throw error;
  }
}

/** The records with the lock of their folder, which is free once they are closed. */
class LockedRecords extends SqliteRecords {
  constructor(
    db: DatabaseSync,
    vault: Vault,
    observeOnly: boolean,
    private readonly lock: Lock,
  ) {
    super(db, vault, observeOnly);
  }

  override close(): void {
    super.close();
    if (this.lock.isOpen) this.lock.close();
  }
}

// --- every start -----------------------------------------------------------------------------

function openDatabase(
  files: DataFiles,
  migrations: readonly Migration[],
  observeOnly: boolean,
  lock: Lock,
): Records {
  if (!existsSync(files.key)) throw new StartError('key_missing');
  const vault = new Vault(newKey(files));
  checkBeforeWriting(files, vault, migrations.at(-1)!.version);

  chmodSync(files.key, 0o600);
  chmodSync(files.database, 0o600);
  removeLeftovers(files);
  const db = openForWriting(files.database);
  try {
    db.exec('PRAGMA journal_mode = WAL');
    const from = databaseVersion(db);
    if (from < migrations.at(-1)!.version) {
      copyBeforeUpgrade(files, db, from);
      migrate(db, migrations);
    }
    return new LockedRecords(db, vault, observeOnly, lock);
  } catch (error) {
    db.close();
    throw error;
  }
}

/** The present key. `crypto.ts` has one text for this key and the old one, so it is told here. */
function newKey(files: DataFiles): SecretCipher {
  const encoded = readFileSync(files.key, 'utf8');
  try {
    return new SecretCipher(encoded);
  } catch {
    throw new StartError('key_does_not_fit');
  }
}

/**
 * The version and the `first_start` row, read without changing a byte of the database (C). The
 * version comes first: a newer database may keep that row in a way this code cannot read, and then
 * "the key does not fit" would send the owner looking for the wrong thing.
 */
function checkBeforeWriting(files: DataFiles, vault: Vault, newest: number): void {
  const wal = `${files.database}-wal`;
  const index = `${files.database}-shm`;
  const hasWal = existsSync(wal) && statSync(wal).size > 0;
  const hadIndex = existsSync(index);
  // Without a `-wal`, "immutable" keeps SQLite from making one. With a `-wal` it would be ignored.
  const path = pathToFileURL(files.database);
  if (!hasWal) path.searchParams.set('immutable', '1');
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    if (databaseVersion(db) > newest) throw new StartError('database_too_new');
    const row = db.prepare("SELECT encrypted FROM settings WHERE name = 'first_start'").get();
    try {
      vault.open(place.setting('first_start'), row!.encrypted as Uint8Array);
    } catch {
      throw new StartError('key_does_not_fit');
    }
  } finally {
    db.close();
    if (hasWal && !hadIndex) rmSync(index, { force: true });
  }
}

function openForWriting(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL');
  return db;
}

/** One complete copy for each version that was left behind. It is never removed by the app. */
function copyBeforeUpgrade(files: DataFiles, db: DatabaseSync, version: number): void {
  const copy = `${files.database}.version-${version}`;
  removeDatabase(`${copy}.new`);
  createPrivateFile(`${copy}.new`);
  db.prepare('VACUUM INTO ?').run(`${copy}.new`);
  flush(`${copy}.new`);
  renameSync(`${copy}.new`, copy);
}

// --- the first start -------------------------------------------------------------------------

/** The numbers are those of the design. A stop before the rename leaves no `jellyport-1.db`. */
async function firstStart(
  files: DataFiles,
  migrations: readonly Migration[],
  hooks: OpenHooks,
): Promise<void> {
  const after = hooks.after ?? (() => {});
  // 1. Nothing of an earlier try is used again, except the key.
  removeLeftovers(files);
  setAsideStrayJournal(files);
  const oldInstallation = existsSync(files.oldDatabase);
  after(1);

  // 2.
  if (!existsSync(files.key)) {
    createPrivateFile(`${files.key}.new`, randomBytes(32).toString('base64url'));
    flush(`${files.key}.new`);
    placeKey(`${files.key}.new`, files.key);
  }
  const vault = new Vault(newKey(files));
  createPrivateFile(files.unfinished);
  const db = openForWriting(files.unfinished);
  try {
    migrate(db, migrations);
    after(2);

    const settings = oldInstallation
      ? await carryOver(files, hooks, after)
      : newInstallation(new Date().toISOString(), 'new_installation');

    // 9.
    db.exec('BEGIN IMMEDIATE');
    const insert = db.prepare('INSERT INTO settings (name, encrypted) VALUES (?, ?)');
    for (const name of SETTING_NAMES)
      insert.run(name, vault.seal(place.setting(name), settings[name]));
    db.exec('COMMIT');
    db.close();
    if (existsSync(files.database)) throw new StartError('files_changed');
    renameSync(files.unfinished, files.database);
    try {
      flush(files.folder);
    } catch {
      // Some network file systems cannot flush a folder. The database is complete all the same.
    }
    after(9);
  } finally {
    if (db.isOpen) db.close();
    removeDatabase(files.unfinished);
  }
}

/** Steps 3 to 8. The originals are read by `copyFile`, `readFile` and `stat`, and by nothing else. */
async function carryOver(
  files: DataFiles,
  hooks: OpenHooks,
  after: (step: FirstStartStep) => void,
): Promise<SettingValues> {
  const at = new Date().toISOString();
  if (!existsSync(files.oldKey)) return newInstallation(at, 'old_connections_unreadable');

  // 3. SQLite may move the whole `-wal` into the copy, so its size counts twice.
  const before = fingerprint(files);
  const needed =
    statSync(files.oldDatabase).size +
    2 * (existsSync(files.oldWal) ? statSync(files.oldWal).size : 0) +
    1024 * 1024;
  if ((hooks.freeBytes ?? freeBytes)(files.folder) < needed) throw new StartError('no_space');
  after(3);

  // 4. `mkdtemp` makes the folder with mode 0700.
  const folder = mkdtempSync(files.copyFolder);
  let copy: DatabaseSync | undefined;
  try {
    const database = join(folder, 'copy.db');
    const encodedKey = readFileSync(files.oldKey, 'utf8');
    await copyPrivately(files.oldDatabase, database);
    if (existsSync(files.oldWal)) await copyPrivately(files.oldWal, `${database}-wal`);
    after(4);

    // 5.
    if (fingerprint(files) !== before) throw new StartError('files_changed');
    after(5);

    // 6. and 7. A wrong old key or a damaged old database is not a failure of this start.
    const cipher = orUnreadable(() => new SecretCipher(encodedKey));
    copy = new DatabaseSync(database);
    const opened = orUnreadable(() => copy!.prepare('SELECT count(*) FROM sqlite_master').get());
    after(6);
    const settings =
      cipher && opened
        ? readOldConnections(copy, cipher, at)
        : newInstallation(at, 'old_connections_unreadable');
    after(7);
    // 8. `readOldConnections` has kept nothing else, and the copy is not looked at again.
    copy.close();
    after(8);
    return settings;
  } finally {
    if (copy?.isOpen) copy.close();
    rmSync(folder, { recursive: true, force: true });
  }
}

function orUnreadable<T>(read: () => T): T | null {
  try {
    return read();
  } catch (error) {
    if (!isDamage(error)) throw error;
    return null;
  }
}

function freeBytes(folder: string): number {
  const { bavail, bsize } = statfsSync(folder);
  return bavail * bsize;
}

async function copyPrivately(from: string, to: string): Promise<void> {
  await copyFile(from, to, constants.COPYFILE_EXCL);
  chmodSync(to, 0o600);
}

/** Size, inode and times of the three old files. A file that appears or goes is a change too. */
function fingerprint(files: DataFiles): string {
  return [files.oldDatabase, files.oldWal, files.oldKey]
    .map((path) => {
      const found = statSync(path, { bigint: true, throwIfNoEntry: false });
      return found ? [found.size, found.ino, found.mtimeNs, found.ctimeNs].join(':') : 'none';
    })
    .join('|');
}
