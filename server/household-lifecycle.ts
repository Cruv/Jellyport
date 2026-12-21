import { ServiceError } from './errors.js';
import { createHash } from 'node:crypto';
import type { Job, JobRequest, MigrationSourceBinding } from './service.js';
import type { Store } from './store.js';
import { legacyMigrationResults } from './job-summary-upgrade.js';
import { jobOutcome, matchingCoverage, resultOutcome } from './job-outcome.js';
import { nameKey } from './identity.js';

export type HouseholdStage =
  'discovered' | 'invited' | 'claimed' | 'provisioned' | 'migrating' | 'migrated' | 'cut_over';

interface Operation {
  source: MigrationSourceBinding;
  destination_server_id?: string;
  destination_id?: string;
  scope: 'watched_only' | 'played_favorites';
  use_snapshots: boolean;
  history_only: boolean;
}
export interface AccountLifecycle {
  catch_up?: boolean;
  catch_up_owner?: string;
  catch_up_blocked?: boolean;
  verified_job_id?: string;
  cutover_error?: string;
  last_attempt_at?: string;
  cutover?: import('./cutover.js').CutoverJournal;
  pendingCutover?: { proof: string; job_id: string; requested_at: string; use_snapshots: boolean };
  source: MigrationSourceBinding;
  state: HouseholdStage;
  last_synced_at: string | null;
  coverage: number | null;
  last_outcome?: string;
  last_job_id?: string;
  updated_at?: string;
  target_id?: string;
  target_username?: string;
  target_server_id?: string;
  scope?: Operation['scope'];
  history_only?: boolean;
  use_snapshots?: boolean;
}
// Every source index includes the verified Emby ID. User IDs are not portable between installations.
const key = (...values: string[]) =>
  createHash('sha256').update(JSON.stringify(values)).digest('hex');
const index = (source: MigrationSourceBinding) => key(source.server_id, source.user_id);
export const lifecycleSchema = `
  CREATE TABLE IF NOT EXISTS household_accounts (
    account TEXT PRIMARY KEY, server TEXT NOT NULL, encrypted BLOB NOT NULL
  );
  CREATE INDEX IF NOT EXISTS household_server ON household_accounts(server);
  CREATE TABLE IF NOT EXISTS household_migrations (
    job_id TEXT NOT NULL, account TEXT NOT NULL, encrypted BLOB NOT NULL, PRIMARY KEY(job_id,account)
  );
  CREATE INDEX IF NOT EXISTS household_migrations_account ON household_migrations(account);
  CREATE TABLE IF NOT EXISTS household_cutovers (account TEXT PRIMARY KEY, job_id TEXT UNIQUE NOT NULL);
  CREATE TABLE IF NOT EXISTS household_upgrades (name TEXT PRIMARY KEY);
`;

function indexedLifecycle(store: Store, source: MigrationSourceBinding) {
  const row = store.db
    .prepare('SELECT encrypted FROM household_accounts WHERE account=?')
    .get(index(source));
  if (row) {
    const record = store.decrypt<AccountLifecycle>(row.encrypted as Uint8Array);
    if (record.source.server_id === source.server_id && record.source.user_id === source.user_id)
      return record;
  }
}
export function readLifecycle(store: Store, source: MigrationSourceBinding): AccountLifecycle {
  const record = indexedLifecycle(store, source);
  if (record?.source.username === source.username) return record;
  return { source, state: 'discovered', last_synced_at: null, coverage: null };
}

export function saveLifecycle(store: Store, record: AccountLifecycle) {
  const account = index(record.source);
  const encrypted = store.encrypt(record);
  store.db.exec('SAVEPOINT lifecycle_record');
  try {
    store.db
      .prepare('INSERT OR REPLACE INTO household_accounts(account,server,encrypted) VALUES(?,?,?)')
      .run(account, key(record.source.server_id), encrypted);
    if (record.pendingCutover)
      store.db
        .prepare(
          'INSERT INTO household_cutovers(account,job_id) VALUES(?,?) ON CONFLICT(account) DO UPDATE SET job_id=excluded.job_id',
        )
        .run(account, record.pendingCutover.job_id);
    else store.db.prepare('DELETE FROM household_cutovers WHERE account=?').run(account);
    store.db.exec('RELEASE lifecycle_record');
  } catch (error) {
    store.db.exec('ROLLBACK TO lifecycle_record; RELEASE lifecycle_record');
    throw error;
  }
}

