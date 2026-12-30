import { randomUUID } from 'node:crypto';
import { lstat, mkdtemp, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  Connected,
  EmbyHistory,
  FileId,
  FileReady,
  Fingerprint,
  NightlyInputs,
  Result,
  SavedState,
} from './contracts.js';
import type {
  BackupStatus,
  MediaServer,
  Refusal,
  ServerAccountId,
  ServerId,
  TimeOfDay,
} from './http/answers.js';
import { SHARED_CODES, WORK_CODES, type FileReasonCode, type WorkCode } from './http/codes.js';
import type { ClientFactory, MediaItem } from './media.js';
import type { MigrationScope } from './migration.js';
import { MediaError, ServiceError } from './errors.js';
import { refuse } from './refuse.js';
import { snapshotProcess } from './snapshot-process.js';
import type { SnapshotHistoryDiagnostics } from './emby-snapshot-reader.js';
import {
  dailyImportSchedule,
  ImportCoordinator,
  type DailyImportConfig,
  type ImportOutcome,
} from './daily-import-schedule.js';
import {
  decryptDatabase,
  readEnvelope,
  snapshotId,
  snapshotKey,
  snapshotHistoryTime,
  snapshotIdentitiesMatch,
  snapshotOrphanIdentityVersion,
  snapshotVersionProvenance,
  validatedSnapshotRequest,
  writeEnvelope,
  SNAPSHOT_PROJECTION_SCHEMA,
  MAX_SNAPSHOT_BYTES,
  SNAPSHOT_MAX_AGE,
  type CaptureRequest,
  type CaptureResult,
  type SnapshotBinding,
} from './snapshot-files.js';

const MAX_AGE = SNAPSHOT_MAX_AGE;
const CLEANUP_ERROR =
  'Temporary snapshot cleanup failed. Clear saved data or review private storage permissions.';
/** How many fingerprints of Emby files stay known. One arrives each night. */
const KNOWN_FILES = 100;

// --- shared by the two backup classes ---------------------------------------------------------

/** Why the last run failed, as `BackupStatus` carries it (E). */
export type NightlyCode = FileReasonCode | WorkCode;

/**
 * What both classes throw. `refusal` is what may leave the module. The message is for a developer:
 * it is never answered or logged.
 */
export class NightlyError extends ServiceError {
  constructor(
    message: string,
    readonly refusal: Refusal,
  ) {
    super(message);
    this.name = 'NightlyError';
  }
}
/**
 * DECISION: the table of casts in section 5 names these classes for outside IDs only, but a file gets
 * its ID here and nowhere else, so this is the home of `FileId` too.
 */
export const fileId = (id: string) => id as FileId;
export const changed = () => refuse('changed', { seen: null, account: null, is_on: null });
export const busy = () => refuse('busy', { work_id: null });

export function nightlyRefusal(error: unknown, server: MediaServer): Refusal {
  if (error instanceof NightlyError) return error.refusal;
  if (error instanceof MediaError) {
    if (error.statusCode === 401 || error.statusCode === 403)
      return refuse('media_refused', { server });
    // Without a status there was no answer, or none that could be read.
    if (error.statusCode === undefined || error.statusCode >= 500)
      return refuse('media_offline', { server });
  }
  return refuse('unexpected');
}
export function nightlyCode(refusal: Refusal): NightlyCode {
  if (refusal.code === 'history_not_ready' || refusal.code === 'items_not_ready')
    return refusal.facts.reason;
  return [...WORK_CODES, ...SHARED_CODES].find((code) => code === refusal.code) ?? 'unexpected';
}
/** The reason when there is no usable file at all: the more exact one of the last run, if known. */
export function noFileReason(code: NightlyCode | null | undefined) {
  return code === 'file_unreadable' || code === 'file_too_old' || code === 'wrong_server'
    ? code
    : 'no_file';
}
/** There is no on and off (I): a nightly file is due whenever its server is connected. */
export function nightlySchedule(at: TimeOfDay, connected: boolean): DailyImportConfig {
  let time_zone = process.env.TZ || 'Etc/UTC';
  try {
    new Intl.DateTimeFormat('en', { timeZone: time_zone });
  } catch {
    // DECISION: a `TZ` that is not a zone name means UTC, as for Node itself. Without this no night
    // would ever be due.
    time_zone = 'Etc/UTC';
  }
  return { enabled: connected, hour: at.hour, minute: at.minute, time_zone, revision: '' };
}
/** How long a night waits before it tries again after a failure with nothing sent. */
export const NIGHTLY_RETRY_MS = 60_000;
/** The state could not be saved. The text of the cause may be private and goes no further. */
export class SaveError extends NightlyError {
  constructor() {
    super('The state of the nightly files could not be saved.', refuse('unexpected'));
  }
}
export function saveState<T>(state: SavedState<T>, value: T): void {
  try {
    state.save(value);
  } catch {
    throw new SaveError();
  }
}
/**
 * Whether the night goes on after this failure of `refresh`: a media server did not answer a look,
 * or the state could not be saved. Nothing was asked for in either case. A missing helper or another
 * server at the address will not change within the hour, and is reported once.
 */
