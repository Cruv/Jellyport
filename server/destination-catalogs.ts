import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdtemp, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  Connected,
  EmbyHistory,
  FileId,
  FileReady,
  FilesReady,
  JellyfinItems,
  NightlyInputs,
  Result,
} from './contracts.js';
import type { BackupStatus, FolderPair, Refusal, ServerId } from './http/answers.js';
import type { FileReasonCode } from './http/codes.js';
import { refuse } from './refuse.js';
import {
  busy,
  changed,
  connectionChanged,
  fileId,
  mayTryAgain,
  NIGHTLY_RETRY_MS,
  nightlyCode,
  NightlyError,
  nightlyRefusal,
  nightlySchedule,
  noFileReason,
  resultOf,
  saveState,
  type NightlyCode,
  type SourceSnapshots,
} from './source-snapshots.js';
import {
  MAX_CATALOG_BYTES,
  MAX_CATALOG_ITEMS,
  projectCatalogItem,
  isObject,
  JELLYFIN_BACKUP_ANSWER_MS,
  type ClientFactory,
  type MediaItem,
  type MediaAPI,
} from './media.js';
import type { PathMapping } from './matching.js';
import {
  BACKUP_CLEANUP_DEADLINE,
  BACKUP_CLEANUP_MAX_FILES,
  BACKUP_CLEANUP_ERROR,
  backupCleanupPrefix,
  validBackupCleanupResult,
  type OwnedJellyfinBackup,
  type BackupCleanupRequest,
  type BackupCleanupResult,
} from './jellyfin-backup-retention.js';
import { MediaError, ServiceError } from './errors.js';
import {
  sameJellyfinBackup,
  validJellyfinBackupName,
  type JellyfinBackupManifest,
} from './jellyfin-backup-api.js';
import {
  dailyImportDate,
  dailyImportSchedule,
  IMPORT_CATCHUP_MS,
  ImportCoordinator,
  type ImportOutcome,
} from './daily-import-schedule.js';
import { snapshotProcess } from './snapshot-process.js';
import {
  decryptDatabase,
  readEnvelope,
  snapshotKey,
  snapshotVersionProvenance,
  writeEnvelope,
  type SnapshotBinding,
} from './snapshot-files.js';
import {
  DESTINATION_CATALOG_MAX_AGE,
  DESTINATION_CATALOG_RECOVERY_DEADLINE,
  DESTINATION_CATALOG_REQUEST_MAX_AGE,
  destinationCatalogMetadata,
  destinationCatalogPrefix,
  sameDestinationBinding,
  sameDestinationSelection,
  validDestinationResult,
  validDestinationDiagnostic,
  validDestinationProgress,
  validDestinationErrorCode,
  destinationCatalogFailureMessage,
  type DestinationCatalogDiagnostic,
  type DestinationCatalogErrorCode,
  type DestinationCatalogProgress,
  type DestinationCatalogMetadata,
  type DestinationCatalogRequest,
  type DestinationCatalogResult,
} from './destination-catalog-files.js';

const CLEANUP_ERROR =
  'Temporary Jellyfin catalog cleanup failed. Review private storage permissions before importing or reading more data.';
const IDLE_MS = 60_000;
export const JELLYFIN_BACKUP_WAIT_MS = 30 * 60_000;
const BACKUP_POLL_MS = 15_000;
class BackupPreflightBusy extends NightlyError {}
interface BackupCreation {
  id: string;
  binding: DestinationCatalogRequest['binding'];
  connection: string;
  phase: 'creating' | 'waiting' | 'uncertain';
  started_at: string;
  deadline_at: string;
  baseline: string[];
  completed?: JellyfinBackupManifest;
}
const connectionHash = (connection: Connected<'jellyfin'> | null) =>
  createHash('sha256')
    .update(JSON.stringify([connection?.url, connection?.key]))
    .digest('hex');
const notReady = (
  reason: Exclude<FileReasonCode, 'account_not_in_file'>,
  made_at: string | null = null,
) => refuse('items_not_ready', { reason, made_at });
/** What the helper says about a failed import, as a code that may be answered. */
function importCode(code: DestinationCatalogErrorCode): NightlyCode {
  if (code === 'backup_missing') return 'no_file';
  if (code === 'backup_expired') return 'file_too_old';
  return ['timeout', 'storage_error', 'interrupted', 'canceled', 'worker_failed'].includes(code)
    ? 'unexpected'
    : 'file_unreadable';
}
const BACKUP_UNCERTAIN =
  'Jellyfin backup completion could not be confirmed. No new backup will be requested automatically. Check Jellyfin Backups, then refresh status. Confirm it has finished or stopped before releasing this attempt. The last saved catalog is preserved.';
/**
 * `absent`: the last list from Jellyfin did not name it. It is then left out of what is shown, and it
 * counts again when a list names it again.
 */
type Absent = { absent?: true };
/** Longest list of absent backups that is remembered. More than a year of nights. */
const ABSENT_KEPT = 400;
/** What `saved_state` keeps under `jellyfin_backup` (C). */
export interface JellyfinBackupState {
  generations: DestinationCatalogResult[];
  active?: DestinationCatalogRequest;
  active_publication_pending?: boolean;
  backup_preflight_retry_at?: string;
  backup_creation?: BackupCreation;
  last_attempt_at: string | null;
  last_error: string | null;
  last_code: NightlyCode | null;
  last_finished_at: string | null;
  last_successful_at?: string;
  last_outcome?: ImportOutcome;
  last_scheduled_date?: string;
  last_diagnostic?: DestinationCatalogDiagnostic;
  last_error_code?: DestinationCatalogErrorCode | null;
  /** "Made" and "read" apart (I): the newest backup Jellyfin finished, and the last one read. */
  last_made_at: string | null;
  last_read_at: string | null;
  /** Backups this app asked for and Jellyfin confirmed. Only these are ever cleaned up. */
  owned_backups: Array<OwnedJellyfinBackup & Absent>;
  /** Backups found after a lost answer. They may be ours, so they are counted and never deleted. */
  unclaimed_backups: Array<{ binding: SnapshotBinding; name: string } & Absent>;
  /** The newest finished backup that nothing could read yet. Read when the helper is back. */
  unread_backup?: { id: string; binding: SnapshotBinding; manifest: JellyfinBackupManifest };
  /**
   * The last backup asked for by hand. `ended_at` is there once it was good. `late_made_at`: its
   * result was unknown for a while, so when it was made counts and not when it was found.
   */
  by_hand?: { attempt_id: string; server_id: string; ended_at?: string; late_made_at?: string };
  backup_cleanup: {
    pending?: BackupCleanupRequest;
    last_run_at: string | null;
    last_outcome: 'succeeded' | 'failed' | 'interrupted' | null;
    last_deleted: number;
    error: string | null;
  };
}
interface DatabaseEntry {
  promise: Promise<string>;
  directory?: string;
  users: number;
  lastUsed: number;
}
function canceled(): ServiceError {
  return new ServiceError('Saved Jellyfin catalog preparation was canceled.');
}
function check(signal: AbortSignal): void {
  if (signal.aborted) throw canceled();
}
async function cancelable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  check(signal);
  return new Promise<T>((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener('abort', abort);
      reject(canceled());
    };
    signal.addEventListener('abort', abort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', abort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', abort);
        reject(error);
      },
    );
    if (signal.aborted) abort();
  });
}
function selectedBackup({
  name,
  created_at,
  database,
  metadata,
  trickplay,
  subtitles,
}: JellyfinBackupManifest) {
  return { name, created_at, options: { database, metadata, trickplay, subtitles } };
}
function current(value: DestinationCatalogResult): boolean {
  return (
    validDestinationResult(value) &&
    Date.now() - Date.parse(value.backup_created_at!) <= DESTINATION_CATALOG_MAX_AGE &&
    Date.parse(value.backup_created_at!) <= Date.now() + 60_000 &&
    Date.parse(value.finished_at) <= Date.now() + 60_000
  );
}
function neutralItems(value: unknown, trustedMembership = false): MediaItem[] {
  if (!Array.isArray(value) || value.length > MAX_CATALOG_ITEMS)
    throw new ServiceError('The saved Jellyfin catalog returned too many matching candidates.');
  let bytes = 2;
  return value.map((raw) => {
    const item = projectCatalogItem(raw);
    if (trustedMembership && isObject(raw) && Object.hasOwn(raw, 'JellyportLibraryConfigHash')) {
      if (
        typeof raw.JellyportLibraryConfigHash !== 'string' ||
        !/^[a-f0-9]{64}$/.test(raw.JellyportLibraryConfigHash)
      )
        throw new ServiceError(
          'The saved Jellyfin library configuration is invalid. Import again.',
        );
      item.JellyportLibraryConfigHash = raw.JellyportLibraryConfigHash;
    }
    // Only the authenticated private projection worker can supply this reserved
    // membership field. Remote DTO projectors deliberately never copy it.
    if (trustedMembership && isObject(raw) && Object.hasOwn(raw, 'JellyportLibraryIds')) {
      const ids = raw.JellyportLibraryIds;
      if (
        !Array.isArray(ids) ||
        item.JellyportLibraryConfigHash === undefined ||
        ids.length > 1000 ||
        ids.some((id) => typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id)) ||
        new Set(ids).size !== ids.length
      )
        throw new ServiceError('The saved Jellyfin library membership is invalid. Import again.');
      item.JellyportLibraryIds = [...ids] as string[];
    }
    bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
    if (bytes > MAX_CATALOG_BYTES)
      throw new ServiceError(
        'The saved Jellyfin matching candidates exceed the supported account size.',
      );
    return item;
  });
}

