/**
 * The nightly copy of Jellyport's own database (decision I of
 * docs/rewrite/design/04-architecture.md). It is made in the `backups` folder of the data folder,
 * checked where it lies, and seven good ones are kept. The key is never copied: without
 * `jellyport-1.key`, which the owner saves separately, a copy cannot be used.
 *
 * It talks to nobody, so an observe-only start makes it too (J).
 */
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { SecretCipher } from './crypto.js';
import { createPrivateFile, dataFiles, flush, removeDatabase, type DataFiles } from './db/files.js';
import { place, Vault } from './db/vault.js';
import type { BackupStatus } from './http/answers.js';
import { startPeriodicUpkeep } from './periodic-upkeep.js';
import { StartError } from './startup.js';

/** `own_copy` of the backup status, once there has been a copy or a try. */
export type OwnCopyStatus = NonNullable<BackupStatus['own_copy']>;

const KEEP = 7;
/**
 * DECISION: the design names no time. Four o'clock in the container's `TZ` lies between the other
 * two nightly files. A night that was missed is made up for as soon as the app runs.
 */
const HOUR = 4;
const RETRY_MS = 60 * 60_000;
const TICK_MS = 60_000;

/**
 * The only names this module writes or removes. The time is in UTC. A copy that failed its check
 * ends in `.damaged`, and one that is not finished in `.new`, with whatever SQLite puts beside it.
 */
const NAME =
  /^jellyport-1\.(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)-(\d\d)-(\d{3})Z\.db(\.damaged|\.new(?:-\w+)?)?$/;
const nameAt = (time: number) =>
  `jellyport-1.${new Date(time).toISOString().replace(/[:.]/g, '-')}.db`;

interface OwnFile {
  readonly path: string;
  readonly at: number;
  readonly kind: 'copy' | 'damaged' | 'unfinished';
}

/** What the tests replace. */
export interface OwnCopyHooks {
  readonly now?: () => number;
  /** Called with the finished file, before it is checked. */
  readonly written?: (path: string) => void;
}

export class OwnCopy {
  private readonly files: DataFiles;
  private readonly folder: string;
  private readonly now: () => number;
  private last: OwnCopyStatus | null = null;
  /** The times of the good copies, at the last look. */
  private good: readonly number[] = [];
  private failed_at: number | null = null;
  private stop: (() => Promise<void>) | null = null;

  constructor(
    data_dir: string,
    private readonly hooks: OwnCopyHooks = {},
  ) {
    // An empty name would mean the present folder.
    if (!data_dir.trim()) throw new StartError('data_dir_missing');
    this.files = dataFiles(data_dir);
    this.folder = join(this.files.folder, 'backups');
    this.now = hooks.now ?? Date.now;
  }

  /** Looks at the copies that are there and starts the timer. It never stops the app from starting. */
  start(): void {
    if (this.stop) return;
    try {
      this.remove('unfinished');
      const files = this.list();
      const copies = files.filter(({ kind }) => kind === 'copy').map((file) => this.checked(file));
      this.good = copies.flatMap(({ at, good }) => (good ? at : []));
      const damaged = files.filter(({ kind }) => kind === 'damaged');
      const newest = this.byAge([...copies, ...damaged.map(({ at }) => ({ at, good: false }))])[0];
      if (newest) this.report(newest.at, newest.good);
    } catch {
      this.report(this.now(), false);
    }
    this.stop = startPeriodicUpkeep(TICK_MS, [
      async () => {
        if (this.due()) this.run();
      },
    ]);
  }

  /** The timer has stopped when this is done. A copy is one synchronous call, so none is cut off. */
  async close(): Promise<void> {
    await this.stop?.();
    this.stop = null;
  }

  /** From memory: the state is asked for every few seconds. */
  status(): OwnCopyStatus | null {
    return this.last;
  }

  /** Makes a copy now. A failure is an answer, `good: false`, and never an error. */
  run(): OwnCopyStatus {
    const at = this.now();
    let good = false;
    try {
      good = this.make(at);
    } catch {
      // Nothing of the reason is told: it can hold a path.
    }
    this.failed_at = good ? null : at;
    try {
      this.tidy(good);
    } catch {
      this.failed_at = at;
    }
    return this.report(at, good);
  }

  private report(at: number, good: boolean): OwnCopyStatus {
    return (this.last = { at: new Date(at).toISOString(), good, kept: this.good.length });
  }

