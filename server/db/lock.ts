/**
 * One process for each data folder (C). `jellyport-1.lock` is an empty SQLite file, held in an
 * exclusive transaction from before the first write until the records are closed. The operating
 * system frees it when the process dies, however it dies, so a crash never locks the owner out.
 *
 * On POSIX systems a process loses its locks on a file as soon as it closes any descriptor of that
 * file. So nothing in the app may read, copy or open `jellyport-1.lock`, and nothing deletes it: a
 * second process would get in. `stat` is safe.
 *
 * The file has 0 bytes, also while it is held and after a crash, because the transaction is never
 * committed. Anything else in its place is refused as it is: the app never empties the file and
 * never writes into it, since it can be another file under a second name, the key for example.
 */
import { accessSync, constants, lstatSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { StartError } from '../startup.js';
import { createPrivateFile } from './files.js';

/** How long two starts at the same moment wait for each other. Without it both can be refused. */
const WAIT_MS = 1_000;
const SQLITE_BUSY = 5;
/** `CORRUPT` and `NOTADB`: something got into the file after it was looked at. */
const NOT_EMPTY = [11, 26];

/** The class stays in this file, so that nothing but `takeLock` can make a held folder. */
class HeldLock {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  close(): void {
    if (this.#db.isOpen) this.#db.close();
  }
}
/** A held folder. */
export type Lock = HeldLock;

/**
 * Holds the folder until `close`. Whoever is given this keeps it: when it is collected as garbage,
 * the lock is gone. Throws `already_running` if another process, or this one, holds the folder, and
 * `lock_unusable` if the file is not the empty one that belongs there.
 */
export function takeLock(path: string): Lock {
  try {
    createPrivateFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  // Its second names are no reason to refuse: a backup made of hard links gives it one.
  const file = lstatSync(path);
  if (!file.isFile() || file.size > 0) throw new StartError('lock_unusable');
  return hold(path);
}

function hold(path: string): Lock {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path);
    // The journal in memory leaves no second file. The write is there because SQLite would begin on
    // a file that it cannot write too, and hold nothing. It is never committed.
    db.exec(`PRAGMA busy_timeout = ${WAIT_MS}; PRAGMA journal_mode = MEMORY;
      BEGIN EXCLUSIVE; PRAGMA user_version = 1`);
    return new HeldLock(db);
  } catch (error) {
    db?.close();
    const result = resultOf(error);
    if (result === SQLITE_BUSY) throw new StartError('already_running');
    if (NOT_EMPTY.includes(result)) throw new StartError('lock_unusable');
    // The system's own reason, such as a read-only volume, tells the owner more than SQLite's.
    accessSync(path, constants.R_OK | constants.W_OK);
    throw error;
  }
}

/**
 * SQLite's result without the details that it keeps in the higher bits. None is known to come from
 * here, but with one a held folder would pass for an unknown failure.
 */
const resultOf = (error: unknown) => Number((error as { errcode?: unknown }).errcode) & 0xff;
