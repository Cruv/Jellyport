/**
 * One process for each data folder (C). `jellyport-1.lock` is an empty SQLite file, held in an
 * exclusive transaction from before the first write until the records are closed. The operating
 * system frees it when the process dies, however it dies, so a crash never locks the owner out.
 *
 * On POSIX systems a process loses its locks on a file as soon as it closes any descriptor of that
 * file. So nothing in the app may read, copy or open `jellyport-1.lock`, and nothing deletes it: a
 * second process would get in. `stat` is safe.
 */
import { accessSync, constants, statSync, truncateSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { StartError } from '../startup.js';
import { createPrivateFile } from './files.js';

/** How long two starts at the same moment wait for each other. Without it both can be refused. */
const WAIT_MS = 1_000;
const SQLITE_BUSY = 5;

/** A held folder. */
export type Lock = Pick<DatabaseSync, 'close' | 'isOpen'>;

/**
 * Holds the folder until `close`. Whoever is given this keeps it: when it is collected as garbage,
 * the lock is gone. Throws `already_running` if another process, or this one, holds the folder.
 */
export function takeLock(path: string): Lock {
  try {
    createPrivateFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  // It is always empty, also while it is held. SQLite refuses a file with a text in it.
  if (statSync(path).size > 0) truncateSync(path);
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path);
    // The journal in memory leaves no second file. The write is there because SQLite would begin on
    // a file that it cannot write too, and hold nothing. It is never committed.
    db.exec(`PRAGMA busy_timeout = ${WAIT_MS}; PRAGMA journal_mode = MEMORY;
      BEGIN EXCLUSIVE; PRAGMA user_version = 1`);
    return db;
  } catch (error) {
    db?.close();
    if ((Number((error as { errcode?: unknown }).errcode) & 0xff) === SQLITE_BUSY)
      throw new StartError('already_running');
    // The system's own reason, such as a read-only volume, tells the owner more than SQLite's.
    accessSync(path, constants.R_OK | constants.W_OK);
    throw error;
  }
}
