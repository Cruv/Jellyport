import type { Job, JobResult } from './service.js';
import type { Store } from './store.js';
import type { MigrationScope } from './migration.js';

type OutcomeResult = Pick<
  JobResult,
  | 'status'
  | 'matched'
  | 'unmatched'
  | 'ambiguous'
  | 'applied'
  | 'error'
  | 'delivery_error'
  | 'warnings'
  | 'migration_outcome'
> & {
  discord_delivery?: string | { status?: string };
  data?: {
    failed_items: number;
    items_updated: number;
    failed_updates?: readonly unknown[];
    write_metrics?: NonNullable<JobResult['data']>['write_metrics'];
    verification?: NonNullable<JobResult['data']>['verification'];
  };
};
type OutcomeJob = Pick<Job, 'kind' | 'status' | 'error'> & {
  migration_scope?: MigrationScope | 'other';
  results?: OutcomeResult[];
  outcome_status?: string;
  outcome_label?: string;
};

export interface MatchingCoverage {
  matched: number;
  unmatched: number;
  ambiguous: number;
  total: number;
  ratio: number | null;
}

export interface OutcomeDisplay {
  value: string;
  label?: string;
  needsReview: boolean;
}

const count = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** Matching counts refer to source items, independently of writes or destination deduplication. */
export function matchingCoverage(result: OutcomeResult): MatchingCoverage | undefined {
  const { matched, unmatched, ambiguous } = result;
  if (!count(matched) || !count(unmatched) || !count(ambiguous)) return;
  const total = matched + unmatched + ambiguous;
  if (!count(total)) return;
  const ratio = total ? matched / total : null;
  return {
    matched,
    unmatched,
    ambiguous,
    total,
    ratio,
  };
}

function originalOutcome(status: string): OutcomeDisplay {
  return {
    value: status,
    needsReview: ['partial', 'failed', 'interrupted'].includes(status),
  };
}

function verifiedExecution(result: OutcomeResult): boolean {
  const proof = result.migration_outcome;
  if (
    proof?.version !== 1 ||
    proof.execution !== 'verified' ||
    !count(proof.unresolved_source_history) ||
    result.error ||
    (!proof.separate_delivery && result.delivery_error) ||
    result.warnings?.length
  )
    return false;
  const delivery =
    typeof result.discord_delivery === 'object'
      ? result.discord_delivery?.status
      : result.discord_delivery;
  if (
    !proof.separate_delivery &&
    delivery !== undefined &&
    !['not_requested', 'sent', 'skipped_existing_account'].includes(delivery)
  )
    return false;
  return verifiedHistory(result);
}

function verifiedHistory(result: OutcomeResult): boolean {
  const data = result.data;
  const writes = data?.write_metrics;
  const verification = data?.verification;
  if (
    !data ||
    !writes ||
    !verification ||
    data.failed_items !== 0 ||
    data.failed_updates?.length ||
    !count(writes.attempts) ||
    !count(writes.succeeded) ||
    writes.failed !== 0 ||
    writes.attempts !== writes.succeeded ||
    result.applied !== writes.succeeded ||
    data.items_updated !== writes.succeeded ||
    !count(verification.checked) ||
    (verification.checked === 0 && result.matched !== 0) ||
    verification.checked < writes.succeeded ||
    !count(result.matched) ||
    verification.checked > result.matched ||
    !count(verification.verified) ||
    !count(verification.preserved_newer) ||
    verification.missing !== 0 ||
    verification.mismatched !== 0 ||
    verification.unsupported_fields !== 0 ||
    verification.checked !== verification.verified + verification.preserved_newer
  )
    return false;
  return true;
}

const unmatchedLabel = 'No matching titles';
const mixedLabel = 'Some accounts had no matches';

