import type { DatabaseSync } from 'node:sqlite';
import type {
  FileId,
  Records,
  RecordsChange,
  RecordsView,
  SavedState,
  SavedStateName,
  StepRef,
} from '../contracts.js';
import { RecordsChanger } from './change.js';
import { RecordsReader } from './read.js';
import { WORK, workFrom } from './rows.js';
import { place, RecordsError, type Vault } from './vault.js';

/** The records module (1, C): reading, one transaction at a time, and the two saved states. */
export class SqliteRecords extends RecordsReader implements Records {
  private changing = false;
  /**
   * The reference of the last `sent` commit of each step, in this process only. Only that very
   * reference can put its step back (D).
   */
  private committed = new Map<string, StepRef>();

  constructor(
    db: DatabaseSync,
    vault: Vault,
    private readonly observeOnly: boolean,
  ) {
    super(db, vault);
  }

  change<T>(write: (records: RecordsChange) => T extends PromiseLike<unknown> ? never : T): T {
    if (this.changing) throw new RecordsError('A change cannot begin inside another change.');
    const committed = new Map(this.committed);
    const changer = new RecordsChanger(this.db, this.vault, this.observeOnly, committed);
    const guard: Guard = { open: true, failed: null };
    this.db.exec('BEGIN IMMEDIATE');
    this.changing = true;
    try {
      const result = write(guarded(changer, guard));
      const promises = promisesIn(result);
      if (promises.length > 0) {
        // Their later calls fail by themselves; that failure is not one more error of the process.
        for (const promise of promises) Promise.resolve(promise).catch(() => undefined);
        throw new RecordsError('A change cannot wait for anything. It was rolled back.');
      }
      if (guard.failed) throw guard.failed.error;
      changer.checkBeforeCommit();
      this.db.exec('COMMIT');
      this.committed = committed;
      return result;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // SQLite has already rolled back by itself, for example when the disk is full.
      }
      throw guard.failed ? guard.failed.error : error;
    } finally {
      guard.open = false;
      this.changing = false;
    }
  }

  /** One moment, also if another program, such as a database browser, writes at the same time. */
  override view(): RecordsView {
    if (this.changing) return super.view();
    this.db.exec('BEGIN');
    try {
      return super.view();
    } finally {
      this.db.exec('COMMIT');
    }
  }

  savedState<T>(name: SavedStateName): SavedState<T> {
    return {
      load: () => {
        const row = this.row('SELECT encrypted FROM saved_state WHERE name = ?', name);
        return row ? this.vault.open<T>(place.savedState(name), row.encrypted as Uint8Array) : null;
      },
      save: (state) => {
        this.db
          .prepare(
            `INSERT INTO saved_state (name, encrypted) VALUES (?, ?)
             ON CONFLICT (name) DO UPDATE SET encrypted = excluded.encrypted`,
          )
          .run(name, this.vault.seal(place.savedState(name), state));
      },
    };
  }

  filesInUse(): ReadonlySet<FileId> {
    const files = new Set<FileId>();
    for (const work of this.rows(workFrom, `${WORK} WHERE finished_at IS NULL`))
      if (work.facts.files) files.add(work.facts.files.history).add(work.facts.files.items);
    return files;
  }

  close(): void {
    if (this.db.isOpen) this.db.close();
  }
}

function isPromise(value: unknown): value is PromiseLike<unknown> {
  return (
    ((typeof value === 'object' && value !== null) || typeof value === 'function') &&
    'then' in value &&
    typeof value.then === 'function'
  );
}

/** The promises a change returned, by itself or in a list. */
function promisesIn(value: unknown): readonly PromiseLike<unknown>[] {
  if (Array.isArray(value)) return value.flatMap(promisesIn);
  return isPromise(value) ? [value] : [];
}

interface Guard {
  open: boolean;
  /** The first error of any function. In an object, because anything can be thrown. */
  failed: { readonly error: unknown } | null;
}

/**
 * The object a change works with. Every function of it refuses once the transaction is over, and
 * after the first error: a function that failed may have written half of what it does, and SQLite may
 * have ended the transaction by itself. So a caller that catches the error cannot save the rest.
 */
function guarded<T extends object>(records: T, guard: Guard): T {
  return new Proxy(records, {
    get(target, name) {
      const value: unknown = Reflect.get(target, name, target);
      if (typeof value !== 'function') return value;
      return (...values: unknown[]) => {
        if (!guard.open) throw new RecordsError('This change is over. Nothing was written.');
        if (guard.failed) throw new RecordsError('This change has failed. Nothing is saved.');
        try {
          return Reflect.apply(value, target, values) as unknown;
        } catch (error) {
          guard.failed = { error };
          throw error;
        }
      };
    },
  });
}