export function queueLifecycle(store: Store, job: Job, requests: JobRequest[]) {
  for (const request of requests) {
    const source = request.migration_source;
    if (!source?.server_id || !source.user_id || source.user_id !== request.source_user_id)
      continue;
    const prior = indexedLifecycle(store, source);
    if (
      (prior?.cutover && prior.cutover.phase !== 'enabled') ||
      (prior?.pendingCutover &&
        (prior.pendingCutover.job_id !== job.id || prior.source.username !== source.username))
    )
      throw new ServiceError(
        'This account has an active Emby cutover. Review it on the migration roster.',
      );
    begin(store, job.id, {
      source,
      destination_server_id: request.migration_destination?.server_id,
      destination_id: request.migration_destination?.target_user_id ?? undefined,
      history_only: !!request.history_only_target,
      scope:
        (request.migration_scope ?? job.migration_scope) === 'played_favorites'
          ? 'played_favorites'
          : 'watched_only',
      use_snapshots: !!request.source_snapshot_id,
    });
  }
}
function begin(store: Store, jobId: string, request: Operation) {
  store.db
    .prepare('INSERT OR IGNORE INTO household_migrations VALUES(?,?,?)')
    .run(jobId, index(request.source), store.encrypt(request));
  const previous = readLifecycle(store, request.source);
  saveLifecycle(store, { ...previous, state: 'migrating' });
}

export function finishLifecycle(
  store: Store,
  job: Job,
  proveDailySync?: (record: AccountLifecycle) => string,
) {
  if (job.status === 'running' || job.status === 'queued') return;
  const work = store.db
    .prepare('SELECT account,encrypted FROM household_migrations WHERE job_id=?')
    .all(job.id);
  if (!work.length) return;
  store.db.prepare('DELETE FROM household_migrations WHERE job_id=?').run(job.id);
  for (const row of work) {
    const request = store.decrypt<Operation>(row.encrypted as Uint8Array);
    const { source } = request;
    const prior = readLifecycle(store, source);
    const matches = job.results.filter((item) => item.source_user_id === source.user_id);
    const result = matches.length === 1 ? matches[0] : undefined;
    const outcome = result ? resultOutcome(result, job.migration_scope).value : job.status;
    const at = job.finished_at ?? job.updated_at;
    const verified =
      result?.migration_outcome?.execution === 'verified' &&
      outcome === 'completed' &&
      !result.error &&
      result.source_username === source.username &&
      !!result.target_user_id &&
      (!request.destination_id || request.destination_id === result.target_user_id);
    const next = { ...prior, last_job_id: job.id, updated_at: at, last_outcome: outcome };
    // A failed retry cannot clear a previous sync. A completed row survives cancellation of siblings.
    if (verified && (!prior.last_synced_at || prior.last_synced_at <= at)) {
      next.last_synced_at = at;
      next.verified_job_id = job.id;
      next.target_id = result.target_user_id;
      next.target_username = result.username;
      next.target_server_id = request.destination_server_id;
      next.scope = request.scope;
      next.history_only = request.history_only;
      next.use_snapshots = prior.pendingCutover?.use_snapshots ?? request.use_snapshots;
      next.coverage = matchingCoverage(result)?.ratio ?? null;
      if (
        prior.catch_up === undefined &&
        !prior.pendingCutover &&
        proveDailySync &&
        job.kind === 'migrate'
      ) {
        try {
          next.catch_up_owner = proveDailySync(next);
          next.catch_up = true;
          delete next.catch_up_blocked;
        } catch (error) {
          // A verified one-time transfer can lack the exact ownership required
          // for unattended work. Never trust a changed pair or an ongoing recovery.
          if (!(error instanceof ServiceError)) throw error;
          next.catch_up_blocked = true;
        }
      }
    }
    if (
      prior.pendingCutover?.job_id === job.id &&
      (!verified ||
        !['completed', 'partial'].includes(job.status) ||
        jobOutcome(job).value !== 'completed' ||
        job.cancel_requested ||
        job.error ||
        request.use_snapshots ||
        job.results.length !== 1 ||
        work.length !== 1 ||
        request.destination_id !== prior.target_id ||
        request.destination_server_id !== prior.target_server_id ||
        result.username !== prior.target_username ||
        request.scope !== prior.scope)
    ) {
      delete next.pendingCutover;
      next.cutover_error =
        'The final live sync did not finish. Review the operation before cutover.';
    }
    const active = store.db
      .prepare('SELECT 1 FROM household_migrations WHERE account=? LIMIT 1')
      .get(row.account!);
    next.state = active ? 'migrating' : next.last_synced_at ? 'migrated' : 'discovered';
    saveLifecycle(store, next);
  }
}