export const mayTryAgain = (error: unknown): boolean =>
  error instanceof MediaError || error instanceof SaveError;
/** What the last run left behind, and the night it used up. A refused manual try puts it back. */
export const resultOf = (
  state: Pick<
    EmbyHistoryState,
    | 'last_attempt_at'
    | 'last_finished_at'
    | 'last_outcome'
    | 'last_error'
    | 'last_code'
    | 'last_scheduled_date'
  >,
) => ({
  last_attempt_at: state.last_attempt_at,
  last_finished_at: state.last_finished_at,
  last_outcome: state.last_outcome,
  last_error: state.last_error,
  last_code: state.last_code,
  last_scheduled_date: state.last_scheduled_date,
});
export const connectionChanged = (
  before: Connected<MediaServer>,
  now: Connected<MediaServer> | null,
) => !now || now.url !== before.url || now.key !== before.key || now.server_id !== before.server_id;

// --- the Emby history file --------------------------------------------------------------------

export interface SnapshotMetadata {
  id: string;
  source_server_url: string;
  source_server_id: string;
  source_server_version?: string;
  source_user_id: string;
  source_username: string;
  scope: MigrationScope;
  started_at: string;
  finished_at: string;
  expires_at: string;
  items: number;
  playlists: number;
  playlist_entries: number;
  bytes: number;
  avatar: boolean;
  source_type: 'plugin_backup';
  schema: string;
  orphan_identity_version?: 1;
  backup_created_at?: string;
  backup_fingerprint?: string;
  plugin_version?: string;
  diagnostics?: SnapshotHistoryDiagnostics;
}
/** What `saved_state` keeps under `emby_history` (C). */
export interface EmbyHistoryState {
  active?: CaptureRequest;
  generations: string[];
  /** Fingerprints of every Emby file seen, newest first, also of files that are gone (D). */
  known: Fingerprint[];
  last_attempt_at: string | null;
  last_finished_at: string | null;
  last_successful_at?: string;
  /** When the newest good file was made. Stays when the file itself is gone. */
  last_good_at: string | null;
  last_error: string | null;
  last_code: NightlyCode | null;
  last_outcome?: ImportOutcome;
  last_scheduled_date?: string;
}
const sourceUrl = (connection: Connected<'emby'>) =>
  new URL(connection.url).toString().replace(/\/$/, '');
const notReady = (reason: FileReasonCode, made_at: string | null) =>
  refuse('history_not_ready', { reason, made_at });
const fresh = (made_at: string) =>
  Date.now() - Date.parse(made_at) <= MAX_AGE && Date.parse(made_at) <= Date.now() + 60_000;