export class DestinationCatalogs {
  private readonly directory = process.env.JELLYPORT_SNAPSHOT_DIR || '';
  private key?: Buffer;
  private state: JellyfinBackupState;
  private timer?: ReturnType<typeof setInterval>;
  private ticking = false;
  private stopping = false;
  private clearing = false;
  private starting = false;
  private backupSelectionSupported = false;
  private backupCleanupSupported = false;
  private cleanupStarting = false;
  private backupClient?: MediaAPI;
  private readonly backupReadClients = new Set<MediaAPI>();
  private backupPollAt = 0;
  private backupRetryAt = 0;
  private handoffRetryAt = 0;
  private unreadRetryAt = 0;
  /** Why the kept backup is not read now, although the helper is there. */
  private unreadWait: NightlyCode | null = null;
  private readonly imports: ImportCoordinator;
  private revision = 0;
  private readonly reads = new AbortController();
  /** Imports this start asked for. In an observe-only start only their files are removed (J). */
  private readonly requested = new Set<string>();
  private readonly databases = new Map<string, DatabaseEntry>();
  private readonly pendingCleanup = new Set<string>();
  constructor(
    private readonly inputs: NightlyInputs<'jellyfin', JellyfinBackupState>,
    private readonly options: {
      demo?: boolean;
      clientFactory: ClientFactory;
      /** The lock that both nightly classes share. */
      imports?: ImportCoordinator;
    },
  ) {
    const mode = process.env.JELLYPORT_JELLYFIN_CATALOG_MODE;
    if (mode !== undefined && mode !== '' && mode !== 'backup')
      throw new ServiceError('JELLYPORT_JELLYFIN_CATALOG_MODE must be backup or unset.');
    this.state = inputs.state.load() ?? {
      generations: [],
      last_attempt_at: null,
      last_error: null,
      last_code: null,
      last_finished_at: null,
      last_made_at: null,
      last_read_at: null,
      owned_backups: [],
      unclaimed_backups: [],
      backup_cleanup: { last_run_at: null, last_outcome: null, last_deleted: 0, error: null },
    };
    this.imports = options.imports ?? new ImportCoordinator();
    const retryAt = Date.parse(this.state.backup_preflight_retry_at ?? '');
    if (Number.isFinite(retryAt) && retryAt <= Date.now() + NIGHTLY_RETRY_MS)
      this.backupRetryAt = retryAt;
    if (this.state.backup_cleanup.pending)
      this.imports.restore(`jellyfin-cleanup:${this.state.backup_cleanup.pending.id}`);
    if (this.state.active) this.imports.restore(`jellyfin:${this.state.active.id}`);
    if (this.state.backup_creation) {
      // The server has no idempotency key or job cancellation API. A saved POST
      // intent is reconciled read-only after restart, never sent a second time.
      if (this.state.backup_creation.phase === 'creating')
        this.state.backup_creation.phase = 'waiting';
      // An unknown backup no longer holds the lock, so it does not take it back either (I).
      if (this.state.backup_creation.phase !== 'uncertain')
        this.imports.restore(`jellyfin:${this.state.backup_creation.id}`);
    }
    if (
      !this.state.active &&
      !this.state.backup_creation &&
      this.state.last_outcome === 'running'
    ) {
      this.state.last_outcome = 'interrupted';
      this.state.last_error_code = 'interrupted';
      this.state.last_code = 'unexpected';
      this.state.last_finished_at = new Date().toISOString();
      this.state.last_error =
        'Jellyfin import preparation was interrupted before a helper request was saved. Check status before starting a new import. Any previously saved catalog is preserved.';
      this.save();
    }
  }
  private save() {
    saveState(this.inputs.state, this.state);
  }
  /**
   * What a night does. An observe-only start asks Jellyfin for no backup (J).
   * DECISION: it reads the newest backup that is already there instead, because imports go on.
   */
  private get creates(): boolean {
    return !this.inputs.observe_only;
  }
  private clock() {
    return nightlySchedule(this.inputs.schedule().at, this.inputs.connection() !== null);
  }
  private schedule() {
    const config = this.clock();
    const next = dailyImportSchedule(config, this.state.last_scheduled_date);
    const at = next.due?.at ?? next.next_run_at;
    return at && this.byHandCounts(at)
      ? dailyImportSchedule(config, dailyImportDate(Date.parse(at), config.time_zone))
      : next;
  }
  /**
   * A good run by hand that ended less than an hour before a night, or in its hour, is that night's.
   * DECISION: for the Jellyfin backup only, where a second run would make a second backup. The Emby
   * file is made by Emby itself: reading it again costs little, and may find a newer one.
   */
  private byHandCounts(night: string): boolean {
    const run = this.state.by_hand;
    const ended = Date.parse(run?.ended_at ?? '');
    return (
      this.creates &&
      // Another Jellyfin may have been linked since: its night is its own.
      run?.server_id.toLowerCase() === this.inputs.connection()?.server_id.toLowerCase() &&
      ended > Date.parse(night) - IMPORT_CATCHUP_MS &&
      // A time that is still to come is a clock that was wrong.
      ended <= Date.now() + 60_000
    );
  }
  /** Why there is no newer file: the last run, or what a kept backup waits for now. */
  private code(): NightlyCode | null {
    return (this.state.unread_backup && this.unreadWait) || this.state.last_code;
  }
  private endByHand(attempt: string): void {
    const run = this.state.by_hand;
    // Only once: a kept backup that is read hours later is not a new run.
    if (run?.attempt_id === attempt) run.ended_at ??= run.late_made_at ?? new Date().toISOString();
  }
  private mayRemove(id: string): boolean {
    return !this.inputs.observe_only || this.requested.has(id);
  }
  /** Runs without a shared folder too: a Jellyfin backup needs neither folder nor helper (I). */
  async start(): Promise<void> {
    if (this.options.demo || this.timer) return;
    // First, so that a look that fails, such as one that cannot save, does not end the nights.
    this.timer = setInterval(() => void this.tick().catch(() => {}), 2000);
    this.timer.unref();
    await this.tick();
  }
  /** A shared folder that is not there yet, or not writable, is tried again on every tick. */
  private async openFolder(): Promise<void> {
    if (this.key || !this.directory) return;
    let key: Buffer;
    try {
      key = await snapshotKey(this.directory, true);
      if (!this.inputs.observe_only)
        for (const name of await readdir(this.directory))
          if (/^read-jellyfin-[a-f0-9-]{36}-[A-Za-z0-9]+$/.test(name))
            await rm(join(this.directory, name), { recursive: true, force: true });
    } catch {
      return;
    }
    this.key = key;
  }
  private async helper(): Promise<boolean> {
    this.backupSelectionSupported = false;
    this.backupCleanupSupported = false;
    if (!this.key || this.options.demo) return false;
    try {
      const value = await readEnvelope<{
        version: number;
        jellyfin_catalog_enabled?: boolean;
        jellyfin_backup_selection_enabled?: boolean;
        jellyfin_backup_cleanup_enabled?: boolean;
        updated_at: string;
      }>(join(this.directory, 'helper.status'), this.key);
      if (
        value.version !== 1 ||
        value.jellyfin_catalog_enabled !== true ||
        typeof value.updated_at !== 'string' ||
        !Number.isFinite(Date.parse(value.updated_at)) ||
        Math.abs(Date.now() - Date.parse(value.updated_at)) >= 20_000
      )
        return false;
      this.backupSelectionSupported = value.jellyfin_backup_selection_enabled === true;
      this.backupCleanupSupported = value.jellyfin_backup_cleanup_enabled === true;
      return true;
    } catch {
      return false;
    }
  }
  private pins(): ReadonlySet<string> {
    return this.inputs.in_use();
  }
  private async completeFile(value: DestinationCatalogResult): Promise<boolean> {
    try {
      const stat = await lstat(
        join(this.directory, `${destinationCatalogPrefix(value.id)}.db.enc`),
      );
      return stat.isFile() && !stat.isSymbolicLink() && stat.size === value.bytes! + 28;
    } catch {
      return false;
    }
  }
  /** Details, with texts for a developer. What may be answered is `nightly()` and `ready()`. */
  async status() {
    const available = await this.helper();
    const latest = this.state.generations[0];
    const creation = this.state.backup_creation;
    const cleanup = this.state.backup_cleanup;
    const unknown = creation?.phase === 'uncertain';
    const schedule = this.schedule();
    return {
      backup_cleanup: {
        supported: available && this.backupCleanupSupported,
        running: this.cleanupStarting || !!cleanup.pending,
        owned_backups: this.state.owned_backups.filter((entry) => !entry.absent).length,
        last_run_at: cleanup.last_run_at,
        last_outcome: cleanup.last_outcome,
        last_deleted: cleanup.last_deleted,
        error: cleanup.error,
      },
      backup_creation: creation
        ? {
            attempt_id: creation.id,
            phase: creation.phase,
            started_at: creation.started_at,
            deadline_at: creation.deadline_at,
          }
        : null,
      next_run_at:
        this.backupRetryAt > Date.now() && schedule.due
          ? new Date(this.backupRetryAt).toISOString()
          : schedule.next_run_at,
      configured: !!this.key,
      available,
      usable: (await this.ready()).ready,
      running:
        this.starting ||
        !!this.state.active ||
        this.cleanupStarting ||
        !!cleanup.pending ||
        (!!creation && !unknown),
      record: latest && validDestinationResult(latest) ? destinationCatalogMetadata(latest) : null,
      last_attempt_at: this.state.last_attempt_at,
      last_finished_at: this.state.last_finished_at,
      last_successful_at: this.state.last_successful_at ?? null,
      last_error: this.state.last_error,
      last_code: this.code(),
      error_code: this.state.last_error_code ?? null,
      diagnostic: this.state.last_diagnostic ?? null,
      last_outcome:
        this.starting || this.state.active || (creation && !unknown)
          ? ('running' as const)
          : (this.state.last_outcome ?? null),
    };
  }
  /** This file's part of `BackupStatus` (E, I), with the two facts about the helper. */
  async nightly(): Promise<
    Pick<BackupStatus, 'jellyfin'> & { readonly helper: boolean; readonly folder: boolean }
  > {
    const status = await this.status();
    const creation = this.state.backup_creation;
    const inProgress = creation?.id ?? this.state.active?.id;
    return {
      helper: status.available && this.backupSelectionSupported,
      folder: status.configured,
      jellyfin: {
        at: this.inputs.schedule().at,
        next_run_at: status.next_run_at,
        running: status.running,
        // DECISION: a backup that was made is good, read or not; else three nights without a helper
        // would become a question (I). `ready()` says whether there is a file to copy from.
        last_good_at: this.state.last_made_at,
        code: status.last_code,
        last_made_at: this.state.last_made_at,
        last_read_at: this.state.last_read_at,
        attempt: creation
          ? {
              id: creation.id,
              started_at: creation.started_at,
              uncertain: creation.phase === 'uncertain',
            }
          : null,
        cleans_up: status.backup_cleanup.supported && !this.inputs.observe_only,
        left_over:
          this.state.unclaimed_backups.filter((entry) => !entry.absent).length +
          this.state.owned_backups.filter(
            (entry) => !entry.absent && !entry.fingerprint && entry.attempt_id !== inProgress,
          ).length,
      },
    };
  }
  private foreign(value: DestinationCatalogResult): 'no_file' | 'wrong_server' | null {
    const connection = this.inputs.connection();
    // DECISION: while Jellyfin is not connected there is no linked server, so no file counts.
    if (!connection) return 'no_file';
    if (value.binding.server_id.toLowerCase() !== connection.server_id.toLowerCase())
      return 'wrong_server';
    // The same server at a new address: the next import is the first one from there.
    return sameDestinationBinding(value.binding, connection) ? null : 'no_file';
  }
  /** Whether the newest file can be used for a copy now (B, D). It needs no helper: only a new one does. */
  async ready(): Promise<FileReady> {
    const latest = this.state.generations[0];
    const last_good_at = latest ? new Date(latest.backup_created_at!).toISOString() : null;
    const no = (reason: Exclude<FileReasonCode, 'account_not_in_file'>): FileReady => ({
      ready: false,
      reason,
      last_good_at,
    });
    if (!this.key) return no('folder_missing');
    if (!latest) return no((await this.helper()) ? noFileReason(this.code()) : 'helper_missing');
    const foreign = this.foreign(latest);
    if (foreign) return no(foreign);
    if (!validDestinationResult(latest) || !(await this.completeFile(latest)))
      return no('file_unreadable');
    if (!current(latest)) return no('file_too_old');
    return {
      ready: true,
      id: fileId(latest.id),
      fingerprint: latest.backup_fingerprint!,
      made_at: last_good_at!,
      import_began_at: latest.requested_at,
    };
  }
  /** `POST /api/backups/run` for this file (E): asks Jellyfin for a backup now. */
  async run(): Promise<Result<void>> {
    try {
      await this.refresh(true);
      return { ok: true, value: undefined };
    } catch (error) {
      return { ok: false, refusal: nightlyRefusal(error, 'jellyfin') };
    }
  }
  /** `POST /api/backups/release` (E): the owner gives up the attempt named. */
  async release(attempt: string): Promise<Result<void>> {
    try {
      await this.acknowledgeBackup(attempt);
      return { ok: true, value: undefined };
    } catch (error) {
      return { ok: false, refusal: nightlyRefusal(error, 'jellyfin') };
    }
  }
  /** The titles of one file that may match one history (D). */
  async items(
    file: FileId,
    history: EmbyHistory,
    folders: readonly FolderPair[],
    signal?: AbortSignal,
  ): Promise<Result<JellyfinItems, 'items_not_ready'>> {
    try {
      const metadata = await this.metadata(file);
      const items = await this.candidates(file, [...history.entries], [...folders], signal);
      const stored = this.state.generations.find((record) => record.id === file)!;
      return {
        ok: true,
        value: {
          file,
          made_at: new Date(metadata.backup_created_at).toISOString(),
          server_id: stored.binding.server_id as ServerId<'jellyfin'>,
          items,
        },
      };
    } catch (error) {
      if (signal?.aborted || this.stopping) throw error;
      const refusal: Refusal = nightlyRefusal(error, 'jellyfin');
      return {
        ok: false,
        refusal: refusal.code === 'items_not_ready' ? refusal : notReady('file_unreadable'),
      };
    }
  }
  private async queueBackupCleanup(binding: DestinationCatalogRequest['binding']) {
    const { keep } = this.inputs.schedule();
    if (
      this.inputs.observe_only ||
      // Fewer than one would mean "delete all of them".
      !Number.isInteger(keep) ||
      keep < 1 ||
      this.stopping ||
      this.starting ||
      this.cleanupStarting ||
      this.state.backup_creation ||
      this.state.active ||
      this.state.backup_cleanup.pending
    )
      return;
    const owned = this.state.owned_backups
      .filter((entry) => sameDestinationBinding(entry.binding, binding))
      .sort((a, b) => Date.parse(b.manifest.created_at) - Date.parse(a.manifest.created_at));
    const protectedDates = new Set(
      this.state.generations
        .filter((entry) => sameDestinationBinding(entry.binding, binding))
        .map((entry) => entry.backup_created_at),
    );
    if (owned.length <= keep) return;
    const id = randomUUID(),
      owner = `jellyfin-cleanup:${id}`;
    if (!this.imports.acquire(owner)) return;
    this.cleanupStarting = true;
    const cleanup = this.state.backup_cleanup;
    cleanup.last_run_at = new Date().toISOString();
    cleanup.last_deleted = 0;
    try {
      if (!(await this.helper()) || !this.backupCleanupSupported)
        throw new Error('Cleanup helper unavailable.');
      const connection = this.inputs.connection();
      if (!connection || !sameDestinationBinding(binding, connection))
        throw new Error('Cleanup server changed.');
      const client = this.options.clientFactory(connection.url, connection.key, 'jellyfin');
      this.backupReadClients.add(client);
      let present: JellyfinBackupManifest[];
      try {
        const matches = await this.matchesLiveBinding(client, binding);
        if (
          this.stopping ||
          this.state.active ||
          this.state.backup_creation ||
          connectionChanged(connection, this.inputs.connection()) ||
          !matches
        )
          throw new Error('Cleanup server changed.');
        if (!client.jellyfinBackups) throw new Error('Backup listing unavailable.');
        // This bounded native manifest listing is positive presence evidence, not
        // a catalog scan. An unavailable listing never prunes ownership records.
        present = await client.jellyfinBackups('catalog-import');
        if (!(await this.matchesLiveBinding(client, binding)))
          throw new Error('Cleanup server changed.');
      } finally {
        this.backupReadClients.delete(client);
        await client.close();
      }
      if (
        this.stopping ||
        connectionChanged(connection, this.inputs.connection()) ||
        this.inputs.schedule().keep !== keep ||
        this.state.active ||
        this.state.backup_creation
      )
        throw new Error('Cleanup settings changed.');
      const byName = new Map(present.map((entry) => [entry.name, entry]));
      this.noteAbsent(binding, present);
      const unchanged = owned.filter((entry) => {
        const current = byName.get(entry.manifest.name);
        return !!current && sameJellyfinBackup(current, entry.manifest);
      });
      const candidates = unchanged
        .slice(keep)
        .filter((entry) => entry.fingerprint && !protectedDates.has(entry.manifest.created_at))
        .slice(0, BACKUP_CLEANUP_MAX_FILES);
      if (!candidates.length) {
        cleanup.last_outcome = 'succeeded';
        cleanup.error = null;
        this.save();
        return;
      }
      const request: BackupCleanupRequest = {
        purpose: 'jellyfin_backup_cleanup',
        id,
        requested_at: new Date().toISOString(),
        binding: { ...binding },
        backups: candidates.map((entry) => ({
          manifest: { ...entry.manifest },
          fingerprint: entry.fingerprint!,
        })),
      };
      cleanup.pending = request;
      cleanup.last_outcome = null;
      cleanup.error = null;
      // Durable exact deletion intent precedes publication. A restart only checks this result.
      this.save();
      await writeEnvelope(
        join(this.directory, `${backupCleanupPrefix(request.id)}.request`),
        request,
        this.key!,
      );
    } catch {
      if (!cleanup.pending) cleanup.last_outcome = 'failed';
      cleanup.error = BACKUP_CLEANUP_ERROR;
      this.save();
    } finally {
      this.cleanupStarting = false;
      if (!cleanup.pending) this.imports.release(owner);
    }
  }
  /**
   * Which backups Jellyfin's list names. A list never makes the app forget one: Jellyfin leaves out
   * what it cannot read at that moment, and an empty list may only mean that its folder is away.
   * The same server at a new address counts as another one here, as in every comparison of backups:
   * those made under the old address are not cleaned up. Safe, and it stands.
   */
  private noteAbsent(binding: SnapshotBinding, present: JellyfinBackupManifest[]): void {
    if (!present.length) return;
    const names = new Set(present.map((entry) => entry.name));
    const note = <T extends { binding: SnapshotBinding } & Absent>(
      entries: T[],
      name: (entry: T) => string,
    ): T[] => {
      for (const entry of entries)
        if (!sameDestinationBinding(entry.binding, binding)) continue;
        else if (names.has(name(entry))) delete entry.absent;
        else entry.absent = true;
      // DECISION: bounded, because the state is written often. The oldest absent ones go first.
      const excess = entries.filter((entry) => entry.absent).length - ABSENT_KEPT;
      if (excess <= 0) return entries;
      const drop = new Set(entries.filter((entry) => entry.absent).slice(0, excess));
      return entries.filter((entry) => !drop.has(entry));
    };
    this.state.owned_backups = note(this.state.owned_backups, (entry) => entry.manifest.name);
    this.state.unclaimed_backups = note(this.state.unclaimed_backups, (entry) => entry.name);
  }
  private async reconcileBackupCleanup() {
    const cleanup = this.state.backup_cleanup,
      request = cleanup.pending!;
    let result: BackupCleanupResult | undefined;
    try {
      if (this.key)
        result = await readEnvelope(
          join(this.directory, `${backupCleanupPrefix(request.id)}.result`),
          this.key,
        );
    } catch {}
    if (result && validBackupCleanupResult(result, request)) {
      this.state.owned_backups = this.state.owned_backups.filter(
        (entry) =>
          !sameDestinationBinding(entry.binding, request.binding) ||
          !result!.removed.includes(entry.manifest.name),
      );
      cleanup.last_run_at = result.finished_at;
      cleanup.last_outcome = result.ok ? 'succeeded' : 'failed';
      cleanup.last_deleted = result.removed.length;
      cleanup.error = result.ok ? null : BACKUP_CLEANUP_ERROR;
    } else if (
      Date.now() - Date.parse(request.requested_at) >
      BACKUP_CLEANUP_DEADLINE + 6 * 60_000
    ) {
      cleanup.last_run_at = new Date().toISOString();
      cleanup.last_outcome = 'interrupted';
      cleanup.error = BACKUP_CLEANUP_ERROR;
    } else return;
    delete cleanup.pending;
    this.imports.release(`jellyfin-cleanup:${request.id}`);
    this.save();
    // Retain the authenticated terminal receipt beyond request freshness to reject replays.
    if (this.key && !this.inputs.observe_only)
      await rm(join(this.directory, `${backupCleanupPrefix(request.id)}.request`), { force: true });
  }
  private async matchesLiveBinding(
    client: MediaAPI,
    binding: DestinationCatalogRequest['binding'],
  ): Promise<boolean> {
    const info = await client.systemInfo();
    return typeof info.Id === 'string' && info.Id.toLowerCase() === binding.server_id.toLowerCase();
  }
  /**
   * Reads the newest backup, or first asks for one. Making a backup needs neither the folder nor the
   * helper; reading one needs both (I).
   */
  async refresh(createBackup = false, scheduledDate?: string) {
    const revision = this.revision;
    if (this.stopping || this.clearing)
      throw new NightlyError('The Jellyfin import is changing or stopping. Retry shortly.', busy());
    if (this.options.demo)
      throw new NightlyError('Jellyfin backups are unavailable in demo mode.', refuse('demo'));
    if (createBackup && this.inputs.observe_only)
      throw new NightlyError(
        'No backup is requested in an observe-only start.',
        refuse('observe_only'),
      );
    const connection = this.inputs.connection();
    if (!connection)
      throw new NightlyError(
        'Jellyfin is not connected.',
        refuse('not_connected', { service: 'jellyfin' }),
      );
    const id = randomUUID();
    const owner = `jellyfin:${id}`;
    if (
      this.cleanupStarting ||
      this.state.active ||
      this.state.backup_creation ||
      this.state.backup_cleanup.pending ||
      !this.imports.acquire(owner)
    )
      throw new NightlyError(
        'A backup import or capture is already running. Wait for it to finish.',
        this.state.backup_creation?.phase === 'uncertain' ? refuse('result_unknown') : busy(),
      );
    this.starting = true;
    const before = resultOf(this.state);
    const diagnosticBefore = this.state.last_diagnostic;
    const errorCodeBefore = this.state.last_error_code;
    this.state.last_attempt_at = new Date().toISOString();
    this.state.last_finished_at = null;
    this.state.last_outcome = 'running';
    this.state.last_error = null;
    this.state.last_error_code = null;
    this.state.last_code = null;
    delete this.state.last_diagnostic;
    const claimedBefore = this.state.last_scheduled_date;
    try {
      const due = this.schedule().due;
      // Importing an old archive is not evidence that a create-before-import
      // occurrence has run. Preserve the legacy import-only deduplication rule.
      if (due && !this.creates) this.state.last_scheduled_date = due.date;
      this.save();
      if (!createBackup) {
        if (!this.key || !(await this.helper()))
          throw new NightlyError(
            'The Jellyfin backup helper is unavailable. Check its backup folder and shared directory.',
            notReady(this.key ? 'helper_missing' : 'folder_missing'),
          );
        if (this.state.active)
          throw new NightlyError('A Jellyfin catalog import is already running.', busy());
        await this.prune();
        if (this.pendingCleanup.size)
          throw new NightlyError(CLEANUP_ERROR, notReady('file_unreadable'));
        if (this.state.generations.length >= 8)
          throw new NightlyError(
            'Older Jellyfin catalogs are still used by jobs. Finish them before importing again.',
            busy(),
          );
      }
      const client = this.options.clientFactory(connection.url, connection.key, 'jellyfin');
      let keepClient = false;
      if (createBackup) this.backupReadClients.add(client);
      let request: DestinationCatalogRequest;
      try {
        const info = await client.systemInfo();
        if (typeof info.Id !== 'string' || !/^[a-f0-9]{32}$/i.test(info.Id))
          throw new NightlyError(
            'The linked Jellyfin server identity could not be verified.',
            refuse('unexpected'),
          );
        if (info.Id.toLowerCase() !== connection.server_id.toLowerCase())
          throw new NightlyError(
            'The linked Jellyfin server identity changed. Restore its connection before importing.',
            refuse('wrong_server', { server: 'jellyfin' }),
          );
        const version = snapshotVersionProvenance(info.Version);
        request = {
          purpose: 'jellyfin_catalog',
          id,
          requested_at: new Date().toISOString(),
          binding: {
            url: new URL(connection.url).toString(),
            server_id: info.Id,
            ...(version ? { version } : {}),
          },
        };
        const verifyBackupServer = async () => {
          if (!(await this.matchesLiveBinding(client, request.binding)))
            throw new NightlyError(
              'The linked Jellyfin identity changed while listing backups. Refresh the connection before importing.',
              refuse('wrong_server', { server: 'jellyfin' }),
            );
        };
        if (createBackup) {
          if (
            !client.jellyfinBackups ||
            !client.createJellyfinBackup ||
            !client.jellyfinBackupTasks
          )
            throw new NightlyError(
              'The linked Jellyfin connection does not support native backup creation.',
              refuse('unexpected'),
            );
          const tasks = await client.jellyfinBackupTasks();
          if (tasks.some((task) => task.key === 'RefreshLibrary' && task.state !== 'Idle'))
            throw new BackupPreflightBusy(
              scheduledDate
                ? 'Jellyfin is scanning its library. No backup was requested; Jellyport will retry preflight once per minute within this scheduled hour.'
                : 'Jellyfin is scanning its library. No backup was requested; retry after the scan finishes.',
              refuse('media_busy', { server: 'jellyfin' }),
            );
          // DECISION: a renamed archive, or a backup without a database, is left out of the list
          // instead of failing it. One such file would otherwise stop every night, and neither can
          // be mistaken for the new backup, which has a canonical name and a database.
          const baseline = await client.jellyfinBackups('catalog-import');
          await verifyBackupServer();
          if (
            this.stopping ||
            this.clearing ||
            this.revision !== revision ||
            connectionChanged(connection, this.inputs.connection())
          )
            throw new NightlyError(
              'The Jellyfin connection or import changed. Reload before importing.',
              changed(),
            );
          this.noteAbsent(request.binding, baseline);
          const started_at = new Date().toISOString();
          const backup: BackupCreation = {
            id,
            binding: request.binding,
            connection: connectionHash(connection),
            phase: 'creating',
            started_at,
            deadline_at: new Date(Date.now() + JELLYFIN_BACKUP_WAIT_MS).toISOString(),
            baseline: baseline.map((entry) => entry.name),
          };
          const byHandBefore = this.state.by_hand;
          this.state.backup_creation = backup;
          this.unreadWait = null;
          if (scheduledDate) delete this.state.by_hand;
          else this.state.by_hand = { attempt_id: id, server_id: request.binding.server_id };
          // A backup asked for by hand inside tonight's hour is tonight's backup.
          const claimed = scheduledDate ?? due?.date;
          if (claimed) this.state.last_scheduled_date = claimed;
          this.backupRetryAt = 0;
          delete this.state.backup_preflight_retry_at;
          // Commit the intent BEFORE issuing this non-idempotent mutation.
          try {
            this.save();
          } catch (error) {
            // Nothing is sent, so there is no attempt to wait for either.
            delete this.state.backup_creation;
            if (byHandBefore) this.state.by_hand = byHandBefore;
            else delete this.state.by_hand;
            throw error;
          }
          keepClient = true;
          this.backupClient = client;
          void this.createBackup(backup, client).catch(() => {
            // A failed persistence/close cannot authorize another mutation.
            try {
              if (!this.stopping) this.uncertainBackup(backup);
            } catch {}
          });
          return this.status();
        }
        if (this.backupSelectionSupported && client.jellyfinBackups) {
          // The native API lists completed archives. A filename on disk may still
          // be an unfinished ZIP, and its local-time name is not a UTC ordering.
          const completed = await client.jellyfinBackups('catalog-import');
          await verifyBackupServer();
          const latest = [...completed].sort(
            (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at),
          )[0];
          if (!latest)
            throw new NightlyError(
              'No completed Jellyfin backup was found. Create a database backup or enable scheduled backup creation.',
              notReady('no_file'),
            );
          request.expected_backup = selectedBackup(latest);
        }
      } finally {
        this.backupReadClients.delete(client);
        if (!keepClient) await client.close();
      }
      if (
        this.state.active ||
        this.stopping ||
        this.clearing ||
        this.revision !== revision ||
        this.pendingCleanup.size ||
        connectionChanged(connection, this.inputs.connection())
      )
        throw new NightlyError(
          'The Jellyfin connection or import changed. Reload before importing.',
          changed(),
        );
      this.requested.add(id);
      this.state.active = request;
      this.state.last_attempt_at = request.requested_at;
      this.state.last_error = null;
      this.save();
      try {
        await writeEnvelope(
          join(this.directory, `${destinationCatalogPrefix(request.id)}.request`),
          request,
          this.key!,
        );
      } catch {
        delete this.state.active;
        throw new NightlyError(
          'Unable to request the Jellyfin catalog import.',
          notReady('folder_missing'),
        );
      }
      return this.status();
    } catch (error) {
      if (this.state.backup_creation) throw error;
      if (error instanceof BackupPreflightBusy || mayTryAgain(error)) {
        // Nothing was asked for, so the night is not used up.
        this.state.last_scheduled_date = claimedBefore;
        if (scheduledDate) {
          this.backupRetryAt = Date.now() + NIGHTLY_RETRY_MS;
          this.state.backup_preflight_retry_at = new Date(this.backupRetryAt).toISOString();
        }
      } else if (scheduledDate) this.state.last_scheduled_date = scheduledDate;
      delete this.state.active;
      this.state.last_finished_at = new Date().toISOString();
      this.state.last_outcome = 'failed';
      this.state.last_code = nightlyCode(nightlyRefusal(error, 'jellyfin'));
      this.state.last_error =
        error instanceof ServiceError || error instanceof MediaError
          ? error.message
          : 'Jellyfin catalog import could not start. Check the helper and configured Jellyfin connection. Any previously saved catalog is preserved.';
      if (createBackup && !scheduledDate) {
        // Asked for by hand and refused: the owner has the answer, and the last run keeps its result.
        Object.assign(this.state, before);
        this.state.last_error_code = errorCodeBefore ?? null;
        if (diagnosticBefore) this.state.last_diagnostic = diagnosticBefore;
      }
      this.save();
      throw error;
    } finally {
      this.starting = false;
      if (!this.state.active && !this.state.backup_creation) this.imports.release(owner);
    }
  }
  private matchesBackup(backup: BackupCreation, value: JellyfinBackupManifest): boolean {
    const created = Date.parse(value.created_at);
    return (
      validJellyfinBackupName(value.name) &&
      !backup.baseline.includes(value.name) &&
      Number.isFinite(created) &&
      created >= Date.parse(backup.started_at) - 60_000 &&
      created <= Date.now() + 60_000 &&
      value.database === true &&
      value.metadata === false &&
      value.trickplay === false &&
      value.subtitles === false
    );
  }
  private async createBackup(backup: BackupCreation, client: MediaAPI): Promise<void> {
    try {
      const completed = await client.createJellyfinBackup!();
      if (this.stopping || this.state.backup_creation?.id !== backup.id) return;
      if (!this.matchesBackup(backup, completed)) {
        this.uncertainBackup(backup);
        return;
      }
      const matches = await this.matchesLiveBinding(client, backup.binding).catch(() => false);
      if (this.stopping || this.state.backup_creation?.id !== backup.id) return;
      if (!matches || connectionHash(this.inputs.connection()) !== backup.connection) {
        this.uncertainBackup(backup);
        return;
      }
      backup.completed = completed;
      if (
        !this.state.owned_backups.some(
          (entry) =>
            entry.manifest.name === completed.name &&
            sameDestinationBinding(entry.binding, backup.binding),
        )
      ) {
        this.state.owned_backups.push({
          attempt_id: backup.id,
          binding: { ...backup.binding },
          manifest: { ...completed },
        });
      }
      // An answer after the wait: the lock has been given back, so the next check settles this as a
      // backup that shows up late.
      if (backup.phase !== 'uncertain') backup.phase = 'waiting';
      this.backupPollAt = 0;
      this.save();
    } catch (error) {
      if (this.stopping || this.state.backup_creation?.id !== backup.id) return;
      if (error instanceof MediaError && [401, 403, 404, 405].includes(error.statusCode ?? 0)) {
        delete this.state.backup_creation;
        this.imports.release(`jellyfin:${backup.id}`);
        this.state.last_finished_at = new Date().toISOString();
        this.state.last_outcome = 'failed';
        this.state.last_code = nightlyCode(nightlyRefusal(error, 'jellyfin'));
        this.state.last_error =
          'Jellyfin rejected native backup creation. Check API-key administrator access and native backup support. No catalog import was started; the last saved catalog is preserved.';
      } else {
        // A network failure can leave Jellyfin working. Observe completed backups
        // rather than repeating a mutation that has no idempotency token.
        if (backup.phase !== 'uncertain') backup.phase = 'waiting';
      }
      this.save();
    } finally {
      if (this.backupClient === client) this.backupClient = undefined;
      await client.close();
    }
  }
  private uncertainBackup(backup: BackupCreation): void {
    if (this.state.backup_creation?.id !== backup.id || backup.phase === 'uncertain') return;
    backup.phase = 'uncertain';
    // No later request is sent until this one is settled or released, but reading the Emby file
    // must go on (I).
    this.imports.release(`jellyfin:${backup.id}`);
    this.state.last_code = 'result_unknown';
    this.state.last_error = BACKUP_UNCERTAIN;
    this.state.last_error_code = null;
    this.state.last_outcome = 'interrupted';
    this.state.last_finished_at = new Date().toISOString();
    this.save();
  }
  /** Jellyfin has finished the backup: the night is a success, whether or not it is read (I). */
  private recordMade(backup: BackupCreation, value: JellyfinBackupManifest): void {
    if (!this.state.last_made_at || this.state.last_made_at < value.created_at)
      this.state.last_made_at = value.created_at;
    if (
      !this.state.owned_backups.some((entry) => entry.attempt_id === backup.id) &&
      !this.state.unclaimed_backups.some(
        (entry) =>
          entry.name === value.name && sameDestinationBinding(entry.binding, backup.binding),
      )
    )
      this.state.unclaimed_backups.push({ binding: { ...backup.binding }, name: value.name });
  }
  /** Whether a backup can be read now: a helper that takes a named one, and room for its copy. */
  private async canImport(): Promise<boolean> {
    try {
      if (!(await this.helper()) || !this.backupSelectionSupported) return false;
      await this.prune();
      return !this.pendingCleanup.size && this.state.generations.length < 8;
    } catch {
      return false;
    }
  }
  /**
   * Reconcile a durable mutation intent; this path never creates a backup.
   * `made`: finished, and nothing can read it now. `busy`: found late while another import runs.
   * `empty`, `ambiguous` and `moved` leave the result unknown; `blocked` could not look.
   */
  private async reconcileBackup(
    backup: BackupCreation,
  ): Promise<'queued' | 'made' | 'busy' | 'empty' | 'ambiguous' | 'moved' | 'blocked'> {
    const connection = this.inputs.connection();
    if (!connection || !sameDestinationBinding(backup.binding, connection)) {
      this.uncertainBackup(backup);
      return connection ? 'moved' : 'blocked';
    }
    // A rotated key may safely observe the original verified server. Recheck
    // the credentials used by each read before publishing any helper request.
    const readConnection = connectionHash(connection);
    const client = this.options.clientFactory(connection.url, connection.key, 'jellyfin');
    this.backupReadClients.add(client);
    try {
      if (!(await this.matchesLiveBinding(client, backup.binding))) {
        this.uncertainBackup(backup);
        return 'blocked';
      }
      if (!client.jellyfinBackups) {
        this.uncertainBackup(backup);
        return 'blocked';
      }
      const candidates = backup.completed
        ? [backup.completed]
        : (await client.jellyfinBackups('catalog-import')).filter((entry) =>
            this.matchesBackup(backup, entry),
          );
      if (!backup.completed && !(await this.matchesLiveBinding(client, backup.binding))) {
        this.uncertainBackup(backup);
        return 'blocked';
      }
      if (
        this.stopping ||
        this.state.backup_creation?.id !== backup.id ||
        connectionHash(this.inputs.connection()) !== readConnection
      )
        return 'blocked';
      if (candidates.length > 1) {
        this.uncertainBackup(backup);
        return 'ambiguous';
      }
      if (!candidates.length) {
        if (Date.now() >= Date.parse(backup.deadline_at)) this.uncertainBackup(backup);
        return 'empty';
      }
      const value = candidates[0]!;
      if (!this.matchesBackup(backup, value)) {
        this.uncertainBackup(backup);
        return 'blocked';
      }
      const canImport = await this.canImport();
      if (
        this.stopping ||
        this.state.backup_creation?.id !== backup.id ||
        connectionHash(this.inputs.connection()) !== readConnection
      )
        return 'blocked';
      this.recordMade(backup, value);
      if (backup.phase === 'uncertain' && this.state.by_hand?.attempt_id === backup.id)
        this.state.by_hand.late_made_at = value.created_at;
      const owner = `jellyfin:${backup.id}`;
      if (!canImport) {
        this.state.unread_backup = { id: backup.id, binding: backup.binding, manifest: value };
        this.endByHand(backup.id);
        delete this.state.backup_creation;
        this.imports.release(owner);
        this.state.last_error = null;
        this.state.last_code = null;
        this.state.last_outcome = 'succeeded';
        this.state.last_finished_at = new Date().toISOString();
        this.save();
        return 'made';
      }
      // A backup that shows up late has given its lock back. The Emby import may have it now; the
      // next check tries again (I).
      if (backup.phase === 'uncertain' && !this.imports.acquire(owner)) {
        this.save();
        return 'busy';
      }
      const request: DestinationCatalogRequest = {
        purpose: 'jellyfin_catalog',
        id: backup.id,
        requested_at: new Date().toISOString(),
        binding: backup.binding,
        expected_backup: selectedBackup(value),
      };
      // Persist the transition before publishing. Restarts resume checking this
      // request, not the native mutation. Offline import has its own worker watchdog.
      this.requested.add(request.id);
      this.state.active = request;
      this.state.active_publication_pending = true;
      delete this.state.backup_creation;
      delete this.state.unread_backup;
      this.state.last_error = null;
      this.state.last_code = null;
      this.state.last_outcome = 'running';
      this.state.last_finished_at = null;
      this.save();
      try {
        await this.publishPendingImport(request, readConnection);
        delete this.state.active_publication_pending;
        this.save();
      } catch {
        // Keep the durable active attempt; IPC failure never replays the POST.
        this.state.last_error =
          'The completed Jellyfin backup could not be handed to the helper. Jellyport will retry this same import request within its admission window; no additional backup will be requested. Check shared-folder permissions.';
        this.save();
      }
      return 'queued';
    } finally {
      this.backupReadClients.delete(client);
      await client.close();
    }
  }
  /**
   * Reads a finished backup that could not be read when it was made. It asks for no backup, and it
   * needs the lock like every import. The backup stays kept until its import was asked for, and the
   * lock is not taken before the linked server has answered.
   */
  private async readUnread(): Promise<void> {
    const unread = this.state.unread_backup;
    if (!unread) {
      this.unreadWait = null;
      return;
    }
    const created = Date.parse(unread.manifest.created_at);
    if (
      Date.now() - created > DESTINATION_CATALOG_MAX_AGE ||
      this.state.generations.some(
        (record) =>
          sameDestinationBinding(record.binding, unread.binding) &&
          Date.parse(record.backup_created_at!) >= created,
      )
    ) {
      // Too old to be of use, or something as new was read. Jellyfin keeps the file.
      delete this.state.unread_backup;
      this.unreadWait = null;
      this.save();
      return;
    }
    if (this.stopping || this.imports.busy || Date.now() < this.unreadRetryAt) return;
    const connection = this.inputs.connection();
    if (
      !connection ||
      !sameDestinationBinding(unread.binding, connection) ||
      !(await this.canImport())
    ) {
      this.unreadWait = null;
      return;
    }
    this.unreadRetryAt = Date.now() + BACKUP_POLL_MS;
    const client = this.options.clientFactory(connection.url, connection.key, 'jellyfin');
    this.backupReadClients.add(client);
    try {
      this.unreadWait = (await this.matchesLiveBinding(client, unread.binding))
        ? null
        : 'wrong_server';
    } catch (error) {
      this.unreadWait = nightlyCode(nightlyRefusal(error, 'jellyfin'));
    } finally {
      this.backupReadClients.delete(client);
      await client.close();
    }
    const owner = `jellyfin:${unread.id}`;
    if (
      this.unreadWait ||
      this.stopping ||
      this.clearing ||
      this.state.unread_backup !== unread ||
      connectionChanged(connection, this.inputs.connection()) ||
      !this.imports.acquire(owner)
    )
      return;
    const request: DestinationCatalogRequest = {
      purpose: 'jellyfin_catalog',
      id: unread.id,
      requested_at: new Date().toISOString(),
      binding: unread.binding,
      expected_backup: selectedBackup(unread.manifest),
    };
    this.requested.add(request.id);
    this.state.active = request;
    this.state.active_publication_pending = true;
    try {
      this.save();
    } catch (error) {
      this.dropActive(request);
      throw error;
    }
    await this.handOff(request, connectionHash(connection));
  }
  private dropActive(request: DestinationCatalogRequest): void {
    delete this.state.active;
    delete this.state.active_publication_pending;
    this.imports.release(`jellyfin:${request.id}`);
  }
  /** Asks the helper for an import that is saved already. A kept backup is let go only after that. */
  private async handOff(request: DestinationCatalogRequest, verified?: string): Promise<void> {
    const kept = () => this.state.unread_backup?.id === request.id;
    try {
      await this.publishPendingImport(request, verified);
    } catch {
      // Retain the exact durable request and mutation intent. In particular,
      // a restart or expired admission never authorizes a new native POST.
      if (this.stopping || !kept()) return;
      // The next try has a new time, so nothing of this one may be left for the helper.
      if (this.mayRemove(request.id))
        await rm(join(this.directory, `${destinationCatalogPrefix(request.id)}.request`), {
          force: true,
        }).catch(() => {});
      this.dropActive(request);
      this.save();
      return;
    }
    if (kept()) delete this.state.unread_backup;
    delete this.state.active_publication_pending;
    this.state.last_error = null;
    this.save();
  }
  private async publishPendingImport(
    request: DestinationCatalogRequest,
    verifiedConnection?: string,
  ): Promise<void> {
    if (this.stopping || !this.key || this.state.active?.id !== request.id)
      throw new ServiceError('The Jellyfin import is stopping or changed.');
    const prefix = destinationCatalogPrefix(request.id);
    // The helper atomically renames request -> working and publishes result
    // before removing working. Observing any state means it must not be replayed.
    for (const suffix of ['request', 'working', 'result']) {
      try {
        const value = await lstat(join(this.directory, `${prefix}.${suffix}`));
        if (!value.isFile() || value.isSymbolicLink())
          throw new ServiceError('The Jellyfin import handoff could not be validated.');
        return;
      } catch (error) {
        if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'ENOENT')
          throw error;
      }
    }
    if (Date.now() - Date.parse(request.requested_at) > DESTINATION_CATALOG_REQUEST_MAX_AGE)
      throw new ServiceError('The Jellyfin import admission window expired.');
    const live = this.inputs.connection();
    const connection = connectionHash(live);
    if (!live || !sameDestinationBinding(request.binding, live))
      throw new ServiceError('The Jellyfin import connection changed.');
    if (verifiedConnection !== connection) {
      const client = this.options.clientFactory(live.url, live.key, 'jellyfin');
      this.backupReadClients.add(client);
      try {
        if (!(await this.matchesLiveBinding(client, request.binding)))
          throw new ServiceError('The Jellyfin import server identity changed.');
      } finally {
        this.backupReadClients.delete(client);
        await client.close();
      }
    }
    if (
      this.stopping ||
      this.state.active?.id !== request.id ||
      connectionHash(this.inputs.connection()) !== connection
    )
      throw new ServiceError('The Jellyfin import connection changed or stopped.');
    await writeEnvelope(
      join(this.directory, `${prefix}.request`),
      request,
      this.key,
      this.reads.signal,
    );
  }
  async acknowledgeBackup(expectedAttemptId: string) {
    const backup = this.state.backup_creation;
    const confirmedConnection = connectionHash(this.inputs.connection());
    if (!backup || backup.id !== expectedAttemptId || backup.phase !== 'uncertain')
      throw new NightlyError(
        'Refresh status before confirming a stopped Jellyfin backup.',
        changed(),
      );
    if (this.starting || this.ticking || this.stopping)
      throw new NightlyError('The Jellyfin backup is being checked. Retry shortly.', busy());
    this.starting = true;
    try {
      const outcome = await this.reconcileBackup(backup);
      // Reconciliation also awaits client closure. An old confirmation cannot
      // release the lease after shutdown, credential changes or a newer attempt.
      if (
        this.stopping ||
        connectionHash(this.inputs.connection()) !== confirmedConnection ||
        (this.state.backup_creation && this.state.backup_creation.id !== backup.id)
      )
        throw new NightlyError(
          'The Jellyfin backup attempt or connection changed. Refresh status before confirming it again.',
          changed(),
        );
      if (outcome === 'blocked')
        throw new NightlyError(
          'Jellyfin backup completion is still inconclusive. Restore the original server connection and helper, then refresh status. No backup will be requested again automatically.',
          this.inputs.connection()
            ? refuse('wrong_server', { server: 'jellyfin' })
            : refuse('not_connected', { service: 'jellyfin' }),
        );
      if (outcome === 'busy')
        throw new NightlyError('The backup was found and waits for its import.', busy());
      // DECISION: the owner can also give up a backup that can never be told apart (two new ones in
      // the list), or whose server is no longer the linked one. Nightly backups have no off switch,
      // so an attempt that cannot be released would stop them for good.
      if (outcome !== 'queued' && outcome !== 'made') {
        delete this.state.backup_creation;
        this.state.last_code = null;
        this.state.last_outcome = 'interrupted';
        this.state.last_finished_at = new Date().toISOString();
        this.state.last_error =
          'You confirmed the native Jellyfin backup has finished or stopped. No backup was deleted. The next scheduled run may create a backup; manual imports remain available.';
        this.save();
      }
      return this.status();
    } finally {
      this.starting = false;
    }
  }
  private async validated(id: string): Promise<DestinationCatalogResult> {
    if (!this.key || this.stopping || this.clearing)
      throw new NightlyError(
        'The saved Jellyfin catalog is unavailable.',
        notReady(this.key ? 'file_unreadable' : 'folder_missing'),
      );
    try {
      const value = await readEnvelope<DestinationCatalogResult>(
        join(this.directory, `${destinationCatalogPrefix(id)}.result`),
        this.key,
      );
      const stored = this.state.generations.find((record) => record.id === id);
      if (
        !stored ||
        !current(value) ||
        !validDestinationResult(stored) ||
        value.id !== id ||
        value.backup_fingerprint !== stored.backup_fingerprint ||
        value.backup_created_at !== stored.backup_created_at ||
        value.finished_at !== stored.finished_at ||
        value.bytes !== stored.bytes ||
        value.items !== stored.items ||
        value.keys !== stored.keys ||
        value.projection_format !== stored.projection_format ||
        value.archive_schema !== stored.archive_schema ||
        !sameDestinationSelection(value.expected_backup, stored.expected_backup) ||
        !sameDestinationBinding(value.binding, stored.binding) ||
        this.foreign(value) !== null ||
        !(await this.completeFile(value)) ||
        this.clearing ||
        this.stopping
      )
        throw new Error('Invalid catalog.');
      return value;
    } catch {
      const stored = this.state.generations.find((record) => record.id === id);
      const reason = !stored
        ? 'no_file'
        : (this.foreign(stored) ??
          (validDestinationResult(stored) && !current(stored)
            ? 'file_too_old'
            : 'file_unreadable'));
      throw new NightlyError(
        'The pinned Jellyfin catalog is expired, changed or incompatible. Import a current backup and review a new migration.',
        notReady(reason, stored?.backup_created_at ?? null),
      );
    }
  }
  async metadata(id: string): Promise<DestinationCatalogMetadata> {
    return destinationCatalogMetadata(await this.validated(id));
  }
  async candidates(
    id: string,
    source: MediaItem[],
    mappings: PathMapping[],
    signal?: AbortSignal,
  ): Promise<MediaItem[]> {
    await this.validated(id);
    const combined = AbortSignal.any([this.reads.signal, ...(signal ? [signal] : [])]);
    check(combined);
    if (this.clearing || this.pendingCleanup.size) throw new ServiceError(CLEANUP_ERROR);
    const neutral = neutralItems(source);
    let entry = this.databases.get(id);
    if (!entry) {
      const created: DatabaseEntry = {
        promise: Promise.resolve(''),
        users: 0,
        lastUsed: Date.now(),
      };
      created.promise = (async () => {
        try {
          created.directory = await mkdtemp(join(this.directory, `read-jellyfin-${id}-`));
          const path = join(created.directory, 'catalog.db');
          await decryptDatabase(
            join(this.directory, `${destinationCatalogPrefix(id)}.db.enc`),
            path,
            this.key!,
            id,
            this.reads.signal,
          );
          return path;
        } catch {
          if (this.databases.get(id) === created) this.databases.delete(id);
          if (created.directory) await this.cleanReadDirectory(created.directory);
          throw new ServiceError(
            'Saved Jellyfin catalog authentication failed. Import its backup again.',
          );
        }
      })();
      entry = created;
      this.databases.set(id, created);
    }
    entry.users++;
    try {
      const path = await cancelable(entry.promise, combined);
      check(combined);
      return neutralItems(
        await snapshotProcess<MediaItem[]>(
          { operation: 'destination_read', path, source: neutral, mappings },
          combined,
        ),
        true,
      );
    } finally {
      entry.users--;
      entry.lastUsed = Date.now();
    }
  }
  private async generationFiles(id: string): Promise<void> {
    if (!this.key || !this.mayRemove(id)) return;
    for (const suffix of ['request', 'result', 'progress', 'db.enc'])
      await rm(join(this.directory, `${destinationCatalogPrefix(id)}.${suffix}`), { force: true });
  }
  private acceptDiagnostic(value: unknown, request: DestinationCatalogRequest): boolean {
    if (!validDestinationDiagnostic(value)) return false;
    const updated = Date.parse(value.updated_at);
    const requested = Date.parse(request.requested_at);
    if (
      Date.parse(value.started_at) < requested - 60_000 ||
      updated < requested ||
      updated > Date.now() + 60_000 ||
      (this.state.last_diagnostic && updated < Date.parse(this.state.last_diagnostic.updated_at))
    )
      return false;
    if (JSON.stringify(value) === JSON.stringify(this.state.last_diagnostic)) return false;
    this.state.last_diagnostic = { ...value };
    return true;
  }
  private async readProgress(active: DestinationCatalogRequest): Promise<void> {
    try {
      const progress = await readEnvelope<DestinationCatalogProgress>(
        join(this.directory, `${destinationCatalogPrefix(active.id)}.progress`),
        this.key!,
      );
      if (
        validDestinationProgress(progress) &&
        progress.id === active.id &&
        progress.requested_at === active.requested_at &&
        sameDestinationBinding(progress.binding, active.binding) &&
        sameDestinationSelection(progress.expected_backup, active.expected_backup) &&
        this.acceptDiagnostic(progress.diagnostic, active)
      )
        this.save();
    } catch {
      // Progress is optional. Missing, stale or invalid observations cannot fail
      // an import, extend its deadline, or become a successful result.
    }
  }
  private async tick(): Promise<void> {
    if (this.options.demo || this.ticking || this.stopping || this.clearing || this.starting)
      return;
    this.ticking = true;
    try {
      await this.openFolder();
      await this.helper();
      if (this.state.backup_cleanup.pending) {
        await this.reconcileBackupCleanup();
        return;
      }
      if (this.state.backup_creation) {
        const backup = this.state.backup_creation;
        // DECISION: Jellyfin's list can name the file moments before the request is answered, and only the
        // answer makes the backup the app's own. So the list is not asked while the answer may
        // still come.
        const answerMayCome =
          this.backupClient !== undefined &&
          backup.phase === 'creating' &&
          Date.now() < Date.parse(backup.started_at) + JELLYFIN_BACKUP_ANSWER_MS &&
          connectionHash(this.inputs.connection()) === backup.connection;
        if (Date.now() >= this.backupPollAt && !answerMayCome) {
          this.backupPollAt = Date.now() + (backup.phase === 'uncertain' ? 60_000 : BACKUP_POLL_MS);
          try {
            await this.reconcileBackup(backup);
          } catch {
            if (Date.now() >= Date.parse(backup.deadline_at)) this.uncertainBackup(backup);
          }
        }
        return;
      }
      if (
        this.state.active &&
        this.state.active_publication_pending &&
        Date.now() >= this.handoffRetryAt
      ) {
        this.handoffRetryAt = Date.now() + BACKUP_POLL_MS;
        await this.handOff(this.state.active);
      }
      const active = this.state.active;
      if (active) {
        await this.readProgress(active);
        const due = this.schedule().due;
        if (due && !this.creates) {
          this.state.last_scheduled_date = due.date;
          this.save();
        }
        let value: DestinationCatalogResult | undefined;
        try {
          if (this.key)
            value = await readEnvelope(
              join(this.directory, `${destinationCatalogPrefix(active.id)}.result`),
              this.key,
            );
        } catch {}
        if (
          value &&
          value.id === active.id &&
          value.requested_at === active.requested_at &&
          sameDestinationBinding(value.binding, active.binding)
        ) {
          let adopted = false;
          this.acceptDiagnostic(value.diagnostic, active);
          this.state.last_error_code = null;
          let failure: NightlyCode = 'file_unreadable';
          if (value.ok === false) {
            this.state.last_error_code = validDestinationErrorCode(value.error_code)
              ? value.error_code
              : value.error?.includes('was interrupted')
                ? 'interrupted'
                : 'backup_invalid';
            this.state.last_error = destinationCatalogFailureMessage(this.state.last_error_code);
          } else if (!current(value) || !(await this.completeFile(value))) {
            const created =
              typeof value.backup_created_at === 'string'
                ? Date.parse(value.backup_created_at)
                : NaN;
            this.state.last_error_code =
              validDestinationResult(value) && Date.now() - created > DESTINATION_CATALOG_MAX_AGE
                ? 'backup_expired'
                : Number.isFinite(created) && created > Date.now() + 60_000
                  ? 'backup_future'
                  : 'backup_invalid';
            this.state.last_error = destinationCatalogFailureMessage(this.state.last_error_code);
          } else if (
            !sameDestinationSelection(value.expected_backup, active.expected_backup) ||
            (active.expected_backup &&
              Date.parse(value.backup_created_at!) !==
                Date.parse(active.expected_backup.created_at))
          ) {
            this.state.last_error_code = 'backup_changed';
            this.state.last_error =
              'The imported catalog does not match the newly completed Jellyfin backup. Check the helper mount and import that backup again. The previous catalog is preserved.';
          } else {
            const previous = this.state.generations.find((record) =>
              sameDestinationBinding(record.binding, value!.binding),
            );
            if (
              previous &&
              Date.parse(value.backup_created_at!) < Date.parse(previous.backup_created_at!)
            )
              this.state.last_error =
                'The Jellyfin backup is older than the last imported catalog.';
            else if (previous && previous.projection_format! > value.projection_format!)
              this.state.last_error =
                'The snapshot helper produced an older Jellyfin catalog format. Update the helper and import again.';
            else if (
              previous &&
              previous.backup_fingerprint === value.backup_fingerprint &&
              previous.projection_format === value.projection_format
            )
              this.state.last_error = null;
            else {
              this.state.generations.unshift(value);
              this.state.last_successful_at = value.finished_at;
              this.state.last_error = null;
              adopted = true;
            }
          }
          this.state.last_finished_at = Number.isFinite(Date.parse(value.finished_at))
            ? value.finished_at
            : new Date().toISOString();
          if (this.state.last_error_code) failure = importCode(this.state.last_error_code);
          this.state.last_code = this.state.last_error ? failure : null;
          this.state.last_outcome = this.state.last_error
            ? this.state.last_error_code === 'interrupted'
              ? 'interrupted'
              : 'failed'
            : 'succeeded';
          if (this.state.last_outcome === 'succeeded' && active.expected_backup) {
            const owned = this.state.owned_backups.find(
              (entry) =>
                entry.attempt_id === active.id &&
                entry.manifest.name === active.expected_backup!.name &&
                sameDestinationBinding(entry.binding, active.binding) &&
                sameDestinationSelection(selectedBackup(entry.manifest), active.expected_backup),
            );
            if (owned) owned.fingerprint = value.backup_fingerprint;
          }
          if (this.state.last_outcome === 'succeeded') {
            const made_at = new Date(value.backup_created_at!).toISOString();
            this.state.last_read_at = this.state.last_finished_at;
            this.endByHand(active.id);
            if (!this.state.last_made_at || this.state.last_made_at < made_at)
              this.state.last_made_at = made_at;
          }
          delete this.state.active;
          delete this.state.active_publication_pending;
          this.imports.release(`jellyfin:${active.id}`);
          this.save();
          if (this.mayRemove(active.id))
            await rm(join(this.directory, `${destinationCatalogPrefix(active.id)}.progress`), {
              force: true,
            });
          if (!adopted) await this.generationFiles(active.id);
          if (this.state.last_outcome === 'succeeded') await this.queueBackupCleanup(value.binding);
        } else if (
          Date.now() - Date.parse(active.requested_at) >
          DESTINATION_CATALOG_RECOVERY_DEADLINE
        ) {
          delete this.state.active;
          delete this.state.active_publication_pending;
          this.imports.release(`jellyfin:${active.id}`);
          this.state.last_error_code = 'timeout';
          this.state.last_code = 'helper_missing';
          this.state.last_error = destinationCatalogFailureMessage('timeout');
          this.state.last_finished_at = new Date().toISOString();
          this.state.last_outcome = 'failed';
          this.save();
          await this.generationFiles(active.id);
        }
      }
      const night = dailyImportSchedule(this.clock(), this.state.last_scheduled_date).due;
      if (night && this.byHandCounts(night.at)) {
        this.state.last_scheduled_date = night.date;
        this.save();
      }
      const due = this.schedule().due;
      if (due && this.state.active && !this.creates) {
        this.state.last_scheduled_date = due.date;
        this.save();
      } else if (due && !this.imports.busy && Date.now() >= this.backupRetryAt) {
        try {
          await this.refresh(this.creates, due.date);
        } catch {
          /* refresh records a sanitized failed attempt. */
        }
      }
      if (!this.state.active && !this.state.backup_creation) await this.readUnread();
      if (this.key) await this.prune();
    } catch {
      this.state.last_code = 'unexpected';
      this.state.last_error =
        'Jellyfin catalog status could not be validated. Any previously saved catalog is preserved.';
      this.save();
    } finally {
      this.ticking = false;
    }
  }
  private recordCleanupError() {
    this.state.last_error = CLEANUP_ERROR;
    this.state.last_code = 'unexpected';
    try {
      this.save();
    } catch {
      /* Stop may run after persistence has closed. */
    }
  }
  private async cleanReadDirectory(directory: string): Promise<void> {
    this.pendingCleanup.add(directory);
    try {
      await rm(directory, { recursive: true, force: true });
      this.pendingCleanup.delete(directory);
    } catch {
      this.recordCleanupError();
      throw new ServiceError(CLEANUP_ERROR);
    }
  }
  private async removeDatabase(id: string): Promise<void> {
    const entry = this.databases.get(id);
    if (!entry || entry.users) return;
    this.databases.delete(id);
    await entry.promise.catch(() => {});
    if (entry.directory) await this.cleanReadDirectory(entry.directory);
  }
  private async prune() {
    const pins = this.pins(),
      latest = this.state.generations[0]?.id;
    for (const [id, entry] of this.databases)
      if (
        !entry.users &&
        !pins.has(id) &&
        (id !== latest || Date.now() - entry.lastUsed >= IDLE_MS)
      )
        await this.removeDatabase(id);
    const keep = new Set([
      ...this.state.generations.slice(0, 2).map((record) => record.id),
      ...pins,
      ...this.databases.keys(),
    ]);
    for (const { id } of [...this.state.generations]) {
      // Asked again for each file: work may have begun to use it while the last one was removed.
      if (keep.has(id) || this.pins().has(id) || !this.mayRemove(id)) continue;
      this.state.generations = this.state.generations.filter((record) => record.id !== id);
      await this.generationFiles(id);
    }
    this.save();
    for (const { id } of this.state.generations) keep.add(id);
    if (this.state.active) keep.add(this.state.active.id);
    for (const name of await readdir(this.directory)) {
      if (/^jellyfin-cleanup-[a-f0-9-]{36}\.result$/.test(name)) {
        const path = join(this.directory, name),
          info = await lstat(path);
        if (
          !this.inputs.observe_only &&
          info.isFile() &&
          !info.isSymbolicLink() &&
          Date.now() - info.mtimeMs >= 24 * 60 * 60_000
        )
          await rm(path);
        continue;
      }
      const match = /^jellyfin-([a-f0-9-]{36})\.(?:request|result|progress|db\.enc)$/.exec(name);
      if (!match || keep.has(match[1]!) || !this.mayRemove(match[1]!)) continue;
      const path = join(this.directory, name),
        stat = await lstat(path);
      if (Date.now() - stat.mtimeMs >= IDLE_MS) await rm(path, { force: true });
    }
  }
  async clear() {
    if (this.inputs.observe_only)
      throw new NightlyError(
        'Nothing is removed in an observe-only start.',
        refuse('observe_only'),
      );
    if (
      this.stopping ||
      this.clearing ||
      this.ticking ||
      this.options.demo ||
      this.state.active ||
      this.state.backup_creation ||
      this.cleanupStarting ||
      this.state.backup_cleanup.pending ||
      this.pins().size ||
      [...this.databases.values()].some((value) => value.users)
    )
      throw new NightlyError(
        'A job or import is using this catalog. Finish it before clearing.',
        busy(),
      );
    this.clearing = true;
    this.revision++;
    try {
      for (const id of this.databases.keys()) await this.removeDatabase(id);
      for (const directory of this.pendingCleanup) await this.cleanReadDirectory(directory);
      for (const value of this.state.generations) await this.generationFiles(value.id);
      this.state.generations = [];
      this.state.last_error = null;
      this.state.last_error_code = null;
      this.state.last_code = null;
      this.save();
    } finally {
      this.clearing = false;
    }
    return this.status();
  }
  async stop() {
    this.stopping = true;
    this.revision++;
    clearInterval(this.timer);
    this.reads.abort();
    await this.backupClient?.close();
    await Promise.all([...this.backupReadClients].map((client) => client.close()));
    while (this.ticking || [...this.databases.values()].some((value) => value.users))
      await new Promise((resolve) => setTimeout(resolve, 20));
    for (const id of this.databases.keys()) await this.removeDatabase(id);
    for (const directory of this.pendingCleanup) await this.cleanReadDirectory(directory);
  }
}

/** Both files together, for the check before a copy and for the questions (B, D). */
export async function filesReady(
  emby: SourceSnapshots,
  jellyfin: DestinationCatalogs,
): Promise<FilesReady> {
  return {
    history: await emby.ready(),
    known_history: emby.known(),
    items: await jellyfin.ready(),
  };
}
/** `BackupStatus` (E, I). `own_copy` comes from the nightly copy of Jellyport's own database. */
export async function backupStatus(
  emby: SourceSnapshots,
  jellyfin: DestinationCatalogs,
  own_copy: BackupStatus['own_copy'],
): Promise<BackupStatus> {
  const history = await emby.nightly();
  const backup = await jellyfin.nightly();
  return {
    // DECISION: a copy needs both files, so the helper counts only when it can read both.
    helper: history.helper && backup.helper,
    folder: history.folder && backup.folder,
    jellyfin: backup.jellyfin,
    emby_history: history.emby_history,
    own_copy,
  };
}