// Run once, before interrupted-job normalization. Read projected evidence inside SQLite.
// Never manufacture an account pair by comparing names or by adopting the currently paired server.
export function upgradeHouseholds(store: Store) {
  if (store.db.prepare("SELECT 1 FROM household_upgrades WHERE name='lifecycle'").get()) return;
  for (const row of store.db.prepare(legacyMigrationResults).iterate()) {
    const job = JSON.parse(String(row.payload)) as Job;
    const saved = store.migrationSources(job.id);
    if (!saved) continue;
    for (const id of saved.ids) {
      const source = saved.bindings[id];
      if (!source?.server_id || source.user_id !== id || !source.username) continue;
      const result = job.results.find((item) => item.source_user_id === id);
      const target = result?.target_user_id;
      const proof =
        target &&
        result &&
        (store.accountIdentityBinding('link', target) ??
          store.accountIdentityBinding('account', nameKey(result.username)));
      begin(store, job.id, {
        source,
        ...(proof && proof.remote_id === target && proof.username === result?.username
          ? { destination_server_id: proof.server_id }
          : {}),
        history_only: !!result?.history_only,
        scope: saved.migration_scope === 'played_favorites' ? 'played_favorites' : 'watched_only',
        use_snapshots: !!job.source_snapshot_ids?.[id],
      });
    }
    finishLifecycle(store, job);
  }
  store.db.prepare("INSERT INTO household_upgrades VALUES ('lifecycle')").run();
}

export function lifecycleRoster(store: Store, serverId: string) {
  const result = new Map<string, AccountLifecycle>();
  for (const row of store.db
    .prepare('SELECT encrypted FROM household_accounts WHERE server=?')
    .iterate(key(serverId))) {
    const record = store.decrypt<AccountLifecycle>(row.encrypted as Uint8Array);
    if (record.source.server_id === serverId) result.set(record.source.user_id, record);
  }
  return result;
}
export const lifecycleRevision = (record: AccountLifecycle) => key(JSON.stringify(record));
export function publicLifecycle(record: AccountLifecycle | undefined, username: string) {
  if (!record || record.source.username !== username)
    return { state: 'discovered', last_synced_at: null, coverage: null };
  const { state, last_synced_at, coverage, last_outcome } = record;
  const basic = { state, last_synced_at, coverage, last_outcome };
  if (!record.last_synced_at || !record.target_id || !record.target_server_id || !record.scope)
    return basic;
  const pending = record.cutover?.phase;
  const notification = record.cutover?.notification;
  return {
    ...basic,
    revision: lifecycleRevision(record),
    catch_up: !!record.catch_up && !record.catch_up_blocked,
    ...(record.catch_up_blocked
      ? {
          catch_up_error: `Daily sync paused. Review the account links for ${username} in Migrate.`,
        }
      : {}),
    ...(pending === 'disabling' || pending === 'enabling' ? { cutover_pending: pending } : {}),
    ...(record.pendingCutover ? { pending_cutover_sync: true } : {}),
    cutover_error:
      record.cutover_error ??
      (pending === 'disabled' && notification && notification !== 'sent'
        ? 'Emby access is off. Send the Jellyfin sign-in address to the member.'
        : undefined),
  };
}
