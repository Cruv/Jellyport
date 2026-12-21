import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { discordAuthority } from './discord-authority.js';
import { ServiceError } from './errors.js';
import { readLifecycle, saveLifecycle, type AccountLifecycle } from './household-lifecycle.js';
import type { MigrationSourceBinding, Service } from './service.js';

type CatchUpResult = { id: string; job_id?: string; error?: string };
const changed = () =>
  new ServiceError('The account pair or ownership changed. Review this migration again.');

function requirePair(record: AccountLifecycle) {
  const { source, target_id, target_server_id, target_username, scope } = record;
  if (
    !source.server_id ||
    !source.username ||
    !source.user_id ||
    !target_server_id ||
    !target_id ||
    !target_username ||
    !record.last_synced_at ||
    !Number.isFinite(Date.parse(record.last_synced_at)) ||
    (scope !== 'played_favorites' && scope !== 'watched_only') ||
    typeof record.use_snapshots !== 'boolean' ||
    typeof record.history_only !== 'boolean'
  )
    throw new ServiceError('An exact, verified migration is required before syncing again.');
  return { source, target_id, target_server_id, target_username, scope };
}

// Reuse the access workflow's exact ownership checks. Suggestions, normalized names
// and household display labels are never evidence for an unattended migration.
export function catchUpProof(service: Service, record: AccountLifecycle): string {
  const { store } = service;
  const settings = store.settings();
  const { source, target_id, target_server_id, target_username, scope } = requirePair(record);
  const from = service.accountAccessOwner(
    'emby',
    source.server_id,
    source.user_id,
    source.username,
    settings,
  );
  const to = service.accountAccessOwner(
    'jellyfin',
    target_server_id,
    target_id,
    target_username,
    settings,
  );
  const mapping = service.mappings.getForSource(source.user_id, settings);
  const target = service.mappings.getForTarget(target_id, target_username, settings);
  const link = store.linkForRemote(target_id);
  if (
    from?.owner !== to?.owner ||
    from?.slot !== to?.slot ||
    (from && service.discordAuthorityState(from.owner, settings) !== 'current') ||
    (link && (link.pending_disabled !== null || link.disabled_by_jellyport)) ||
    mapping?.id !== target?.id ||
    (mapping &&
      (mapping.source_username !== source.username ||
        mapping.target_user_id !== target_id ||
        mapping.target_username !== target_username))
  )
    throw changed();
  const local = store.account(target_username);
  if (
    local &&
    (local.status !== 'ready' ||
      local.remote_id !== target_id ||
      local.username !== target_username)
  )
    throw new ServiceError('Resolve the existing account recovery before syncing history.');
  return createHash('sha256')
    .update(
      JSON.stringify([
        source.server_id,
        source.user_id,
        source.username,
        target_server_id,
        target_id,
        target_username,
        scope,
        record.history_only,
        record.pendingCutover?.use_snapshots ?? record.use_snapshots,
        mapping?.revision,
        from?.owner,
        from?.slot,
        from && discordAuthority(settings),
      ]),
    )
    .digest('hex');
}

// Called by the normal migration guard after an admission, including recovery
// from a persisted queue. A new owner or an incomplete account must stop writes.
export function assertCatchUpOwner(
  service: Service,
  source: MigrationSourceBinding,
  proof: string,
  jobId: string,
) {
  const live = readLifecycle(service.store, source);
  if (
    live.state !== 'migrating' ||
    (live.pendingCutover && live.pendingCutover.job_id !== jobId) ||
    (live.cutover && live.cutover.phase !== 'enabled') ||
    catchUpProof(service, live) !== proof
  )
    throw changed();
}

function available(record: AccountLifecycle) {
  return (
    record.state === 'migrated' &&
    !record.pendingCutover &&
    (!record.cutover || record.cutover.phase === 'enabled')
  );
}