export class SourceSnapshots {
  private readonly directory = process.env.JELLYPORT_SNAPSHOT_DIR || '';
  private key?: Buffer;
  private state: EmbyHistoryState;
  private timer?: ReturnType<typeof setInterval>;
  private ticking = false;
  private stopping = false;
  private clearing = false;
  private starting = false;
  private retryAt = 0;
  private readonly imports: ImportCoordinator;
  private readonly reads = new AbortController();
  /** Imports this start asked for. In an observe-only start only their files are removed (J). */
  private readonly requested = new Set<string>();
  private readonly previewPins = new Map<string, number>();
  private readonly jobReaders = new Map<string, number>();
  private readonly pendingCleanup = new Set<string>();
  private readonly databases = new Map<
    string,
    {
      promise: Promise<string>;
      directory?: string;
      users: number;
      timer?: ReturnType<typeof setTimeout>;
    }
  >();
  constructor(
    private readonly inputs: NightlyInputs<'emby', EmbyHistoryState>,
    private readonly options: {
      demo?: boolean;
      clientFactory: ClientFactory;
      /** The lock that both nightly classes share. */
      imports?: ImportCoordinator;
    },
  ) {
    this.state = inputs.state.load() ?? {
      generations: [],
      known: [],
      last_attempt_at: null,
      last_finished_at: null,
      last_good_at: null,
      last_error: null,
      last_code: null,
    };
    this.imports = options.imports ?? new ImportCoordinator();
    if (this.state.active) this.imports.restore(`emby:${this.state.active.id}`);
    if (!this.state.active && this.state.last_outcome === 'running') {
      this.state.last_outcome = 'interrupted';
      this.state.last_finished_at = new Date().toISOString();
      this.state.last_code = 'unexpected';
      this.state.last_error =
        'Emby import preparation was interrupted before a helper request was saved. Check status before starting a new import. Any previously saved copy is preserved.';
      this.save();
    }
  }
  private save() {
    saveState(this.inputs.state, this.state);
  }
  private schedule() {
    return dailyImportSchedule(
      nightlySchedule(this.inputs.schedule().at, this.inputs.connection() !== null),
      this.state.last_scheduled_date,
    );
  }
  private nextRun(): string | null {
    const { due, next_run_at } = this.schedule();
    return due && this.retryAt > Date.now() ? new Date(this.retryAt).toISOString() : next_run_at;
  }
  private mayRemove(id: string): boolean {
    return !this.inputs.observe_only || this.requested.has(id);
  }
  private async removeCapture(id: string): Promise<void> {
    if (!this.mayRemove(id)) return;
    for (const extension of ['db.enc', 'result'])
      await rm(join(this.directory, `${id}.${extension}`), { force: true });
  }
  async start(): Promise<void> {
    if (!this.directory || this.options.demo || this.timer) return;
    this.timer = setInterval(() => void this.tick().catch(() => {}), 2000);
    this.timer.unref();
    await this.tick();
  }
  /** A shared folder that is not there yet, or not writable, is tried again on every tick. */
  private async openFolder(): Promise<void> {
    if (this.key || !this.directory || this.options.demo) return;
    let key: Buffer;
    try {
      key = await snapshotKey(this.directory, true);
      if (!this.inputs.observe_only)
        for (const name of await readdir(this.directory))
          if (/^read-[a-f0-9-]{36}-[A-Za-z0-9]+$/.test(name))
            await rm(join(this.directory, name), { recursive: true, force: true });
    } catch {
      return;
    }
    this.key = key;
  }
  /** Only a helper that reads the Emby plugin's backup counts (B). */
  private async helperStatus(): Promise<{
    plugin_backup_schema?: typeof SNAPSHOT_PROJECTION_SCHEMA;
  } | null> {
    if (!this.key || this.options.demo) return null;
    try {
      const status = await readEnvelope<{
        version: number;
        updated_at: string;
        capture_method?: unknown;
        plugin_backup_schema?: unknown;
      }>(join(this.directory, 'helper.status'), this.key);
      if (!(status.version === 1 && Math.abs(Date.now() - Date.parse(status.updated_at)) < 20_000))
        return null;
      if (status.capture_method !== 'plugin_backup') return null;
      const plugin_backup_schema = status.plugin_backup_schema;
      if (plugin_backup_schema !== undefined && plugin_backup_schema !== SNAPSHOT_PROJECTION_SCHEMA)
        return null;
      return { plugin_backup_schema };
    } catch {
      return null;
    }
  }
  private async result(id: string): Promise<CaptureResult> {
    if (!snapshotId.test(id) || !this.key)
      throw new NightlyError(
        'The selected database capture is unavailable.',
        notReady('file_unreadable', this.state.last_good_at),
      );
    try {
      const value = await readEnvelope<CaptureResult>(
        join(this.directory, `${id}.result`),
        this.key,
      );
      validatedSnapshotRequest(value, id);
      snapshotOrphanIdentityVersion(value.orphan_identity_version);
      if (
        !value.ok ||
        value.capture_method !== 'plugin_backup' ||
        value.schema !== SNAPSHOT_PROJECTION_SCHEMA ||
        !snapshotIdentitiesMatch(value.identities, value.user_ids, value.capture_method) ||
        typeof value.bytes !== 'number' ||
        !Number.isSafeInteger(value.bytes) ||
        value.bytes < 1 ||
        value.bytes > MAX_SNAPSHOT_BYTES ||
        !Number.isFinite(Date.parse(value.started_at)) ||
        !Number.isFinite(Date.parse(value.finished_at)) ||
        Date.parse(value.finished_at) < Date.parse(value.started_at)
      )
        throw new Error('Invalid capture.');
      snapshotHistoryTime(value);
      const database = await lstat(join(this.directory, `${id}.db.enc`));
      if (!database.isFile() || database.isSymbolicLink() || database.size !== value.bytes + 28)
        throw new Error('Missing or changed capture.');
      return value;
    } catch {
      throw new NightlyError(
        'The selected database capture is missing, corrupt or unsupported. Capture it again.',
        notReady('file_unreadable', this.state.last_good_at),
      );
    }
  }
  private metadata(
    value: CaptureResult,
    userId = '',
    username = 'All Emby users',
  ): SnapshotMetadata {
    const sourceVersion = snapshotVersionProvenance(
      value.backup_server_version === undefined && value.plugin_backup_schema === undefined
        ? value.binding.version
        : value.backup_server_version,
    );
    const pluginVersion = snapshotVersionProvenance(value.plugin_version);
    return {
      id: value.id,
      source_server_url: value.binding.url,
      source_server_id: value.binding.server_id,
      ...(sourceVersion === undefined ? {} : { source_server_version: sourceVersion }),
      source_user_id: userId,
      source_username: username,
      // Capture requests never trim UserDatas by migration scope. Existing
      // allowlisted projections retain favorites, including favorite-only rows;
      // readers choose played-only or played-and-favorites after selection.
      scope: 'complete',
      started_at: value.started_at,
      finished_at: value.finished_at,
      expires_at: new Date(Date.parse(snapshotHistoryTime(value)) + MAX_AGE).toISOString(),
      items: value.item_count ?? 0,
      playlists: 0,
      playlist_entries: 0,
      bytes: value.bytes!,
      avatar: false,
      source_type: 'plugin_backup',
      schema: value.schema!,
      ...(value.orphan_identity_version === undefined
        ? {}
        : { orphan_identity_version: value.orphan_identity_version }),
      backup_created_at: value.backup_created_at,
      backup_fingerprint: value.backup_fingerprint,
      ...(pluginVersion === undefined ? {} : { plugin_version: pluginVersion }),
    };
  }
  /** Whether the file is from the linked server, and if not, which reason says so. */
  private foreign(value: CaptureResult): 'no_file' | 'wrong_server' | null {
    const connection = this.inputs.connection();
    // DECISION: while Emby is not connected there is no linked server, so no file counts.
    if (!connection) return 'no_file';
    if (value.binding.server_id !== connection.server_id) return 'wrong_server';
    // The same server at a new address: the next import is the first one from there.
    return value.binding.url === sourceUrl(connection) ? null : 'no_file';
  }
  /** Details, with texts for a developer. What may be answered is `nightly()` and `ready()`. */
  async status() {
    const records: SnapshotMetadata[] = [];
    if (this.key)
      for (const id of this.state.generations)
        try {
          records.push(this.metadata(await this.result(id)));
        } catch {
          /* Retained error is reported separately. */
        }
    const running = this.starting || !!this.state.active;
    return {
      next_run_at: this.key ? this.nextRun() : null,
      available: (await this.helperStatus()) !== null,
      configured: !!this.key,
      usable: (await this.ready()).ready,
      running,
      last_attempt_at: this.state.last_attempt_at,
      last_finished_at: this.state.last_finished_at,
      last_successful_at: this.state.last_successful_at ?? null,
      last_error: this.state.last_error,
      last_code: this.state.last_code,
      last_outcome: running ? ('running' as const) : (this.state.last_outcome ?? null),
      snapshots: records.length,
      encrypted_bytes: records.reduce((total, record) => total + record.bytes, 0),
      records,
    };
  }
  /** This file's part of `BackupStatus` (E, I), with the two facts about the helper. */
  async nightly(): Promise<
    Pick<BackupStatus, 'emby_history'> & { readonly helper: boolean; readonly folder: boolean }
  > {
    const status = await this.status();
    return {
      helper: status.available,
      folder: status.configured,
      emby_history: {
        at: this.inputs.schedule().at,
        next_run_at: status.next_run_at,
        running: status.running,
        last_good_at: this.state.last_good_at,
        code: status.last_code,
      },
    };
  }
  /** Whether the newest file can be used for a copy now (B, D). It needs no helper: only a new one does. */
  async ready(): Promise<FileReady> {
    const last_good_at = this.state.last_good_at;
    const no = (reason: Exclude<FileReasonCode, 'account_not_in_file'>): FileReady => ({
      ready: false,
      reason,
      last_good_at,
    });
    if (!this.key) return no('folder_missing');
    const id = this.state.generations[0];
    if (!id)
      return no(
        (await this.helperStatus()) ? noFileReason(this.state.last_code) : 'helper_missing',
      );
    let value: CaptureResult;
    try {
      value = await this.result(id);
    } catch {
      return no('file_unreadable');
    }
    const foreign = this.foreign(value);
    if (foreign) return no(foreign);
    const made_at = snapshotHistoryTime(value);
    if (!fresh(made_at)) return no('file_too_old');
    return {
      ready: true,
      id: fileId(id),
      fingerprint: value.backup_fingerprint!,
      made_at: new Date(made_at).toISOString(),
      import_began_at: value.requested_at,
    };
  }
  /** Every Emby file the app has seen, for "the next Emby file" (D). */
  known(): readonly Fingerprint[] {
    return [...this.state.known];
  }
  /** `POST /api/backups/run` for this file (E). It writes on no server, so observe-only allows it. */
  async run(): Promise<Result<void>> {
    try {
      await this.refresh(true);
      return { ok: true, value: undefined };
    } catch (error) {
      return { ok: false, refusal: nightlyRefusal(error, 'emby') };
    }
  }
  /** One account's history from one file (D). Titles stay in memory. */
  async history(
    file: FileId,
    account: ServerAccountId<'emby'>,
    signal?: AbortSignal,
  ): Promise<Result<EmbyHistory, 'history_not_ready'>> {
    try {
      const selected = await this.select(account, file);
      const entries = await this.items(selected, account, 'played_favorites', signal);
      return {
        ok: true,
        value: {
          file,
          made_at: new Date(snapshotHistoryTime(selected.result)).toISOString(),
          from: {
            server_id: selected.result.binding.server_id as ServerId<'emby'>,
            // What the file says, not what was asked for: the copy compares the two (D).
            account_id: selected.account as ServerAccountId<'emby'>,
          },
          entries,
        },
      };
    } catch (error) {
      if (signal?.aborted || this.stopping) throw error;
      const refusal = nightlyRefusal(error, 'emby');
      return {
        ok: false,
        refusal:
          refusal.code === 'history_not_ready'
            ? refusal
            : notReady('file_unreadable', this.state.last_good_at),
      };
    }
  }
  async refresh(by_hand = false) {
    if (this.clearing || this.stopping)
      throw new NightlyError('Snapshot changes are in progress. Retry shortly.', busy());
    if (this.options.demo)
      throw new NightlyError('Snapshot changes are unavailable in demo mode.', refuse('demo'));
    const connection = this.inputs.connection();
    if (!connection)
      throw new NightlyError(
        'Emby is not connected.',
        refuse('not_connected', { service: 'emby' }),
      );
    const id = randomUUID();
    const owner = `emby:${id}`;
    if (this.state.active || !this.imports.acquire(owner))
      throw new NightlyError(
        'A backup import or capture is already running. Wait for it to finish.',
        busy(),
      );
    this.starting = true;
    const before = resultOf(this.state);
    this.state.last_attempt_at = new Date().toISOString();
    this.state.last_finished_at = null;
    this.state.last_outcome = 'running';
    this.state.last_error = null;
    this.state.last_code = null;
    const claimed = this.state.last_scheduled_date;
    try {
      const due = this.schedule().due;
      if (due) this.state.last_scheduled_date = due.date;
      this.save();
      const helper = await this.helperStatus();
      if (!this.key || !helper)
        throw new NightlyError(
          'The snapshot helper is unavailable. Check its same-host read-only mount and shared directory.',
          notReady(this.key ? 'helper_missing' : 'folder_missing', this.state.last_good_at),
        );
      if (this.state.active || this.clearing || this.stopping)
        throw new NightlyError('A database capture or change is already running.', busy());
      await this.prune();
      if (this.state.generations.length >= 8)
        throw new NightlyError(
          'Older captures are still used by queued or running jobs. Finish those jobs before capturing again.',
          busy(),
        );
      const client = this.options.clientFactory(connection.url, connection.key, 'emby');
      let binding: SnapshotBinding;
      let userIds: string[];
      try {
        const info = await client.systemInfo();
        if (typeof info.Id !== 'string' || !info.Id)
          throw new NightlyError(
            'Emby did not return a verifiable server identity. Check the Emby connection.',
            refuse('unexpected'),
          );
        if (info.Id !== connection.server_id)
          throw new NightlyError(
            'Another Emby server answers at the saved address.',
            refuse('wrong_server', { server: 'emby' }),
          );
        const version = snapshotVersionProvenance(info.Version);
        binding = {
          url: sourceUrl(connection),
          server_id: info.Id,
          ...(version === undefined ? {} : { version }),
        };
        userIds = (await client.users()).map((user) => user.Id.toLowerCase().replaceAll('-', ''));
        if (
          !userIds.length ||
          userIds.length > 1000 ||
          userIds.some((id) => !/^[a-f0-9]{32}$/.test(id))
        )
          throw new NightlyError(
            'Emby returned unsupported user identities. Database capture was not started.',
            refuse('unexpected'),
          );
      } finally {
        await client.close();
      }
      // Recheck after the network read: two concurrent administrator requests cannot enqueue two copies.
      if (this.state.active || this.clearing || this.stopping)
        throw new NightlyError('A database capture or change is already running.', busy());
      if (connectionChanged(connection, this.inputs.connection()))
        throw new NightlyError(
          'The Emby connection changed. Review it before capturing.',
          changed(),
        );
      const request: CaptureRequest = {
        id,
        requested_at: new Date().toISOString(),
        binding,
        user_ids: userIds,
        capture_method: 'plugin_backup',
        ...(helper.plugin_backup_schema
          ? { plugin_backup_schema: helper.plugin_backup_schema }
          : {}),
      };
      this.requested.add(id);
      this.state.active = request;
      this.state.last_attempt_at = request.requested_at;
      this.state.last_error = null;
      this.save();
      try {
        await writeEnvelope(join(this.directory, `${request.id}.request`), request, this.key);
      } catch {
        delete this.state.active;
        throw new NightlyError(
          'Unable to request a database capture.',
          notReady('folder_missing', this.state.last_good_at),
        );
      }
      return this.status();
    } catch (error) {
      delete this.state.active;
      if (mayTryAgain(error)) {
        // Nothing was asked for, so the night is not used up.
        this.state.last_scheduled_date = claimed;
        this.retryAt = Date.now() + NIGHTLY_RETRY_MS;
      }
      this.state.last_finished_at = new Date().toISOString();
      this.state.last_outcome = 'failed';
      this.state.last_code = nightlyCode(nightlyRefusal(error, 'emby'));
      this.state.last_error =
        'Emby backup import or capture could not start. Check the helper and configured Emby connection. Any previously saved copy is preserved.';
      // Asked for by hand and refused: the owner has the answer, and the last run keeps its result.
      if (by_hand) Object.assign(this.state, before);
      this.save();
      throw error;
    } finally {
      this.starting = false;
      if (!this.state.active) this.imports.release(owner);
    }
  }
  private async tick(): Promise<void> {
    if (this.ticking || this.stopping || this.clearing || this.starting) return;
    this.ticking = true;
    try {
      await this.openFolder();
      if (!this.key) return;
      const active = this.state.active;
      if (active) {
        const due = this.schedule().due;
        if (due) {
          this.state.last_scheduled_date = due.date;
          this.save();
        }
        let result: CaptureResult | undefined;
        try {
          result = await readEnvelope<CaptureResult>(
            join(this.directory, `${active.id}.result`),
            this.key,
          );
        } catch {}
        if (
          result &&
          result.id === active.id &&
          result.requested_at === active.requested_at &&
          result.binding?.url === active.binding.url &&
          result.binding.server_id === active.binding.server_id
        ) {
          if (
            result.capture_method !== active.capture_method ||
            result.plugin_backup_schema !== active.plugin_backup_schema
          )
            throw new Error('The capture method changed during the request.');
          if (result.ok) {
            await this.result(active.id);
            if (!snapshotIdentitiesMatch(result.identities, active.user_ids, 'plugin_backup'))
              throw new Error('The mounted database does not contain the configured server users.');
            if (await this.adoptPluginBackup(result)) {
              this.state.generations.unshift(active.id);
              this.state.last_successful_at = result.finished_at;
              this.state.last_good_at = new Date(snapshotHistoryTime(result)).toISOString();
            }
            this.state.last_error = null;
            this.state.last_code = null;
          } else {
            this.state.last_code = 'file_unreadable';
            // Not the text of the helper: no raw error is recorded, only our own words and a code.
            this.state.last_error =
              'Database capture failed; any previously saved copy is preserved.';
          }
          this.state.last_finished_at = Number.isFinite(Date.parse(result.finished_at))
            ? result.finished_at
            : new Date().toISOString();
          this.state.last_outcome = result.ok
            ? 'succeeded'
            : result.error?.includes('was interrupted')
              ? 'interrupted'
              : 'failed';
          delete this.state.active;
          this.imports.release(`emby:${active.id}`);
          this.save();
          // The import is settled. A file that cannot be tidied away now is tried again by the next
          // import.
          await this.prune().catch(() => {});
        } else if (Date.now() - Date.parse(active.requested_at) > 10 * 60_000) {
          this.state.last_code = 'helper_missing';
          this.state.last_error =
            'Database capture timed out. Check the helper; any previously saved copy is preserved.';
          this.state.last_finished_at = new Date().toISOString();
          this.state.last_outcome = 'failed';
          delete this.state.active;
          this.imports.release(`emby:${active.id}`);
          this.save();
          if (this.mayRemove(active.id))
            await rm(join(this.directory, `${active.id}.request`), { force: true });
        }
      }
      const due = this.schedule().due;
      if (due && this.state.active) {
        // A manual import spanning the scheduled time satisfies today's run.
        this.state.last_scheduled_date = due.date;
        this.save();
      } else if (due && !this.imports.busy && Date.now() >= this.retryAt) {
        try {
          await this.refresh();
        } catch {
          /* refresh records a sanitized failed attempt. */
        }
      }
    } catch (error) {
      const failed = this.state.active;
      this.state.last_code =
        error instanceof NightlyError
          ? nightlyCode(error.refusal)
          : failed
            ? 'file_unreadable'
            : 'unexpected';
      this.state.last_error =
        'Database capture could not be validated. Any previously saved copy is preserved.';
      this.state.last_finished_at = new Date().toISOString();
      this.state.last_outcome = 'failed';
      delete this.state.active;
      if (failed) this.imports.release(`emby:${failed.id}`);
      this.save();
      if (failed) await this.removeCapture(failed.id).catch(() => {});
    } finally {
      this.ticking = false;
    }
  }
  /** Reimporting history never renews its age. A new identity capability may replace a legacy projection. */
  private async adoptPluginBackup(value: CaptureResult): Promise<boolean> {
    const time = Date.parse(snapshotHistoryTime(value));
    this.state.known = [
      value.backup_fingerprint!,
      ...this.state.known.filter((known) => known !== value.backup_fingerprint),
    ].slice(0, KNOWN_FILES);
    if (!fresh(value.backup_created_at!))
      throw new NightlyError(
        'The plugin backup is stale or has a future timestamp.',
        notReady(time > Date.now() ? 'file_unreadable' : 'file_too_old', this.state.last_good_at),
      );
    let duplicate = false;
    for (const id of this.state.generations) {
      let previous: CaptureResult;
      try {
        previous = await this.result(id);
      } catch {
        continue;
      }
      if (
        previous.binding.url !== value.binding.url ||
        previous.binding.server_id !== value.binding.server_id
      )
        continue;
      if (time < Date.parse(snapshotHistoryTime(previous)))
        throw new Error('The plugin backup is older than retained source history.');
      if (previous.backup_fingerprint === value.backup_fingerprint) {
        if (previous.backup_created_at !== value.backup_created_at)
          throw new Error('The plugin backup identity changed.');
        if ((previous.orphan_identity_version ?? 0) >= (value.orphan_identity_version ?? 0))
          duplicate = true;
      }
    }
    if (duplicate) await this.removeCapture(value.id);
    return !duplicate;
  }
  async select(
    userId: string,
    id?: string,
  ): Promise<{
    id: string;
    /** The account as the file has it. */
    account: string;
    metadata: SnapshotMetadata;
    result: CaptureResult;
  }> {
    if (this.clearing || this.stopping)
      throw new NightlyError(
        'Database snapshots are being cleared or stopped. Review a new preview.',
        busy(),
      );
    const selected = id ?? this.state.generations[0];
    if (!selected || !this.state.generations.includes(selected))
      throw new NightlyError(
        'No completed database capture is available. Capture Emby first.',
        notReady('no_file', this.state.last_good_at),
      );
    const result = await this.result(selected);
    const made_at = new Date(snapshotHistoryTime(result)).toISOString();
    const foreign = this.foreign(result);
    if (foreign)
      throw new NightlyError(
        'The saved database belongs to a different Emby connection. Capture the configured server again.',
        notReady(foreign, made_at),
      );
    if (!fresh(made_at))
      throw new NightlyError(
        'The saved database is more than 48 hours old. Capture Emby again before migrating.',
        notReady('file_too_old', made_at),
      );
    const wanted = userId.toLowerCase().replaceAll('-', '');
    const account = Object.keys(result.identities!).find((known) => known === wanted);
    if (!account)
      throw new NightlyError(
        'This Emby user is absent from the database capture. Capture it again.',
        notReady('account_not_in_file', made_at),
      );
    this.previewPins.set(selected, Date.now() + 30 * 60_000);
    return { id: selected, account, metadata: this.metadata(result, userId), result };
  }
  private unreadable(message: string): NightlyError {
    return new NightlyError(message, notReady('file_unreadable', this.state.last_good_at));
  }
  async items(
    selected: Awaited<ReturnType<SourceSnapshots['select']>>,
    userId: string,
    scope: MigrationScope,
    signal?: AbortSignal,
  ): Promise<MediaItem[]> {
    if (
      !this.key ||
      this.stopping ||
      this.clearing ||
      !this.state.generations.includes(selected.id)
    )
      throw this.unreadable('Database snapshots are unavailable. Review a new preview.');
    let entry = this.databases.get(selected.id);
    if (!entry) {
      // Do not accumulate more plaintext after a failed removal. Existing
      // readers can drain; clear/stop retry the tracked private directories.
      if (this.pendingCleanup.size) throw this.unreadable(CLEANUP_ERROR);
      const created = { promise: Promise.resolve(''), users: 0 } as {
        promise: Promise<string>;
        directory?: string;
        users: number;
        timer?: ReturnType<typeof setTimeout>;
      };
      created.promise = (async () => {
        created.directory = await mkdtemp(join(this.directory, `read-${selected.id}-`));
        const path = join(created.directory, 'library.db');
        try {
          await decryptDatabase(
            join(this.directory, `${selected.id}.db.enc`),
            path,
            this.key!,
            selected.id,
            this.reads.signal,
          );
          return path;
        } catch {
          await rm(created.directory, { recursive: true, force: true });
          throw this.unreadable('Database authentication failed. Capture Emby again.');
        }
      })();
      entry = created;
      this.databases.set(selected.id, entry);
    }
    clearTimeout(entry.timer);
    entry.users++;
    try {
      const path = await entry.promise;
      delete selected.metadata.diagnostics;
      const value = await snapshotProcess<
        | MediaItem[]
        | {
            items: MediaItem[];
            diagnostics: SnapshotHistoryDiagnostics;
          }
      >(
        {
          operation: 'read',
          path,
          user_id: userId.toLowerCase().replaceAll('-', ''),
          identities: selected.result.identities,
          scope,
        },
        AbortSignal.any([this.reads.signal, ...(signal ? [signal] : [])]),
        2 * 60_000,
      );
      const items = Array.isArray(value) ? value : value?.items;
      if (
        !Array.isArray(items) ||
        items.length > 100_000 ||
        Buffer.byteLength(JSON.stringify(items)) > 32 * 1024 * 1024
      )
        throw this.unreadable('The saved database returned unsupported or oversized history.');
      if (Array.isArray(value)) delete selected.metadata.diagnostics;
      else {
        const diagnostics = value?.diagnostics;
        if (
          !diagnostics ||
          [
            diagnostics.unsupported_state_items,
            diagnostics.invalid_resume_positions,
            diagnostics.invalid_display_names,
            diagnostics.orphan_state_items === undefined ? 0 : diagnostics.orphan_state_items,
            diagnostics.recovered_orphan_state_items === undefined
              ? 0
              : diagnostics.recovered_orphan_state_items,
          ].some((count) => !Number.isSafeInteger(count) || count < 0 || count > 100_000)
        )
          throw this.unreadable('The saved database returned invalid history diagnostics.');
        selected.metadata.diagnostics = {
          unsupported_state_items: diagnostics.unsupported_state_items,
          invalid_resume_positions: diagnostics.invalid_resume_positions,
          invalid_display_names: diagnostics.invalid_display_names,
          orphan_state_items: diagnostics.orphan_state_items ?? 0,
          recovered_orphan_state_items: diagnostics.recovered_orphan_state_items ?? 0,
        };
      }
      return items;
    } finally {
      entry.users--;
      if (!entry.users && !this.jobReaders.has(selected.id))
        entry.timer = setTimeout(() => {
          void this.removeDatabase(selected.id).catch(() => {
            this.recordCleanupError();
          });
        }, 60_000);
      entry.timer?.unref();
    }
  }
  /** Keep one decrypted projection through a bulk job, including long destination writes.
   * This grants no read access: select/items still validate server, age and generation.
   * Release promptly on completion, failure or cancellation rather than extending idle TTLs.
   */
  retainForJob(ids: string[]): () => Promise<void> {
    const generations = new Set(ids);
    if (
      this.stopping ||
      this.clearing ||
      generations.size > 8 ||
      [...generations].some((id) => !snapshotId.test(id))
    )
      throw this.unreadable('Saved database job references are unavailable or invalid.');
    for (const id of generations) {
      this.jobReaders.set(id, (this.jobReaders.get(id) ?? 0) + 1);
      clearTimeout(this.databases.get(id)?.timer);
    }
    let released = false;
    return async () => {
      if (released) return;
      released = true;
      const idle: string[] = [];
      for (const id of generations) {
        const remaining = (this.jobReaders.get(id) ?? 1) - 1;
        if (remaining > 0) this.jobReaders.set(id, remaining);
        else {
          this.jobReaders.delete(id);
          idle.push(id);
        }
      }
      const results = await Promise.allSettled(idle.map((id) => this.removeDatabase(id)));
      if (results.some((result) => result.status === 'rejected'))
        throw this.unreadable('Temporary snapshot cleanup failed.');
    };
  }
  private async removeDatabase(id: string) {
    const entry = this.databases.get(id);
    if (!entry || entry.users || (!this.stopping && this.jobReaders.has(id))) return;
    clearTimeout(entry.timer);
    this.databases.delete(id);
    await entry.promise.catch(() => {});
    if (entry.directory) {
      this.pendingCleanup.add(entry.directory);
      await this.cleanReadDirectory(entry.directory);
    }
  }
  private async cleanReadDirectory(directory: string): Promise<void> {
    try {
      await rm(directory, { recursive: true, force: true });
      this.pendingCleanup.delete(directory);
    } catch {
      // Keep failed removals separate from active cache entries so a replacement
      // read can never be deleted by an older cleanup, and clear/stop can retry.
      this.recordCleanupError();
      throw this.unreadable(CLEANUP_ERROR);
    }
  }
  private recordCleanupError(): void {
    this.state.last_code = 'unexpected';
    this.state.last_error = CLEANUP_ERROR;
    try {
      this.save();
    } catch {
      // Shutdown may already have closed the store; never reject an idle timer.
    }
  }
  private pins(): ReadonlySet<string> {
    return this.inputs.in_use();
  }
  private async prune() {
    for (const [id, expires] of this.previewPins)
      if (expires < Date.now()) this.previewPins.delete(id);
    const keep = new Set([
      ...this.state.generations.slice(0, 2),
      ...this.pins(),
      ...this.previewPins.keys(),
      ...this.databases.keys(),
    ]);
    for (const id of [...this.state.generations]) {
      // Asked again for each file: work may have begun to use it while the last one was removed.
      if (keep.has(id) || this.pins().has(id) || !this.mayRemove(id)) continue;
      this.state.generations = this.state.generations.filter((known) => known !== id);
      await this.removeCapture(id);
    }
    this.save();
    // Failed/interrupted helper output is not an unbounded archive. Never touch current work.
    for (const name of await readdir(this.directory)) {
      const match = /^([a-f0-9-]{36})\.(db\.enc(?:\.pending)?|result|request|working)$/.exec(name);
      if (
        !match ||
        !snapshotId.test(match[1]!) ||
        !this.mayRemove(match[1]!) ||
        keep.has(match[1]!) ||
        this.state.generations.includes(match[1]!) ||
        this.state.active?.id === match[1]
      )
        continue;
      const path = join(this.directory, name);
      try {
        const info = await lstat(path);
        if (info.isFile() && !info.isSymbolicLink() && Date.now() - info.mtimeMs > 20 * 60_000)
          await rm(path, { force: true });
      } catch {
        /* A helper may atomically finish a file while it is inspected. */
      }
    }
  }
  async clear() {
    if (this.options.demo)
      throw new NightlyError('Snapshot changes are unavailable in demo mode.', refuse('demo'));
    if (this.inputs.observe_only)
      throw new NightlyError(
        'Nothing is removed in an observe-only start.',
        refuse('observe_only'),
      );
    if (
      this.clearing ||
      this.starting ||
      this.state.active ||
      this.jobReaders.size ||
      this.pins().size ||
      [...this.databases.values()].some((value) => value.users)
    )
      throw new NightlyError(
        'A capture or migration is using saved data. Finish it before clearing snapshots.',
        busy(),
      );
    this.clearing = true;
    try {
      for (const id of this.databases.keys()) await this.removeDatabase(id);
      for (const directory of this.pendingCleanup) await this.cleanReadDirectory(directory);
      for (const id of this.state.generations) await this.removeCapture(id);
      this.state.generations = [];
      this.previewPins.clear();
      if (this.state.last_error === CLEANUP_ERROR) {
        this.state.last_error = null;
        this.state.last_code = null;
      }
      this.save();
      return await this.status();
    } finally {
      this.clearing = false;
    }
  }
  async stop() {
    this.stopping = true;
    this.jobReaders.clear();
    clearInterval(this.timer);
    this.reads.abort();
    while (this.ticking) await new Promise((resolve) => setTimeout(resolve, 20));
    while ([...this.databases.values()].some((value) => value.users))
      await new Promise((resolve) => setTimeout(resolve, 20));
    for (const [id, value] of this.databases) {
      await value.promise.catch(() => {});
      if (!value.users) await this.removeDatabase(id);
    }
    for (const directory of this.pendingCleanup) await this.cleanReadDirectory(directory);
  }
}
