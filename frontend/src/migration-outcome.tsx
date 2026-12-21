import { num, type Job, type JobResult } from './types';
import { jobOutcome, matchingCoverage } from '../../server/job-outcome';

export { jobOutcome, resultOutcome, matchingCoverage } from '../../server/job-outcome';

const historyCapabilityWarning =
  'Skipped history updates. Jellyfin’s update API could not be verified.';
const legacyCapabilityWarning =
  /^(?:Jellyfin’s partial user-data API could not be verified\.|(?:Played and favorite|Watched-flag) updates require Jellyfin’s partial user-data API\.)/;

export function migrationReport(result: JobResult) {
  const data = result.data;
  const verification = data?.verification;
  const warnings = data?.warnings ?? [];
  const legacyBlock =
    !!verification?.unsupported_fields &&
    data?.write_metrics?.attempts === 0 &&
    warnings.some((warning) => legacyCapabilityWarning.test(warning));
  const unresolved =
    result.migration_outcome?.version === 1 && result.migration_outcome.unresolved_source_history;
  return {
    blocked: legacyBlock || warnings.includes(historyCapabilityWarning),
    failed: legacyBlock ? 0 : (data?.failed_items ?? 0),
    verification: verification && {
      ...verification,
      mismatched: legacyBlock ? 0 : verification.mismatched,
    },
    warnings: [
      ...(legacyBlock ? [historyCapabilityWarning] : []),
      ...warnings.filter(
        (warning) =>
          !(
            unresolved &&
            /^\d+ saved history entries have no verified media identity\./.test(warning)
          ) &&
          !(
            legacyBlock &&
            (legacyCapabilityWarning.test(warning) ||
              warning.startsWith('Failed-update details are limited to ') ||
              warning.startsWith(
                'Independent Jellyfin readback did not verify every intended history field.',
              ))
          ),
      ),
    ],
  };
}

// Choose a repair from recorded failures, never from a coverage percentage.
export function migrationGuidance(job: Job, hasCredentials: boolean) {
  if (!jobOutcome(job).needsReview) return;
  const results = job.results ?? [];
  const recover = job.migration_actions?.recover;
  if (recover?.length)
    return {
      title: 'Inspect interrupted account creation',
      text: 'Open recovery for ' + recover.join(', ') + ' before migrating again.',
    };
  const reports = results.map(migrationReport);
  if (reports.some(({ blocked }) => blocked))
    return {
      title: 'History updates were skipped',
      text: 'Restore access to the Jellyfin history update API before retrying.',
    };
  if (reports.some(({ failed }) => failed > 0))
    return {
      title: 'Review failed history updates',
      text: 'Expand the failed updates under each affected account to see which items failed.',
    };
  if (
    reports.some(({ verification: v }) => v && (v.missing || v.mismatched || v.unsupported_fields))
  )
    return {
      title: 'History verification is incomplete',
      text: 'Compare the affected accounts’ history in Jellyfin before retrying.',
    };
  for (const result of results) {
    const delivery = result.discord_delivery;
    const status = typeof delivery === 'string' ? delivery : delivery?.status;
    if (status === 'sent' && result.delivery_error)
      return {
        title: 'Discord delivered the credentials',
        text: 'Review the delivery record below. Jellyport could not finish saving the receipt.',
      };
    if (result.delivery_error || status === 'failed' || status === 'uncertain')
      return {
        title: 'Review Discord delivery',
        text: hasCredentials
          ? 'Reveal the remaining credentials for private delivery.'
          : 'Open the bot messages below for the delivery record.',
      };
  }
  if (results.some((result) => result.role_id && result.warnings?.length))
    return {
      title: 'Review account preferences',
      text: 'Apply the missing settings from Account roles.',
    };
  if (job.error || results.some((result) => result.error)) return;
  if (results.some((result) => result.status === 'partial' && !result.migration_outcome))
    return {
      title: 'History unverified',
      text: 'Compare these accounts with Jellyfin. This report has no verification record.',
    };
  return {
    title: 'Review incomplete accounts',
    text: 'Review the account warnings below before starting another transfer.',
  };
}

export function MigrationCoverage({ result }: { result: JobResult }) {
  const coverage = matchingCoverage(result);
  const unresolved =
    result.migration_outcome?.version === 1
      ? result.migration_outcome.unresolved_source_history
      : undefined;
  const pending = ['running', 'queued', 'processing'].includes(result.status);
  return (
    <section className="status-summary form-stack" aria-label="Matching coverage">
      <p>
        <strong>
          {coverage?.ratio !== null && coverage?.ratio !== undefined
            ? `${(coverage.ratio * 100).toFixed(1)}% matched`
            : pending
              ? 'Matching coverage pending'
              : coverage
                ? 'No identifiable source items'
                : 'Matching coverage unavailable'}
        </strong>
        {coverage && coverage.total > 0 && (
          <>
            {' '}
            · {num(coverage.matched)} of {num(coverage.total)} identifiable source items
          </>
        )}
      </p>
      {coverage && coverage.unmatched + coverage.ambiguous > 0 && (
        <p>
          {[
            coverage.unmatched ? `${num(coverage.unmatched)} unmatched` : '',
            coverage.ambiguous ? `${num(coverage.ambiguous)} ambiguous` : '',
          ]
            .filter(Boolean)
            .join(' · ')}
        </p>
      )}
      {typeof unresolved === 'number' && Number.isSafeInteger(unresolved) && unresolved > 0 && (
        <p>
          {num(unresolved)} saved history {unresolved === 1 ? 'entry' : 'entries'} without a media
          match.
        </p>
      )}
    </section>
  );
}