async function enqueue(
  service: Service,
  record: AccountLifecycle,
  guard: () => void,
  final: boolean,
) {
  const { store } = service;
  const { source, target_id, target_server_id, target_username, scope } = requirePair(record);
  const id = source.user_id;
  const proof = catchUpProof(service, record);
  const admission = () => {
    guard();
    const live = readLifecycle(store, source);
    if (
      !available(live) ||
      !isDeepStrictEqual(live, record) ||
      catchUpProof(service, live) !== proof
    )
      throw changed();
  };
  admission();
  const useSnapshots = !final && record.use_snapshots;
  const review = await service.preview([id], {
    migration_scope: scope,
    use_snapshots: useSnapshots,
    skip_owner_suggestions: true,
    signal: AbortSignal.timeout(20_000),
  });
  admission();
  const user = review.users[0];
  if (
    review.users.length !== 1 ||
    !user ||
    review.source_server_id !== source.server_id ||
    user.source_user_id !== id ||
    user.source_username !== source.username ||
    review.destination_server_id !== target_server_id ||
    user.target_user_id !== target_id ||
    user.username !== target_username ||
    review.migration_scope !== scope ||
    !!review.source_snapshot_ids?.[id] !== useSnapshots ||
    !!user.history_only !== record.history_only ||
    !!review.history_only_targets?.[id] !== record.history_only
  )
    throw changed();
  const operation = randomUUID();
  return service.migrateUsers(
    [id],
    {}, // No credentials or ownership edits.
    { [id]: user.mapping_revision },
    scope,
    review.source_snapshot_ids,
    undefined,
    review.history_only_targets,
    undefined,
    undefined,
    admission,
    undefined,
    undefined,
    {
      [id]: {
        server_id: target_server_id,
        target_user_id: target_id,
        username: target_username,
        source_username: source.username,
      },
    },
    {
      key: 'catch-up:' + operation,
      owner: 'catch-up',
      requestHash: operation,
      onQueue(job_id) {
        // Runs inside saveQueuedJob before the lifecycle transitions to migrating.
        admission();
        const at = new Date().toISOString();
        saveLifecycle(store, {
          ...record,
          last_attempt_at: at,
          ...(final
            ? {
                cutover_error: undefined,
                pendingCutover: {
                  job_id,
                  requested_at: at,
                  use_snapshots: !!record.use_snapshots,
                  proof,
                },
              }
            : {}),
        });
      },
    },
    source.server_id,
    undefined,
    true,
    {},
    { [id]: proof },
  );
}

export async function catchUp(
  service: Service,
  records: AccountLifecycle[],
  guard: () => void,
  final = false,
): Promise<CatchUpResult[]> {
  const results: CatchUpResult[] = [];
  for (const record of records) {
    guard();
    const id = record.source.user_id;
    try {
      const job = await enqueue(service, record, guard, final);
      results.push({ id, job_id: job.id });
    } catch (error) {
      guard();
      results.push({
        id,
        error:
          error instanceof ServiceError
            ? error.message
            : 'Could not verify both media accounts. Retry sync.',
      });
    }
  }
  return results;
}

const interval = 24 * 60 * 60 * 1000;
const scanLimit = 128;
const admissionLimit = 3;
const cursors = new WeakMap<Service, string>();

export async function scheduleCatchUp(service: Service): Promise<void> {
  const { store } = service;
  if (store.activeJobCount()) return;
  // Page through the opaque primary key. Do not load or decrypt the full roster
  // merely to locate opted-in rows. The attempt timestamp survives restarts.
  const rows = store.db
    .prepare(
      'SELECT account,encrypted FROM household_accounts WHERE account>? ORDER BY account LIMIT ?',
    )
    .all(cursors.get(service) ?? '', scanLimit);
  let attempts = 0;
  const now = Date.now();
  for (const row of rows) {
    cursors.set(service, String(row.account));
    const record = store.decrypt<AccountLifecycle>(row.encrypted as Uint8Array);
    if (
      !record.catch_up ||
      !available(record) ||
      !record.last_synced_at ||
      record.last_outcome !== 'completed'
    )
      continue;
    const latest = Math.max(
      Date.parse(record.last_synced_at),
      record.last_attempt_at ? Date.parse(record.last_attempt_at) : 0,
    );
    if (!Number.isFinite(latest) || latest > now - interval) continue;
    // A previous row may have awaited a provider. Never overwrite changes made
    // since the page was read, and reserve the retry interval before any reads.
    if (!isDeepStrictEqual(readLifecycle(store, record.source), record)) continue;
    const attempt = { ...record, last_attempt_at: new Date().toISOString() };
    let current = false;
    try {
      current = attempt.catch_up_owner === catchUpProof(service, attempt);
    } catch (error) {
      if (!(error instanceof ServiceError)) throw error;
    }
    // Keep the original proof for retries. Never silently replace it with a
    // different account pair, even when both owners changed together.
    if (current) delete attempt.catch_up_blocked;
    else attempt.catch_up_blocked = true;
    saveLifecycle(store, attempt);
    if (current) await catchUp(service, [attempt], () => {});
    if (++attempts === admissionLimit) return;
  }
  if (rows.length < scanLimit) cursors.delete(service);
}
