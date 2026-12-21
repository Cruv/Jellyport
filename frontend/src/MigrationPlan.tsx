import { useEffect, useMemo, useRef, useState } from 'react';
import type { MigrationPlan, MigrationPlanRow } from '../../server/migration-plan';
import { Icon } from './components';
import { num, type Api, type MediaUser } from './types';

const endpoint = '/api/migrations/plan';
const groups = {
  all: 'All users',
  ready: 'Ready',
  exceptions: 'Exceptions',
  approved: 'Approved',
  skipped: 'Skipped',
};
type Group = keyof typeof groups;
type Action = 'bulk' | 'accept' | 'skip' | 'reset';
type Change = {
  action: Action;
  source_user_id?: string;
  row_revision?: string;
  without_owner?: boolean;
};
const basis = {
  confirmed: 'Confirmed link',
  jellyfin: 'Exact Jellyfin username',
  discord: 'Exact Discord username',
  numbered: 'Entitled household slot',
  normalized: 'Similar username',
  nickname: 'Discord nickname',
  display: 'Discord display name',
  none: 'No owner match',
};
function group(row: MigrationPlanRow): Group {
  if (row.decision === 'skipped') return 'skipped';
  if (row.confidence === 'blocked') return 'exceptions';
  if (row.decision === 'accepted') return 'approved';
  return row.confidence === 'high' ? 'ready' : 'exceptions';
}