  /** Whether there is no good copy since the last four o'clock. After a failure, an hour's rest. */
  private due(): boolean {
    const now = this.now();
    if (this.failed_at !== null && now >= this.failed_at && now - this.failed_at < RETRY_MS)
      return false;
    const night = new Date(now);
    night.setHours(HOUR, 0, 0, 0);
    if (night.getTime() > now) night.setDate(night.getDate() - 1);
    return !this.good.some((at) => at >= night.getTime() && at <= now);
  }

  /** The file gets its name only once it is whole and checked. */
  private make(at: number): boolean {
    try {
      mkdirSync(this.folder, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    this.remove('unfinished');
    const copy = join(this.folder, nameAt(at));
    const unfinished = `${copy}.new`;
    try {
      createPrivateFile(unfinished);
      const db = new DatabaseSync(this.files.database, { readOnly: true });
      try {
        db.exec('PRAGMA busy_timeout = 5000');
        db.prepare('VACUUM INTO ?').run(unfinished);
      } finally {
        db.close();
      }
      flush(unfinished);
      this.hooks.written?.(unfinished);
      const good = this.fits(unfinished);
      if (!good) this.remove('damaged');
      renameSync(unfinished, good ? copy : `${copy}.damaged`);
      try {
        flush(this.folder);
      } catch {
        // Some network file systems cannot flush a folder.
      }
      return good;
    } finally {
      removeDatabase(unfinished);
    }
  }

  /**
   * Counts the good copies again, because an old one can go bad where it lies. Only after a good
   * copy is anything removed: what is older than the seventh good one, and the failed ones.
   */
  private tidy(good: boolean): void {
    const copies = this.byAge(
      this.list()
        .filter(({ kind }) => kind === 'copy')
        .map((file) => this.checked(file)),
    );
    const kept = copies.filter((copy) => copy.good).slice(0, KEEP);
    this.good = kept.map(({ at }) => at);
    if (!good) return;
    const oldest = kept.length === KEEP ? copies.indexOf(kept[KEEP - 1]!) : copies.length;
    for (const { path } of copies.slice(oldest + 1)) rmSync(path, { force: true });
    this.remove('damaged');
  }

  /**
   * Newest first. A copy from the future was made while the clock was wrong. It is older than the
   * one made now, or that one would be removed at once.
   */
  private byAge<T extends { readonly at: number }>(copies: readonly T[]): T[] {
    const now = this.now();
    return copies.toSorted((a, b) => Number(a.at > now) - Number(b.at > now) || b.at - a.at);
  }

  private checked(file: OwnFile): OwnFile & { readonly good: boolean } {
    return { ...file, good: this.fits(file.path) };
  }

  /**
   * SQLite's own check, then one encrypted row read with the live key (I). `immutable` keeps SQLite
   * from putting files beside the copy.
   */
  private fits(path: string): boolean {
    const url = pathToFileURL(path);
    url.searchParams.set('immutable', '1');
    let db: DatabaseSync | undefined;
    try {
      const vault = new Vault(new SecretCipher(readFileSync(this.files.key, 'utf8')));
      db = new DatabaseSync(url, { readOnly: true });
      db.exec('PRAGMA trusted_schema = OFF');
      if (db.prepare('PRAGMA integrity_check(1)').get()?.integrity_check !== 'ok') return false;
      const row = db.prepare("SELECT encrypted FROM settings WHERE name = 'first_start'").get();
      vault.open(place.setting('first_start'), row!.encrypted as Uint8Array);
      return true;
    } catch {
      return false;
    } finally {
      db?.close();
    }
  }

  private remove(kind: OwnFile['kind']): void {
    for (const file of this.list()) if (file.kind === kind) rmSync(file.path, { force: true });
  }

  private list(): readonly OwnFile[] {
    let entries;
    try {
      entries = readdirSync(this.folder, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    return entries.flatMap((entry): OwnFile[] => {
      const [, date, hour, minute, second, ms, end] = NAME.exec(entry.name) ?? [];
      const at = Date.parse(`${date}T${hour}:${minute}:${second}.${ms}Z`);
      if (!entry.isFile() || Number.isNaN(at)) return [];
      const kind = !end ? 'copy' : end === '.damaged' ? 'damaged' : 'unfinished';
      return [{ path: join(this.folder, entry.name), at, kind }];
    });
  }
}
