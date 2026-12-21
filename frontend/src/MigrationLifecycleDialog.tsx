import { useRef, useState } from 'react';
import { Modal } from './components';
import { ApiResponseError, type Api, type MediaUser, type MigrationLifecycle } from './types';

const actions = {
  enable: 'Enable daily sync',
  pause: 'Pause daily sync',
  sync: 'Sync now',
  cutover: 'Cut over to Jellyfin',
  undo: 'Re-enable Emby',
  cancel: 'Keep original access',
};
type Action = keyof typeof actions;
type Result = { id: string; job_id?: string; message?: string; error?: string };

type SyncUser = MediaUser & { migration: MigrationLifecycle & { revision: string } };

export function canManageSync(user: MediaUser): user is SyncUser {
  const migration = user.migration;
  return !!(
    migration?.revision &&
    !migration.pending_cutover_sync &&
    (migration.state === 'migrated' || migration.state === 'cut_over' || migration.cutover_pending)
  );
}

export function MigrationLifecycleDialog({
  api,
  users,
  close,
  disabled,
  queued,
  openJob,
  refreshRoster,
  currentUsers,
  applied,
}: {
  currentUsers:MediaUser[];
  applied?:()=>void;
  api: Api;
  users: MediaUser[];
  close: () => void;
  disabled: boolean;
  queued?: () => void;
  openJob?: (id: string) => void;
  refreshRoster?: () => Promise<boolean | undefined>;
}) {
  const [submitting, setSubmitting] = useState<Action>();
  const [results, setResults] = useState<Result[]>();
  const [submitted,setSubmitted]=useState<{action:Action;rows:SyncUser[]}>();
  const [confirming,setConfirming]=useState(false);
  const [error, setError] = useState('');
  const started = useRef(false);
  const eligible = users.filter(canManageSync);
  const skipped = users.filter((user) => !canManageSync(user));
  const migrated = eligible.filter(
    (user) => user.migration.state === 'migrated' && !user.migration.cutover_pending,
  );
  const restore = eligible.filter(
    (user) => user.migration.state === 'cut_over' && !user.migration.cutover_pending,
  );
  const disabling = eligible.filter((user) => user.migration.cutover_pending === 'disabling');
  const enabling = eligible.filter((user) => user.migration.cutover_pending === 'enabling');
  const names = (rows: MediaUser[]) => rows.map((row) => row.Name).join(', ');
  // Keep the original review frozen until submission. Only a new verified
  // revision for that same account can offer the next step in this dialog.
  const fresh=(id:string,job:string)=>{
    const sent=submitted?.rows.find(row=>row.Id===id);
    const current=currentUsers.find(row=>row.Id===id && row.Name===sent?.Name);
    return current&&sent&&canManageSync(current)&&current.migration.last_job_id===job&&current.migration.revision!==sent.migration.revision
      &&!current.migration.cutover_pending ? current:undefined;
  };

  async function apply(action: Action, rows: SyncUser[]) {
    if (disabled || started.current || !rows.length) return;
    started.current = true;
    setSubmitting(action);
    try {
      const response = await api<{ results: Result[] }>('/api/migrations/lifecycle', {
        method: 'POST',
        signal: AbortSignal.timeout(90_000),
        body: {
          action,
          users: rows.map((user) => ({ id: user.Id, revision: user.migration.revision })),
        },
      });
      setSubmitted({action,rows});
      setConfirming(false);
      if(response.results.some(entry=>!entry.error))applied?.();
      setResults(
        rows.map(
          (user) =>
            response.results.find((entry) => entry.id === user.Id) ?? {
              id: user.Id,
              error: 'No result returned. Refresh the roster.',
            },
        ),
      );
      if (response.results.some((result) => result.job_id)) queued?.();
    } catch (reason) {
      setError(
        reason instanceof ApiResponseError
          ? reason.message
          : 'No response. Review Activity before retrying.',
      );
      queued?.();
    } finally {
      started.current=false;
      setSubmitting(undefined);
      void refreshRoster?.();
    }
  }
  function button(action: Action, rows: SyncUser[], label = actions[action]) {
    if (!rows.length) return null;
    return (
      <button
        type="button"
        className={
          action === 'cutover' && label === actions.cutover ? 'btn btn-danger mt-13' : 'btn mt-13'
        }
        disabled={disabled || !!submitting}
        aria-busy={submitting === action}
        onClick={()=>{
          if(action==='cutover' && rows.length>1 && label===actions.cutover)setConfirming(true);
          else void apply(action, rows);
        }}
      >
        {label}
        {users.length > 1 && ` (${rows.length})`}
      </button>
    );
  }
  const paused = migrated.filter((user) => !user.migration.catch_up);
  const enabled = migrated.filter((user) => user.migration.catch_up);
  return (
    <Modal
      title={
        users.length === 1
          ? `Sync & cutover · ${users[0].Name}`
          : `Sync & cutover · ${users.length} selected`
      }
      close={() => {
        if (!submitting) close();
      }}
      closeDisabled={!!submitting}
    >
      <div className="form-stack">
        {error ? (
          <p role="alert">{error}</p>
        ) : results ? (
          <div role="status" aria-label="Sync and cutover results">
            {results.map((result) => {
              const now=result.job_id?fresh(result.id,result.job_id):undefined;
              const completed=now?.migration.last_outcome==='completed';
              const canUndo=now?.migration.state==='cut_over' && submitted?.action==='cutover';
              return (
              <div key={result.id} className="summary-card">
                <strong>{users.find((user) => user.Id === result.id)?.Name}</strong>
                {result.error ? (
                  <p role="alert">{result.error}</p>
                ) : (
                  <>
                    <p>{canUndo?'Cut over':completed?'Sync complete':now?'Open the report to review the sync.':result.message || (result.job_id ? 'Sync queued' : 'Updated')}</p>
                    {now && users.length===1 && canUndo && button('undo',[now])}
                    {now && users.length===1 && completed && submitted?.action==='sync' && now.migration.state==='migrated' && button('cutover',[now])}
                  </>
                )}
                {result.job_id && openJob && (
                  <button
                    className="text-button"
                    type="button"
                    onClick={() => {
                      close();
                      openJob(result.job_id!);
                    }}
                  >
                    Open report
                  </button>
                )}
              </div>
            );})}
          </div>
        ) : confirming ? (
          <>
            <h3>Disable Emby for {migrated.length} accounts?</h3>
            <p>{names(migrated)}</p>
            <p>After each final sync, Jellyport disables that account and privately messages its linked Discord member.</p>
            <div className="button-row">
              <button type="button" className="btn mt-13" disabled={!!submitting} onClick={()=>setConfirming(false)}>Cancel</button>
              {button('cutover',migrated,'Confirm cutover')}
            </div>
          </>
        ) : (
          <>
            {!!skipped.length && <p className="section-note">Skipped · {names(skipped)}</p>}
            {!!migrated.length && (
              <>
                <div>
                  <h3>Daily sync</h3>
                  {!!paused.length && <p>Paused{users.length > 1 && ' · ' + names(paused)}</p>}
                  {!!enabled.length && <p>On{users.length > 1 && ' · ' + names(enabled)}</p>}
                  <div className="button-row">
                    {button('enable', paused)}
                    {button('pause', enabled)}
                    {button('sync', migrated)}
                  </div>
                </div>
                <div>
                  <h3>Move to Jellyfin</h3>
                  <p>
                    Jellyport verifies a final live sync, disables Emby access and sends a private
                    Discord message to each linked member.
                  </p>
                  {button('cutover', migrated)}
                </div>
              </>
            )}
            {!!disabling.length && (
              <div>
                <h3>Confirm Emby was disabled</h3>
                <p>{names(disabling)}</p>
                <p>If access never changed, keep it on and close this attempt.</p>
                <div className="button-row">
                  {button('cutover', disabling, 'Verify Emby disable')}
                  {button('cancel', disabling, 'Keep Emby enabled')}
                </div>
              </div>
            )}
            {!!enabling.length && (
              <div>
                <h3>Confirm Emby was re-enabled</h3>
                <p>{names(enabling)}</p>
                <p>If access never changed, leave it off and close this attempt.</p>
                <div className="button-row">
                  {button('undo', enabling, 'Verify Emby restore')}
                  {button('cancel', enabling, 'Keep Emby disabled')}
                </div>
              </div>
            )}
            {!!restore.length && (
              <div>
                <h3>Restore Emby access</h3>
                <p>{names(restore)}</p>
                {button('undo', restore)}
              </div>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}