export function useMigrationPlan(
  api: Api | undefined,
  users: MediaUser[],
  unavailable: boolean,
  dialogOpen: boolean,
  queued?: () => void,
) {
  const [plan, setPlan] = useState<MigrationPlan>();
  const [version, setVersion] = useState(0);
  const [error, setError] = useState('');
  const [result, setResult] = useState<{ jobs: string[]; message?: string }>();
  const [filter, setFilter] = useState<Group>('all');
  const [changing, setChanging] = useState<Change>();
  const request = useRef<AbortController | null>(null);
  const previous = useRef(users);
  // Refresh decisions after a manual sync or failed attempt. An approved
  // batch already has its job IDs and needs no second Discord roster read.
  useEffect(() => {
    if (changing || dialogOpen || previous.current === users) return;
    const before = new Map(previous.current.map((user) => [user.Id, user.migration]));
    previous.current = users;
    const accepted = new Set(
      plan?.rows.filter((row) => row.decision === 'accepted').map((row) => row.source_user_id),
    );
    if (
      api &&
      plan &&
      !error &&
      !unavailable &&
      users.some((user) => {
        const last = before.get(user.Id);
        const current = user.migration;
        return (
          last &&
          current &&
          (!accepted.has(user.Id) || current.last_outcome !== 'completed') &&
          (last.last_synced_at !== current.last_synced_at ||
            last.last_outcome !== current.last_outcome ||
            (last.state === 'migrating' && current.state !== 'migrating'))
        );
      })
    )
      setVersion((value) => value + 1);
  }, [api, plan, error, users, unavailable, dialogOpen, changing]);
  useEffect(() => {
    if (!api || unavailable) return;
    const controller = new AbortController();
    request.current = controller;
    setChanging(undefined);
    setPlan(undefined);
    setError('');
    void api<MigrationPlan>(endpoint, { signal: controller.signal })
      .then((value) => {
        if (controller.signal.aborted) return;
        if (!value?.revision || !Array.isArray(value.rows))
          throw new Error('The migration plan was incomplete.');
        setPlan(value);
      })
      .catch((reason: unknown) => {
        if (!controller.signal.aborted)
          setError(reason instanceof Error ? reason.message : 'Could not load the migration plan.');
      })
      .finally(() => {
        if (request.current === controller) request.current = null;
      });
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [api, version, unavailable]);

  const rows = useMemo(() => {
    if (!plan) return;
    const byId = new Map(plan.rows.map((row) => [row.source_user_id, row]));
    if (
      users.length !== byId.size ||
      users.some((user) => byId.get(user.Id)?.source_username !== user.Name)
    )
      return;
    return byId;
  }, [plan, users]);
  const counts = { all: users.length, ready: 0, exceptions: 0, approved: 0, skipped: 0 };
  rows?.forEach((row) => {
    counts[group(row)]++;
  });
  const warning =
    error ||
    (plan && !rows ? 'The Emby roster changed. Refresh the plan to use the current accounts.' : '');
  const enabled = !!rows && !warning && !unavailable;
  const active = enabled ? filter : 'all';
  async function change(input: Change, useSnapshots: boolean) {
    if (!plan || !api || request.current || !enabled) return;
    const controller = new AbortController();
    request.current = controller;
    setChanging(input);
    setResult(undefined);
    try {
      const value = await api<{ plan?: MigrationPlan; jobs: string[]; message?: string }>(
        endpoint,
        {
          method: 'POST',
          signal: controller.signal,
          body: {
            revision: plan.revision,
            ...input,
            ...(['bulk', 'accept'].includes(input.action) ? { use_snapshots: useSnapshots } : {}),
          },
        },
      );
      if (controller.signal.aborted) return;
      if (!Array.isArray(value?.jobs))
        throw new Error('Refresh the plan to see which decisions were saved.');
      setResult({ jobs: value.jobs, message: value.message });
      if (value.jobs.length) queued?.();
      if (value.plan?.revision && Array.isArray(value.plan.rows)) setPlan(value.plan);
      else {
        // The receipt proves acceptance even if the current roster was unavailable.
        // Keep the original report links and refresh with GET only.
        setPlan(undefined);
        setVersion((current) => current + 1);
      }
    } catch (reason) {
      if (!controller.signal.aborted)
        setError(
          reason instanceof Error
            ? reason.message
            : 'Refresh the plan to see which decisions were saved.',
        );
    } finally {
      if (request.current === controller) {
        request.current = null;
        setChanging(undefined);
      }
    }
  }
  return {
    rows: enabled ? rows : undefined,
    counts,
    active,
    setFilter,
    changing,
    result,
    warning,
    change,
    reload: () => setVersion((value) => value + 1),
    matches: (id: string) => active === 'all' || (rows?.has(id) && group(rows.get(id)!) === active),
  };
}
type Controller = ReturnType<typeof useMigrationPlan>;

export function PlanSummary({
  plan,
  refresh,
  openJob,
  disabled,
}: {
  plan: Controller;
  refresh: () => void;
  openJob?: (id: string) => void;
  disabled: boolean;
}) {
  const { result, warning, active, rows, counts } = plan;
  return (
    <div className="plan-summary">
      {warning ? (
        <span role="alert">{warning}</span>
      ) : rows ? (
        <div role="group" className="filter-tabs" aria-label="Migration plan">
          {(Object.keys(groups) as Group[]).map((key) => (
            <button key={key} aria-pressed={active === key} onClick={() => plan.setFilter(key)}>
              {groups[key]} {num(counts[key])}
            </button>
          ))}
        </div>
      ) : (
        <span role="status">Building migration plan…</span>
      )}
      {(warning || rows) && (
        <button className="text-button" onClick={refresh} disabled={disabled}>
          <Icon name="refresh" /> Refresh plan
        </button>
      )}
      {plan.changing && (
        <span role="status">
          {['bulk', 'accept'].includes(plan.changing.action)
            ? 'Queuing migration…'
            : 'Saving decision…'}
        </span>
      )}
      {result && (result.jobs.length > 0 || result.message) && (
        <div className="button-row plan-result" role="status">
          {result.message}
          {!result.message && result.jobs.length > 0 && (
            <span>
              {num(result.jobs.length)} {result.jobs.length === 1 ? 'operation' : 'operations'}{' '}
              queued
            </span>
          )}
          {openJob &&
            result.jobs.map((id, index) => (
              <button className="text-button" key={id} onClick={() => openJob(id)}>
                Open operation{result.jobs.length > 1 ? ` ${index + 1}` : ''}
              </button>
            ))}
        </div>
      )}
    </div>
  );
}

export function ProposedAccount({ row }: { row: MigrationPlanRow }) {
  return (
    <div className="plan-proposal">
      <strong>{row.username}</strong>
      <small>
        {row.history_only
          ? 'History only'
          : row.target_user_id
            ? row.username === row.source_username
              ? 'Username match'
              : 'Existing account'
            : 'New account'}
      </small>
      {row.owner && !row.without_owner ? (
        <span>
          Discord {row.owner.username ? '@' + row.owner.username : 'member'} · Account{' '}
          {row.owner.slot}
        </span>
      ) : (
        <span>No Discord owner</span>
      )}
      {row.owner?.joined_at && row.confidence === 'exception' && (
        <small>Joined Discord {new Date(row.owner.joined_at).toLocaleDateString()}</small>
      )}
      {!row.without_owner && !['none', 'jellyfin'].includes(row.basis) && (
        <small>{basis[row.basis]}</small>
      )}
    </div>
  );
}

export function PlanDecision({
  row,
  plan,
  disabled,
  ready,
  useSnapshots,
  edit,
  openJob,
}: {
  row: MigrationPlanRow;
  plan: Controller;
  disabled: boolean;
  ready: boolean;
  useSnapshots: boolean;
  edit?: () => void;
  openJob?: (id: string) => void;
}) {
  const item = group(row);
  const blocked = row.confidence === 'blocked';
  const send = (action: Action, without = false) =>
    void plan.change(
      {
        action,
        source_user_id: row.source_user_id,
        row_revision: row.revision,
        ...(without ? { without_owner: true } : {}),
      },
      useSnapshots,
    );
  return (
    <div className="plan-decision">
      <span className={`status ${item === 'exceptions' ? 'warn' : item === 'ready' ? 'good' : ''}`}>
        {blocked && item === 'exceptions'
          ? 'Blocked'
          : item === 'exceptions'
            ? 'Review'
            : groups[item]}
      </span>
      {row.reason && <small>{row.reason}</small>}
      {row.job_id && openJob && (
        <button
          className="text-button"
          aria-label={`Open operation for ${row.source_username}`}
          onClick={() => openJob(row.job_id!)}
        >
          Open operation
        </button>
      )}
      {row.decision === 'accepted' && edit && (
        <button
          className="text-button"
          aria-label={`Edit migration for ${row.source_username}`}
          onClick={edit}
          disabled={disabled}
        >
          Edit
        </button>
      )}
      {row.decision === 'skipped' && (
        <button
          className="text-button"
          aria-label={`Restore ${row.source_username} to plan`}
          onClick={() => send('reset')}
          disabled={disabled}
        >
          Restore
        </button>
      )}
      {row.decision === 'pending' && (
        <div className="button-row">
          {!blocked && (
            <button
              className="btn btn-small"
              aria-label={`Approve and migrate ${row.source_username}`}
              onClick={() => send('accept')}
              disabled={disabled || !ready}
            >
              Approve
            </button>
          )}
          {edit && (
            <button
              className="text-button"
              aria-label={`Edit migration for ${row.source_username}`}
              onClick={edit}
              disabled={disabled}
            >
              Edit
            </button>
          )}
          <button
            className="text-button"
            aria-label={`Skip ${row.source_username}`}
            onClick={() => send('skip')}
            disabled={disabled}
          >
            Skip
          </button>
          {!blocked && row.owner && !row.owner_required && row.basis !== 'confirmed' && (
            <button
              className="text-button"
              aria-label={`Migrate ${row.source_username} without owner`}
              onClick={() => send('accept', true)}
              disabled={disabled || !ready}
            >
              Migrate without owner
            </button>
          )}
        </div>
      )}
    </div>
  );
}