/** Never reinterpret persisted recovery state or infer warning categories from message text. */
export function resultOutcome(
  result: OutcomeResult,
  scope?: OutcomeJob['migration_scope'],
): OutcomeDisplay {
  if (
    result.status === 'partial' &&
    scope !== 'complete' &&
    matchingCoverage(result) &&
    verifiedExecution(result)
  ) {
    if (result.matched === 0) {
      // Keep zero-target runs eligible for a later merge when media becomes available.
      if (result.unmatched || result.ambiguous)
        return { value: 'partial', label: unmatchedLabel, needsReview: false };
      return originalOutcome(result.status);
    }
    return originalOutcome('completed');
  }
  return originalOutcome(result.status);
}

/** Only migration results can refine a partial job's display; operational job errors prevail. */
export function jobOutcome(job: OutcomeJob): OutcomeDisplay {
  const migration = ['migrate', 'migration'].includes(job.kind);
  if (job.outcome_status) {
    if (
      migration &&
      job.outcome_status === 'partial' &&
      !job.error &&
      (job.outcome_label === unmatchedLabel || job.outcome_label === mixedLabel)
    )
      return { value: 'partial', label: job.outcome_label, needsReview: false };
    return originalOutcome(job.outcome_status);
  }
  if (
    migration &&
    job.status === 'partial' &&
    !job.error &&
    job.migration_scope !== 'complete' &&
    job.results?.some((result) => result.status === 'partial')
  ) {
    const outcomes = job.results.map((result) => resultOutcome(result, job.migration_scope));
    if (outcomes.every((result) => result.value === 'completed'))
      return originalOutcome('completed');
    if (outcomes.every((result) => result.value === 'completed' || result.label === unmatchedLabel))
      return {
        value: 'partial',
        label: outcomes.some((result) => result.value === 'completed')
          ? mixedLabel
          : unmatchedLabel,
        needsReview: false,
      };
  }
  return originalOutcome(job.status);
}

export interface MigrationActions {
  reviewable: boolean;
  reselect: boolean;
  recover: string[];
}

// A retry transfers history only. Neither an existing password nor new-account
// role defaults can be delivered by repeating a verified transfer.
function needsHistoryWork(result: JobResult, scope: Job['migration_scope']) {
  if (resultOutcome(result, scope).value === 'completed') return false;
  if (
    scope !== 'complete' &&
    result.status === 'partial' &&
    result.migration_outcome?.version === 1 &&
    !result.error &&
    (result.delivery_error ||
      ['failed', 'uncertain'].includes(result.discord_delivery ?? '') ||
      (result.role_id && result.warnings?.length)) &&
    matchingCoverage(result)?.matched &&
    verifiedHistory(result)
  )
    return false;
  return true;
}

export function remainingMigrationIds(job: Job, sourceIds: string[]): string[] {
  const finished = new Set(
    (job.results ?? [])
      .filter((result) => !needsHistoryWork(result, job.migration_scope))
      .map(({ source_user_id }) => source_user_id),
  );
  return sourceIds.filter((id) => !finished.has(id));
}

/** Only for authenticated detail reads. Never copy journal contents into reports. */
export function migrationActions(
  job: Job,
  store: Pick<Store, 'migrationSources' | 'account'>,
): MigrationActions | undefined {
  if (
    !['migrate', 'migration'].includes(job.kind) ||
    !['partial', 'failed', 'interrupted', 'canceled', 'cancelled'].includes(job.status) ||
    jobOutcome(job).value === 'completed'
  )
    return;
  const original = store.migrationSources(job.id);
  const recover: string[] = [];
  const results = job.results ?? [];
  for (const result of results) {
    if (
      !result.username ||
      result.history_only ||
      !['failed', 'interrupted', 'canceled', 'cancelled'].includes(result.status)
    )
      continue;
    const account = store.account(result.username);
    if (
      account?.username === result.username &&
      ['uncertain', 'provisioning'].includes(account.status) &&
      (!result.target_user_id || account.remote_id === result.target_user_id)
    )
      recover.push(result.username);
  }
  const unstarted = (job.progress?.total ?? 0) > results.length;
  return {
    reviewable:
      !recover.length && !!original && remainingMigrationIds(job, original.ids).length > 0,
    reselect:
      !recover.length &&
      !original &&
      (unstarted || results.some((result) => needsHistoryWork(result, job.migration_scope))),
    recover,
  };
}
