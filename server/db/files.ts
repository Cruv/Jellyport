/** The files in the data folder: their names, and how they are made and removed (C). */
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';

const DATABASE = 'jellyport-1.db';
const COPY_FOLDER = 'jellyport-1.tmp-';
const SQLITE_SUFFIXES = ['', '-wal', '-shm', '-journal'];

export interface DataFiles {
  /**
   * Whoever walks through it and opens what is there passes `lock` over: opening and closing that
   * file frees the lock without a word. A test keeps the name and the property out of all other
   * files, but it cannot see a walk that opens whatever it finds, nor `cpSync` or `rmSync` of the
   * whole folder.
   */
  readonly folder: string;
  readonly database: string;
  readonly key: string;
  /** Always empty. Only `lock.ts` may open it, and nothing may write into it. */
  readonly lock: string;
  /** The new database until it is complete. */
  readonly unfinished: string;
  /** The start of the name of a folder for copies. */
  readonly copyFolder: string;
  readonly oldDatabase: string;
  readonly oldWal: string;
  readonly oldKey: string;
}

export function dataFiles(data_dir: string): DataFiles {
  const folder = resolve(data_dir);
  return {
    folder,
    database: join(folder, DATABASE),
    key: join(folder, 'jellyport-1.key'),
    lock: join(folder, 'jellyport-1.lock'),
    unfinished: join(folder, `${DATABASE}.new`),
    copyFolder: join(folder, COPY_FOLDER),
    oldDatabase: join(folder, 'jellyport.db'),
    oldWal: join(folder, 'jellyport.db-wal'),
    oldKey: join(folder, 'secret.key'),
  };
}

export function removeDatabase(path: string): void {
  for (const suffix of SQLITE_SUFFIXES) rmSync(path + suffix, { force: true });
}

/** What a stopped start left behind. Only names that this module makes itself. */
export function removeLeftovers(files: DataFiles): void {
  removeDatabase(files.unfinished);
  rmSync(`${files.key}.new`, { force: true });
  for (const name of readdirSync(files.folder))
    if (name.startsWith(COPY_FOLDER))
      rmSync(join(files.folder, name), { recursive: true, force: true });
}

/**
 * SQLite would play a `-wal` whose database is gone into the new one. It is kept under another
 * name, because somebody may still bring the database back.
 */
export function setAsideStrayJournal(files: DataFiles): void {
  if (existsSync(`${files.database}-wal`))
    renameSync(`${files.database}-wal`, `${files.database}-wal.unused`);
  rmSync(`${files.database}-shm`, { force: true });
}

/**
 * Puts the complete new key in its place, but never over a key that another start wrote meanwhile:
 * that one may already belong to a database. `link` does both at once. Some network and FAT volumes
 * cannot link; there the look and the rename are two calls.
 */
export function placeKey(complete: string, key: string): void {
  try {
    linkSync(complete, key);
  } catch {
    if (!existsSync(key)) return renameSync(complete, key);
  }
  rmSync(complete, { force: true });
}

/** Makes sure that a file, or the names in a folder, are on the disk and not only in memory. */
export function flush(path: string): void {
  const handle = openSync(path, 'r');
  try {
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
}

/** SQLite takes an empty file as a new database, and gives its `-wal` and `-shm` the same mode. */
export function createPrivateFile(path: string, content = ''): void {
  writeFileSync(path, content, { flag: 'wx', mode: 0o600 });
  chmodSync(path, 0o600);
}
