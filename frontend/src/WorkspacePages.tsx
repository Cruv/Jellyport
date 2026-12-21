import { jobOutcome } from './migration-outcome';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Callout, Empty, Heading, Icon, JobsTable, Status, UserCell, Modal } from './components';
import { ConnectionRows, UserWarnings } from './SettingsPage';
import FirstMigrationSetup from './FirstMigrationSetup';
import DiscordMemberPicker from './DiscordMemberPicker';
import WorkflowRequirements, { useWorkflowAction } from './WorkflowRequirements';
import { Pagination, Tabs, TabPanel, usePagination } from './ui-layout';
import {
  navigateWorkspace,
  useRouteTab,
  LocalWorkspaceRoute,
  type WorkspaceRoute,
} from './routing';
import MembershipsPage from './MembershipsPage';
import { canManageSync, MigrationLifecycleDialog } from './MigrationLifecycleDialog';
import { AccountMigration } from './HouseholdTimeline';
import { PlanAccounts } from './PlanAccounts';
import type { MigrationPlanRow } from '../../server/migration-plan';
import MigrationAccountEditor from './MigrationAccountEditor';
import { PlanSummary, ProposedAccount, PlanDecision, useMigrationPlan } from './MigrationPlan';
import { useWorkspaceDraftState } from './workspace-drafts';
import {
  activeJob,
  date,
  num,
  type Api,
  type ActivityFilter,
  type ActivityResults,
  type DiscordMember,
  type Job,
  type Notify,
  type MediaUser,
  type Overview,
  type Page,
  type Recovery,
  type Settings,
  type SubscriptionEvent,
  type Users,
} from './types';
interface Common {
  navigate: (page: Page) => void;
  openJob: (id: string) => void;
}
export function OverviewPage({
  setupApi,
  overview: data,
  navigate,
  openJob,
  refresh,
}: Common & { setupApi?: Api; overview: Overview; refresh: () => void }) {
  const migration = useWorkflowAction('migrate');
  const [guide, setGuide] = useState<boolean>();
  const firstRun = !data.counts.jobs && !!data.connections.jellyfin.configured;
  const missing =
    data.connections.emby.configured === false ||
    !!migration.state?.blockers.some((blocker) => blocker.code === 'account_defaults');
  useEffect(() => {
    if (setupApi && firstRun && missing && guide === undefined) setGuide(true);
  }, [firstRun, missing, guide, setupApi]);
  if (setupApi && (guide ?? (firstRun && missing))) {
    return (
      <FirstMigrationSetup
        api={setupApi}
        dismiss={() => {
          setGuide(false);
          refresh();
        }}
        migrate={() => navigate('migrate')}
      />
    );
  }
  const ready = data.connections.emby.connected && data.connections.jellyfin.connected;
  const repairRoutes: Record<
    NonNullable<NonNullable<Overview['inbox']>[number]['repair']>,
    WorkspaceRoute
  > = {
    emby_history: { page: 'settings', tab: 'history', subtab: 'emby' },
    jellyfin_history: { page: 'settings', tab: 'history', subtab: 'jellyfin' },
    stripe: { page: 'settings', tab: 'stripe' },
    identity: { page: 'migrate' },
    discord: { page: 'settings', tab: 'discord', subtab: 'connection' },
    events: { page: 'memberships', tab: 'events', subtab: 'review' },
    account_recovery: { page: 'accounts', tab: 'recover' },
  };
  return (
    <div className="page-stack">
      <Heading
        title="Overview"
        description="Check your servers, manage accounts, and review recent operations."
        actions={
          <>
            {setupApi && firstRun && (
              <button type="button" className="btn btn-quiet" onClick={() => setGuide(true)}>
                Setup checklist
              </button>
            )}
            <button className="btn btn-quiet" onClick={refresh}>
              <Icon name="refresh" />
              Refresh
            </button>
            <button className="btn btn-primary" onClick={() => navigate('migrate')}>
              <Icon name="migrate" />
              Migrate users
            </button>
          </>
        }
      />
      {!data.connections.jellyfin.configured && (
        <Callout title="Start by connecting your servers.">
          Add your Emby and Jellyfin API keys, then choose the Jellyfin user whose permissions new
          accounts should inherit.{' '}
          <button
            className="text-button"
            onClick={() =>
              navigateWorkspace({ page: 'settings', tab: 'media', subtab: 'jellyfin' })
            }
          >
            Open settings
          </button>
        </Callout>
      )}
      <div className="metrics">
        {[
          {
            label: 'Emby users',
            count: data.counts.emby_users,
            icon: 'users',
            color: 'mint',
            note: 'Accounts on your source server',
          },
          {
            label: 'Jellyfin users',
            count: data.counts.jellyfin_users,
            icon: 'jellyfin',
            color: '',
            note: 'Accounts on your destination server',
          },
          {
            label: 'Operations',
            count: data.counts.jobs,
            icon: 'activity',
            color: 'blue',
            note: 'Migrations and account changes',
          },
        ].map((metric) => (
          <div className="metric" key={metric.label}>
            <div className="metric-top">
              {metric.label}
              <span className={`metric-icon ${metric.color}`}>
                <Icon name={metric.icon} />
              </span>
            </div>
            <div className="metric-number">{num(metric.count)}</div>
            <div className="metric-note">{metric.note}</div>
          </div>
        ))}
      </div>
      {(!!data.inbox?.length || data.backup_verification !== undefined) && (
        <section className="panel">
          <div className="panel-header">
            <h2>Operations inbox</h2>
          </div>
          <ul className="operations-inbox">
            {data.inbox?.map((item) => (
              <li key={item.id}>
                <div>
                  <strong>{item.title}</strong>
                  {item.attention && <span className="status warn">Needs attention</span>}
                  {item.detail && <p>{item.detail}</p>}
                  {item.last_successful_at && (
                    <p>Last successful import {date(item.last_successful_at)}</p>
                  )}
                  {item.next_run_at && <p>Next run {date(item.next_run_at)}</p>}
                </div>
                {item.job_id ? (
                  <button className="btn btn-small btn-quiet" onClick={() => openJob(item.job_id!)}>
                    View operation
                  </button>
                ) : (
                  item.repair && (
                    <button
                      className="btn btn-small btn-quiet"
                      onClick={() => navigateWorkspace(repairRoutes[item.repair!])}
                    >
                      {item.attention ? 'Review' : 'View'}
                    </button>
                  )
                )}
              </li>
            ))}
            {data.backup_verification !== undefined && (
              <li>
                <div>
                  <strong>Jellyport backup verification</strong>
                  <p>
                    {data.backup_verification
                      ? `Last verified ${date(data.backup_verification.verified_at)} · ${num(data.backup_verification.encrypted_records)} encrypted records checked`
                      : 'No verification receipt has been recorded.'}
                  </p>
                </div>
              </li>
            )}
          </ul>
        </section>
      )}
      <div className="overview-grid">
        <section className="panel">
          <div className="panel-header">
            <div>
              <h2>Server connections</h2>
              <p>Connection status for your media servers and Discord bot.</p>
            </div>
            <button
              className="btn btn-small btn-quiet"
              onClick={() => navigateWorkspace({ page: 'settings', tab: 'media' })}
            >
              Manage
            </button>
          </div>
          <ConnectionRows connections={data.connections} />
        </section>
        <section className="panel">
          <div className="panel-header">
            <h2>Account management</h2>
          </div>
          <div className="quick-actions">
            {[
              {
                page: 'users' as Page,
                icon: 'users',
                title: 'Manage existing users',
                text: 'Enable access, manage an owner, or update account details.',
              },
              {
                page: 'migrate' as Page,
                icon: 'migrate',
                title: 'Migrate existing users',
                text: 'Bring played status and favorites into Jellyfin.',
              },
              {
                page: 'accounts' as Page,
                icon: 'userPlus',
                title: 'Create an account',
                text: 'Apply your saved account defaults.',
              },
              {
                page: 'subscriptions' as Page,
                icon: 'inbox',
                title: 'Review subscriptions',
                text: 'Approve incoming membership events.',
              },
            ].map((action) => (
              <button
                className="quick-action"
                onClick={() => navigate(action.page)}
                key={action.page}
              >
                <Icon name={action.icon} />
                <span>
                  <strong>{action.title}</strong>
                  <small>{action.text}</small>
                </span>
                <Icon name="chevron" />
              </button>
            ))}
          </div>
        </section>
      </div>
      <section className="panel">
        <div className="panel-header">
          <h2>Recent activity</h2>
          <button className="text-button" onClick={() => navigate('activity')}>
            View all
          </button>
        </div>
        <JobsTable
          jobs={data.recent_jobs.slice(0, 5)}
          compact
          openJob={openJob}
          migrate={() => navigate('migrate')}
        />
      </section>
      <p className="section-note">
        <span className={`status ${ready ? 'good' : ''}`}>
          {ready ? 'Servers are ready' : 'Configure servers to begin'}
        </span>{' '}
        Migration reviews protect existing Jellyfin activity before played flags or favorites are
        added.
      </p>
    </div>
  );
}
export function MigratePage({
  api,
  initialJellyfin,
  onJellyfinConsumed,
  openJob,
  queued,
  sourceReady = true,
  dialogOpen = false,
  users,
  overview,
  selected,
  select,
  search,
  setSearch,
  preview,
  useSnapshots,
  setUseSnapshots,
  busy,
  navigate,
  refreshRoster,
  rosterPending,
  rosterError,
}: {
  api?: Api;
  initialJellyfin?: { id: string; name: string };
  onJellyfinConsumed?: () => void;
  openJob?: (id: string) => void;
  queued?: () => void;
  sourceReady?: boolean;
  dialogOpen?: boolean;
  users: Users;
  overview: Overview;
  selected: Set<string>;
  select: (value: Set<string>) => void;
  search: string;
  setSearch: (value: string) => void;
  preview: (ids?: string[]) => void;
  useSnapshots: boolean;
  setUseSnapshots: (value: boolean) => void;
  busy: boolean;
  navigate: (page: Page) => void;
  refreshRoster?: () => Promise<boolean | undefined>;
  rosterPending?: boolean;
  rosterError?: string;
}) {
  const taskReadiness = useWorkflowAction(useSnapshots ? 'migrate_saved' : 'migrate');
  const rosterUnavailable = rosterError || users.errors?.emby || users.errors?.jellyfin;
  const [editing, setEditing] = useState<MigrationPlanRow>();
  const [source, setSource] = useState<'emby' | 'jellyfin' | 'discord'>(
    initialJellyfin ? 'jellyfin' : 'emby',
  );
  useEffect(() => {
    if (initialJellyfin) onJellyfinConsumed?.();
  }, [initialJellyfin]);
  function refreshPlan() {
    setEditing(undefined);
    void refreshRoster?.();
    plan.reload();
  }
  const [syncUsers, setSyncUsers] = useState<{users:MediaUser[];bulk:boolean}>();
  const checked = users.emby.filter((user) => selected.has(user.Id));
  const plan = useMigrationPlan(
    api,
    users.emby,
    !!rosterUnavailable,
    dialogOpen || !!syncUsers || !!editing,
    queued,
  );
  const disabled = !!(busy || rosterPending || plan.changing || rosterUnavailable);
  const ready = sourceReady && taskReadiness.ready;
  const rosterLabel =
    rosterError || (users.errors?.emby && users.errors?.jellyfin)
      ? 'user rosters'
      : users.errors?.jellyfin
        ? 'Jellyfin users'
        : 'Emby users';
  async function retryRoster() {
    if ((await refreshRoster?.()) && !taskReadiness.ready) await taskReadiness.refresh();
  }
  const query = search.trim().toLowerCase();
  const filtered = users.emby.filter(
    (user) => plan.matches(user.Id) && user.Name.toLowerCase().includes(query),
  );
  const pagination = usePagination(filtered, 25, plan.active + ':' + query);
  const targets = new Set(users.jellyfin.map((user) => user.Name.toLowerCase()));
  const all = useRef<HTMLInputElement>(null);
  const selectedVisible = pagination.items.filter((user) => selected.has(user.Id)).length;
  useEffect(() => {
    if (all.current)
      all.current.indeterminate = selectedVisible > 0 && selectedVisible < pagination.items.length;
  }, [selectedVisible, pagination.items.length]);
  return (
    <div className="page-stack">
      {api && editing && (
        <MigrationAccountEditor
          key={editing.revision}
          row={editing}
          users={users}
          api={api}
          saved={refreshPlan}
          close={() => setEditing(undefined)}
        />
      )}
      {api && syncUsers && (
        <MigrationLifecycleDialog
          api={api}
          users={syncUsers.users}
          currentUsers={users.emby}
          applied={syncUsers.bulk?()=>select(new Set()):undefined}
          close={() => setSyncUsers(undefined)}
          disabled={disabled}
          openJob={openJob}
          queued={queued}
          refreshRoster={refreshRoster}
        />
      )}
      <Heading
        title="Migrate users"
        description="Merge played status and favorites from Emby into Jellyfin."
        actions={
          source === 'emby' &&
          plan.rows &&
          plan.counts.ready > 0 &&
          !selected.size &&
          !query &&
          ['all', 'ready'].includes(plan.active) ? (
            <button
              className="btn btn-primary"
              disabled={disabled || !ready}
              onClick={() => void plan.change({ action: 'bulk' }, useSnapshots)}
            >
              <Icon name="migrate" />
              Approve &amp; migrate {num(plan.counts.ready)}{' '}
              {plan.counts.ready === 1 ? 'match' : 'matches'}
            </button>
          ) : undefined
        }
      />
      {api && (source !== 'emby' || overview.connections.discord?.connected) && (
        <div role="group" className="filter-tabs" aria-label="Plan accounts">
          {(['emby', 'jellyfin', 'discord'] as const).map((name, index) => (
            <button key={name} aria-pressed={name === source} onClick={() => setSource(name)}>
              {['Emby users', 'Jellyfin accounts', 'Discord members'][index]}
            </button>
          ))}
        </div>
      )}
      {api && source !== 'emby' ? (
        <section className="panel">
          <PlanAccounts
            key={source}
            initialJellyfin={initialJellyfin}
            source={source}
            api={api}
            users={users}
            refresh={refreshPlan}
          />
        </section>
      ) : (
        <>
          <WorkflowRequirements
            action={useSnapshots ? 'migrate_saved' : 'migrate'}
            onReady={async () => {
              await refreshRoster?.();
            }}
          />
          <UserWarnings users={users} />
          {rosterError && (
            <Callout icon="warning" warning title="User rosters could not be loaded.">
              {rosterError}
            </Callout>
          )}
          {rosterUnavailable && refreshRoster && (
            <button
              type="button"
              className="btn btn-quiet"
              disabled={rosterPending}
              onClick={() => void retryRoster()}
            >
              {rosterPending ? `Refreshing ${rosterLabel}…` : `Refresh ${rosterLabel}`}
            </button>
          )}
          {!taskReadiness.managed &&
            !(overview.connections.emby.connected && overview.connections.jellyfin.connected) && (
              <Callout icon="warning" warning title="Both servers need to be connected.">
                <button
                  className="text-button"
                  onClick={() =>
                    navigateWorkspace({
                      page: 'settings',
                      tab: 'media',
                      subtab: overview.connections.emby.connected ? 'jellyfin' : 'emby',
                    })
                  }
                >
                  Check your server settings
                </button>{' '}
                before starting a migration.
              </Callout>
            )}
          <div className="migration-options">
            <label className="check-label">
              <input
                type="checkbox"
                className="checkbox"
                checked={useSnapshots}
                onChange={(event) => setUseSnapshots(event.target.checked)}
                disabled={busy}
                aria-describedby="migration-snapshot-help"
              />
              Use saved Emby snapshot
            </label>
            <span id="migration-snapshot-help" className="section-note">
              Saved history must be current and cover every selected user. Missing data stops the
              preview.{' '}
              <button
                type="button"
                className="text-button"
                onClick={() =>
                  navigateWorkspace({ page: 'settings', tab: 'history', subtab: 'emby' })
                }
              >
                Manage saved history
              </button>
            </span>
          </div>
          <div className="page-stack">
            <section className="panel">
              <div className="panel-header">
                <div>
                  <h2>Emby users</h2>
                  <p>
                    {plan.rows
                      ? 'Ready accounts have confirmed links, exact usernames or entitled household slots. Approval starts migration. '
                      : 'Preview resolves saved mappings and checks account access. '}
                    For custom changes, select up to 100 users and preview.
                    {!taskReadiness.ready &&
                      ' You can select accounts while the migration requirements are resolved.'}
                  </p>
                </div>
                <span className="status">{num(users.emby.length)} users</span>
              </div>
              {api && !rosterUnavailable && (
                <PlanSummary
                  plan={plan}
                  openJob={openJob}
                  disabled={disabled}
                  refresh={() => {
                    void refreshRoster?.();
                    plan.reload();
                  }}
                />
              )}
              <div className="toolbar">
                <div className="search-wrap">
                  <Icon name="search" />
                  <input
                    type="search"
                    aria-label="Search Emby users"
                    placeholder="Search by username…"
                    value={search}
                    onChange={(event) => setSearch(event.target.value)}
                  />
                </div>
                <div className="migration-selection">
                  <label className="check-label">
                    <input
                      ref={all}
                      className="checkbox"
                      type="checkbox"
                      aria-label="Select all visible Emby users"
                      checked={
                        !!pagination.items.length && selectedVisible === pagination.items.length
                      }
                      disabled={
                        busy ||
                        (selectedVisible < pagination.items.length &&
                          selected.size + pagination.items.length - selectedVisible > 100)
                      }
                      onChange={(event) => {
                        const next = new Set(selected);
                        pagination.items.forEach((user) =>
                          event.target.checked ? next.add(user.Id) : next.delete(user.Id),
                        );
                        select(next);
                      }}
                    />
                    Select this page
                  </label>
                  <span className="selection-info">{num(selected.size)} selected</span>
                  {api && checked.some(canManageSync) && (
                    <button
                      type="button"
                      className="btn btn-quiet"
                      disabled={disabled || checked.length > 100}
                      onClick={() => setSyncUsers({users:checked,bulk:true})}
                    >
                      Sync &amp; cutover ({checked.length})
                    </button>
                  )}
                  <button
                    id="preview-migration"
                    className={`btn ${selected.size ? 'btn-primary' : 'btn-quiet'}`}
                    onClick={() => preview()}
                    disabled={
                      !taskReadiness.ready || disabled || !selected.size || selected.size > 100
                    }
                  >
                    {busy ? <span className="spinner" /> : <Icon name="migrate" />}
                    {busy
                      ? 'Preparing review…'
                      : `Preview migration${selected.size ? ` (${selected.size})` : ''}`}
                  </button>
                </div>
              </div>
              {filtered.length ? (
                <div className="table-wrap">
                  <table className="responsive-table migration-table">
                    <thead>
                      <tr>
                        <th className="check-col" aria-label="Selection" />
                        <th>Username</th>
                        <th>Jellyfin account</th>
                        {plan.rows && <th>Decision</th>}
                        <th>Migration</th>
                        <th className="right">Emby access</th>
                      </tr>
                    </thead>
                    <tbody>
                      {pagination.items.map((user) => {
                        const proposal = plan.rows?.get(user.Id);
                        const undo=user.migration?.state==='cut_over' && !user.migration.cutover_pending;
                        return (
                          <tr key={user.Id}>
                            <td className="check-col">
                              <input
                                className="checkbox"
                                type="checkbox"
                                aria-label={`Select ${user.Name}`}
                                checked={selected.has(user.Id)}
                                disabled={busy || (!selected.has(user.Id) && selected.size >= 100)}
                                onChange={(event) => {
                                  const next = new Set(selected);
                                  if (event.target.checked) next.add(user.Id);
                                  else next.delete(user.Id);
                                  select(next);
                                }}
                              />
                            </td>
                            <td data-label="Username">
                              <UserCell name={user.Name} />
                            </td>
                            <td data-label="Jellyfin">
                              {proposal ? (
                                <ProposedAccount row={proposal} />
                              ) : (
                                <span className="status">
                                  {targets.has(user.Name.toLowerCase())
                                    ? 'Username match'
                                    : 'Destination checked in review'}
                                </span>
                              )}
                            </td>
                            {proposal && (
                              <td data-label="Decision">
                                <PlanDecision
                                  row={proposal}
                                  plan={plan}
                                  disabled={disabled}
                                  ready={ready}
                                  useSnapshots={useSnapshots}
                                  edit={() => setEditing(proposal)}
                                  openJob={openJob}
                                />
                              </td>
                            )}
                            <td data-label="Migration">
                              <AccountMigration migration={user.migration} />
                              {api && canManageSync(user) && (
                                <button
                                  type="button"
                                  className="text-button"
                                  disabled={disabled}
                                  aria-label={`${undo?'Undo':'Sync & cutover'} for ${user.Name}`}
                                  onClick={() => setSyncUsers({users:[user],bulk:false})}
                                >
                                  {undo?'Undo':'Sync & cutover'}
                                </button>
                              )}
                            </td>
                            <td className="right" data-label="Emby access">
                              <span className="subtle">
                                {user.Policy?.IsDisabled
                                  ? 'Disabled'
                                  : user.Policy?.IsAdministrator
                                    ? 'Administrator'
                                    : 'User'}
                              </span>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              ) : plan.active !== 'all' ? (
                <div className="panel-body">
                  <p>No users in this group match the current search.</p>
                  <button
                    className="text-button"
                    onClick={() => {
                      plan.setFilter('all');
                      setSearch('');
                    }}
                  >
                    Show all users
                  </button>
                </div>
              ) : (
                <Empty
                  icon="users"
                  title={search ? 'No matching users' : 'No Emby users yet'}
                  text={
                    search
                      ? 'Try another username.'
                      : 'Connect your Emby server in Settings to load its users.'
                  }
                >
                  {!search && (
                    <button
                      className="btn btn-quiet"
                      onClick={() =>
                        navigateWorkspace({ page: 'settings', tab: 'media', subtab: 'emby' })
                      }
                    >
                      Connect Emby
                    </button>
                  )}
                </Empty>
              )}
              <div className="table-footer">
                <span>
                  {num(filtered.length)} of {num(users.emby.length)} users
                </span>
                <button
                  className="text-button"
                  disabled={!selected.size}
                  onClick={() => select(new Set())}
                >
                  Clear selection
                </button>
              </div>
              <Pagination
                label="Emby users"
                page={pagination.page}
                total={pagination.total}
                pageSize={pagination.pageSize}
                onPageChange={pagination.setPage}
                onPageSizeChange={pagination.setPageSize}
              />
            </section>
            <details className="help-details">
              <summary>What is migrated</summary>
              <div className="help-body form-stack">
                <p>
                  Played status and favorites are merged from Emby. Existing Jellyfin watched items
                  and favorites are kept. Resume positions, playback dates, counts and other
                  personal state stay unchanged.
                </p>
                <p>
                  New accounts use saved defaults and receive a generated password. Existing
                  accounts keep their passwords and permissions. Unmatched or ambiguous items are
                  reported for review.
                </p>
                <p>
                  Previews check accounts and backup freshness without scanning libraries; matching
                  and played flags and favorites are read only after approval. Migrations pause
                  between source requests to protect playback. File copies provide best-effort saved
                  history.
                </p>
              </div>
            </details>
          </div>
        </>
      )}
    </div>
  );
}
export function AccountsPage({
  settings,
  overview,
  api,
  notify,
  created,
  navigate,
}: {
  settings: Settings;
  overview: Overview;
  api: Api;
  notify: Notify;
  created: (job: Job) => void;
  navigate: (page: Page) => void;
}) {
  const taskReadiness = useWorkflowAction('create_account');
  const [busy, setBusy] = useState('');
  const [task, setTask] = useRouteTab('accounts');
  const [accountUsername, setAccountUsername] = useWorkspaceDraftState('accounts.username', '');
  const [accountMember, setAccountMember] = useWorkspaceDraftState<DiscordMember | null>(
    'accounts.discord-member',
    null,
  );
  const [manualRecipient, setManualRecipient] = useWorkspaceDraftState(
    'account-manual-discord.draft',
    '',
  );
  const [creationCheck, setCreationCheck] = useState<{ key: string; error?: string } | null>(null);
  const [creationRetry, setCreationRetry] = useState(0);
  const [recipientPolicy, setRecipientPolicy] = useState(false);
  const effectiveUsername = accountUsername.trim();
  const effectiveRecipient = accountMember?.id || manualRecipient.trim();
  const accountFields = {
    username: effectiveUsername,
    discord_user_id: effectiveRecipient || undefined,
    ...(accountMember && accountMember.username !== effectiveUsername
      ? { expected_discord_username: accountMember.username }
      : {}),
  };
  const creationKey = JSON.stringify([accountFields, accountMember?.username, settings]);
  useEffect(() => {
    if (!taskReadiness.managed || !taskReadiness.ready || !effectiveUsername) {
      setCreationCheck(null);
      return;
    }
    const controller = new AbortController();
    setCreationCheck(null);
    const timer = setTimeout(() => {
      void api<{ username: string; discord_user_id?: string; ready: boolean }>(
        '/api/accounts/review',
        {
          method: 'POST',
          body: accountFields,
          signal: controller.signal,
        },
      )
        .then((result) => {
          if (!controller.signal.aborted) {
            if (
              !result.ready ||
              result.username !== effectiveUsername ||
              (result.discord_user_id || '') !== effectiveRecipient
            )
              throw new Error('The account review changed. Check it again.');
            setCreationCheck({ key: creationKey });
          }
        })
        .catch((reason: unknown) => {
          if (!controller.signal.aborted)
            setCreationCheck({
              key: creationKey,
              error: reason instanceof Error ? reason.message : 'The account could not be checked.',
            });
        });
    }, 250);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [api, creationKey, creationRetry, taskReadiness.managed, taskReadiness.ready]);
  const creationAllowed =
    !taskReadiness.managed || (creationCheck?.key === creationKey && !creationCheck.error);
  const [recoveryUsername, setRecoveryUsername] = useWorkspaceDraftState(
    'accounts.recovery-username',
    '',
  );
  const [recoveryMember, setRecoveryMember] = useWorkspaceDraftState<DiscordMember | null>(
    'accounts.recovery-discord-member',
    null,
  );
  const [recovery, setRecovery] = useState<Recovery | null>(null);
  const [approved, setApproved] = useState(false);
  const [recoveryRecipient, setRecoveryRecipient] = useState('');
  const [manualRecovery, setManualRecovery] = useWorkspaceDraftState(
    'recovery-manual-discord.draft',
    '',
  );
  const [creationError, setCreationError] = useState('');
  const recoveryVersion = useRef(0);
  const mounted = useRef(true);
  const busyRef = useRef(false);
  const controllers = useRef(new Set<AbortController>());
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      recoveryVersion.current++;
      controllers.current.forEach((controller) => controller.abort());
    };
  }, []);
  const ready = taskReadiness.managed
    ? taskReadiness.ready
    : !!(
        overview.connections.jellyfin.connected &&
        (settings.default_role_id || settings.template_user_id)
      );
  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busyRef.current || !creationAllowed || !ready) return;
    const form = event.currentTarget;
    if (!effectiveUsername) {
      (form.elements.namedItem('username') as HTMLInputElement).focus();
      return;
    }
    busyRef.current = true;
    const controller = new AbortController();
    controllers.current.add(controller);
    setBusy('create');
    setCreationError('');
    try {
      const job = await api<Job>('/api/accounts', {
        method: 'POST',
        body: accountFields,
        signal: controller.signal,
      });
      if (!mounted.current || controller.signal.aborted) return;
      form.reset();
      setAccountUsername('');
      setAccountMember(null);
      setManualRecipient('');
      created(job);
      notify('Account creation started.');
    } catch (error) {
      if (mounted.current && !controller.signal.aborted) {
        const detail = error instanceof Error ? error.message : 'Account could not be created.';
        setCreationError(detail);
        notify(detail, true);
      }
    } finally {
      controllers.current.delete(controller);
      busyRef.current = false;
      if (mounted.current) setBusy('');
    }
  }
  async function inspect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busyRef.current) return;
    const values = new FormData(event.currentTarget);
    const controller = new AbortController();
    controllers.current.add(controller);
    busyRef.current = true;
    const version = ++recoveryVersion.current;
    setRecovery(null);
    setApproved(false);
    setBusy('inspect');
    try {
      const result = await api<Recovery>(
        `/api/accounts/recovery?username=${encodeURIComponent(String(values.get('username') || '').trim())}`,
        { signal: controller.signal },
      );
      if (mounted.current && !controller.signal.aborted && version === recoveryVersion.current) {
        setRecovery(result);
        setRecoveryRecipient(
          String(values.get('discord_user_id') || values.get('discord_manual_id') || '').trim(),
        );
        notify('Account inspected. Review the recovery details before continuing.');
      }
    } catch (error) {
      if (mounted.current && !controller.signal.aborted)
        notify(error instanceof Error ? error.message : 'Account inspection failed.', true);
    } finally {
      controllers.current.delete(controller);
      busyRef.current = false;
      if (mounted.current) setBusy('');
    }
  }
  async function recover() {
    if (busyRef.current || !approved || !recovery?.eligible || !recovery.target_user_id) return;
    const controller = new AbortController();
    controllers.current.add(controller);
    busyRef.current = true;
    setBusy('recover');
    try {
      const job = await api<Job>('/api/accounts/recover', {
        method: 'POST',
        body: {
          username: recovery.username,
          target_user_id: recovery.target_user_id,
          discord_user_id: recoveryRecipient || undefined,
        },
        signal: controller.signal,
      });
      if (!mounted.current || controller.signal.aborted) return;
      setRecovery(null);
      setApproved(false);
      created(job);
      notify('Account recovery started.');
    } catch (error) {
      if (mounted.current && !controller.signal.aborted)
        notify(error instanceof Error ? error.message : 'Account recovery failed.', true);
    } finally {
      controllers.current.delete(controller);
      busyRef.current = false;
      if (mounted.current) setBusy('');
    }
  }
  return (
    <div className="page-stack">
      {recipientPolicy && accountMember && (
        <Modal
          title="Resolve recipient access"
          description="Save this member’s access policy, then return to the account draft."
          close={() => {
            setRecipientPolicy(false);
            setCreationRetry((value) => value + 1);
          }}
          footer={
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => {
                setRecipientPolicy(false);
                setCreationRetry((value) => value + 1);
              }}
            >
              Return to account draft
            </button>
          }
        >
          <LocalWorkspaceRoute initial={{ page: 'memberships', tab: 'accounts', subtab: 'editor' }}>
            <MembershipsPage
              settings={settings}
              api={api}
              notify={notify}
              created={created}
              embedded
              initialMember={{ id: accountMember.id, username: accountMember.username }}
              handoffKey={1}
            />
          </LocalWorkspaceRoute>
        </Modal>
      )}
      <Heading
        title="Create account"
        description="Create a Jellyfin account with your saved defaults and a secure generated password."
      />
      <WorkflowRequirements action="create_account" />
      {!ready && !taskReadiness.state && !taskReadiness.loading && !taskReadiness.error && (
        <Callout icon="warning" warning title="Finish your Jellyfin setup first.">
          Connect Jellyfin and choose a default account role or fallback template in{' '}
          <button
            className="text-button"
            onClick={() =>
              navigateWorkspace({
                page: 'settings',
                tab: overview.connections.jellyfin.connected ? 'accounts' : 'media',
                subtab: overview.connections.jellyfin.connected ? 'permissions' : 'jellyfin',
              })
            }
          >
            Settings
          </button>
          .
        </Callout>
      )}
      <Tabs
        id="account-task"
        label="Account task"
        tabs={[
          { id: 'create', label: 'New account' },
          { id: 'recover', label: 'Recover interrupted creation' },
        ]}
        value={task}
        onChange={setTask}
      />
      <TabPanel id="account-task" tabId="create" active={task === 'create'}>
        {creationError && (
          <Callout warning title="Account creation needs attention.">
            {creationError} Check Activity and inspect the account before retrying if the outcome is
            uncertain.{' '}
            <button
              type="button"
              className="text-button"
              onClick={() => {
                setRecoveryUsername(accountUsername);
                setTask('recover');
              }}
            >
              Inspect interrupted creation
            </button>
          </Callout>
        )}
        <div className="task-panel">
          <section className="panel">
            <div className="panel-header">
              <div>
                <h2>Account details</h2>
                <p>For new members, family, and children without an Emby account.</p>
              </div>
              <span className="server-icon jellyfin">
                <Icon name="userPlus" />
              </span>
            </div>
            <div className="panel-body">
              <form className="form-stack" onSubmit={create}>
                <div className="field">
                  <label htmlFor="account-username">Username</label>
                  <input
                    id="account-username"
                    name="username"
                    value={accountUsername}
                    disabled={!!busy}
                    onChange={(event) => setAccountUsername(event.target.value)}
                    placeholder="Enter a username"
                    required
                    maxLength={64}
                    autoComplete="off"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                  />
                  <small>
                    Choose a Discord member to fill this in. You can edit the Jellyfin username.
                  </small>
                </div>
                <DiscordMemberPicker
                  api={api}
                  value={accountMember}
                  onChange={(member) => {
                    setAccountMember(member);
                    setManualRecipient('');
                    if (member) setAccountUsername(member.username);
                  }}
                  suggestedQuery={accountUsername}
                  disabled={!!busy}
                  label="Discord member (optional)"
                  allowInactive
                  id="account-discord"
                  inputName="discord_user_id"
                />
                <p className="section-note">
                  {overview.connections.discord.connected
                    ? accountMember
                      ? `Jellyport will send the new login privately to @${accountMember.username}.`
                      : 'Choose a recipient for private delivery or leave blank to deliver the login yourself.'
                    : 'Connect your Discord bot in Settings to enable private account delivery.'}
                </p>
                <ManualDiscordId
                  id="account-manual-discord"
                  disabled={!!busy || !!accountMember}
                  value={manualRecipient}
                  setValue={setManualRecipient}
                />
                {taskReadiness.managed &&
                  effectiveUsername &&
                  (creationCheck?.key !== creationKey ? (
                    <p role="status">Checking account, recipient, and saved relationships…</p>
                  ) : creationCheck.error ? (
                    <Callout warning title="Resolve this before creating the account.">
                      {creationCheck.error}{' '}
                      <button
                        type="button"
                        className="text-button"
                        onClick={() => setCreationRetry((value) => value + 1)}
                      >
                        Check account again
                      </button>{' '}
                      <button
                        type="button"
                        className="text-button"
                        onClick={() => navigate('users')}
                      >
                        Manage existing users
                      </button>{' '}
                      {accountMember && (
                        <button
                          type="button"
                          className="text-button"
                          onClick={() => setRecipientPolicy(true)}
                        >
                          Resolve recipient access here
                        </button>
                      )}
                    </Callout>
                  ) : (
                    <p className="account-readiness-note">
                      Account name and recipient checked. Existing relationships will be preserved.
                    </p>
                  ))}
                <Callout
                  icon="key"
                  title="A password will be generated automatically."
                  className="mb-0"
                >
                  You can reveal it once after the account is created. If delivery fails, the
                  operation will show the reason.
                </Callout>
                <div className="form-actions">
                  <button
                    type="submit"
                    className="btn btn-primary"
                    disabled={!ready || !creationAllowed || !!busy}
                  >
                    {busy === 'create' ? <span className="spinner" /> : <Icon name="userPlus" />}
                    {busy === 'create' ? 'Creating account…' : 'Create account'}
                  </button>
                </div>
              </form>
            </div>
          </section>
          <details className="help-details">
            <summary>Account defaults and delivery</summary>
            <div className="help-body form-stack">
              <p>
                New accounts receive your default role’s saved settings, or your fallback Jellyfin
                template. Credentials can be revealed once or delivered privately through Discord.
              </p>
              <p>
                Discord IDs keep membership links stable when names change. Leave Discord blank for
                an independent, admin-managed account. Set complimentary access in Memberships for
                non-paying Discord members.
              </p>
              <p>
                Already using Emby?{' '}
                <button type="button" className="text-button" onClick={() => navigate('migrate')}>
                  Migrate users
                </button>{' '}
                to preserve their username and played history.
              </p>
            </div>
          </details>
        </div>
      </TabPanel>
      <TabPanel id="account-task" tabId="recover" active={task === 'recover'}>
        <section className="panel task-panel">
          <div className="panel-header">
            <h2>Recover an interrupted account creation</h2>
          </div>
          <div className="panel-body">
            <p className="section-note">
              If a creation request timed out after reaching Jellyfin, inspect the resulting account
              before retrying. Recovery is available only for an incomplete creation tracked by
              Jellyport.
            </p>
            <form
              onSubmit={inspect}
              onInput={() => {
                recoveryVersion.current++;
                setRecovery(null);
                setApproved(false);
              }}
            >
              <div className="field-row">
                <div className="field">
                  <label htmlFor="recovery-username">Account to inspect</label>
                  <input
                    id="recovery-username"
                    name="username"
                    value={recoveryUsername}
                    onChange={(event) => setRecoveryUsername(event.target.value)}
                    required
                    maxLength={64}
                    placeholder="Exact Jellyfin username"
                    autoComplete="off"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                  />
                </div>
                <DiscordMemberPicker
                  api={api}
                  value={recoveryMember}
                  onChange={(member) => {
                    recoveryVersion.current++;
                    setRecovery(null);
                    setApproved(false);
                    setRecoveryMember(member);
                    setManualRecovery('');
                  }}
                  suggestedQuery={recoveryUsername}
                  disabled={!!busy}
                  label="Recovery Discord member (optional)"
                  id="recovery-discord"
                  inputName="discord_user_id"
                />
              </div>
              <ManualDiscordId
                id="recovery-manual-discord"
                disabled={!!busy || !!recoveryMember}
                value={manualRecovery}
                setValue={setManualRecovery}
              />
              <div className="form-actions">
                <button
                  className="btn btn-quiet"
                  type="submit"
                  disabled={!!busy}
                  aria-busy={busy === 'inspect'}
                >
                  {busy === 'inspect' ? <span className="spinner" /> : <Icon name="search" />}
                  {busy === 'inspect' ? 'Inspecting…' : 'Inspect account'}
                </button>
              </div>
            </form>
            <div className="recovery-result" aria-live="polite">
              {recovery && (
                <>
                  <Callout
                    icon={recovery.eligible ? 'warning' : 'info'}
                    warning={recovery.eligible}
                    title={`${recovery.username} · ${recovery.eligible ? 'Eligible for recovery' : 'Recovery unavailable'}`}
                  >
                    {recovery.reason}
                    {recovery.target_user_id && (
                      <span className="recovery-target mono">
                        Jellyfin account ID: {recovery.target_user_id}
                      </span>
                    )}
                  </Callout>
                  {recovery.eligible && (
                    <>
                      <label className="approval-check">
                        <input
                          type="checkbox"
                          className="checkbox"
                          checked={approved}
                          onChange={(event) => setApproved(event.target.checked)}
                        />
                        <span>
                          I inspected this Jellyfin account and approve a new password and account
                          defaults.
                        </span>
                      </label>
                      <div className="form-actions">
                        <button
                          className="btn btn-danger"
                          type="button"
                          onClick={recover}
                          disabled={!approved || !!busy}
                        >
                          {busy === 'recover' && <span className="spinner" />}
                          {busy === 'recover' ? 'Recovering…' : 'Recover account'}
                        </button>
                      </div>
                    </>
                  )}
                </>
              )}
            </div>
          </div>
        </section>
      </TabPanel>
    </div>
  );
}
function ManualDiscordId({
  id,
  disabled,
  value,
  setValue,
}: {
  id: string;
  disabled: boolean;
  value: string;
  setValue: (value: string) => void;
}) {
  return (
    <details>
      <summary>Advanced Discord details</summary>
      <div className="field">
        <label htmlFor={id}>Discord user ID (advanced)</label>
        <input
          id={id}
          name="discord_manual_id"
          disabled={disabled}
          inputMode="numeric"
          pattern="[0-9]{15,22}"
          maxLength={22}
          autoComplete="off"
          value={value}
          onChange={(event) => setValue(event.target.value)}
        />
        <small>Use this fallback only when you already know the member’s ID.</small>
      </div>
    </details>
  );
}

export function ActivityPage({
  jobs,
  refresh,
  openJob,
  navigate,
  clearHistory,
  pendingSubmissions,
  remote,
}: Common & {
  jobs: Job[];
  refresh: () => void;
  clearHistory?: (filteredIds: string[], filtered: boolean, single?: Job) => void;
  pendingSubmissions?: { receipts: string[]; find: (receipt: string) => void; busy: boolean };
  remote?: {
    filter: ActivityFilter;
    result: ActivityResults | null;
    pending: boolean;
    error: string;
    change: (filter: ActivityFilter) => void;
  };
}) {
  const [localQuery, setQuery] = useState('');
  const [localStatus, setStatus] = useState('all');
  const query = remote?.filter.query ?? localQuery;
  const status = remote?.filter.status ?? localStatus;
  const filtered = jobs.filter(
    (job) =>
      (status === 'all' ||
        (status === 'active' ? activeJob(job) : jobOutcome(job).value === status)) &&
      `${job.kind} ${job.id} ${job.results?.map((item) => item.username).join(' ') ?? ''}`
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  );
  const localPagination = usePagination(filtered, 25, `${status}:${query}`);
  const pagination = remote
    ? {
        items: remote.result?.jobs ?? [],
        page: remote.filter.page,
        pageSize: remote.filter.pageSize,
        total: remote.result?.total ?? 0,
        setPage: (page: number) => remote.change({ ...remote.filter, page }),
        setPageSize: (pageSize: number) => remote.change({ ...remote.filter, pageSize, page: 1 }),
      }
    : localPagination;
  const count = remote ? (remote.result?.active ?? 0) : jobs.filter(activeJob).length;
  const total = remote ? (remote.result?.overall ?? 0) : jobs.length;
  return (
    <div className="page-stack">
      <Heading
        title="Activity"
        description="Review operation reports and delete finished activity. Running work is kept."
        actions={
          <>
            <button className="btn btn-quiet" onClick={refresh}>
              <Icon name="refresh" />
              Refresh
            </button>
            {clearHistory && (
              <button
                className="btn btn-danger"
                onClick={() =>
                  clearHistory(
                    filtered.map((job) => job.id),
                    status !== 'all' || query.trim() !== '',
                  )
                }
                disabled={remote ? !remote.result?.overall : !jobs.length}
              >
                <Icon name="trash" />
                Delete activity…
              </button>
            )}
          </>
        }
      />
      {!!pendingSubmissions?.receipts.length && (
        <section className="panel panel-body pending-submissions" aria-label="Pending submissions">
          <h2>Pending submissions</h2>
          <div className="pending-submission-actions">
            {pendingSubmissions.receipts.map((receipt) => (
              <button
                className="btn btn-quiet"
                key={receipt}
                type="button"
                disabled={pendingSubmissions.busy}
                onClick={() => pendingSubmissions.find(receipt)}
              >
                {pendingSubmissions.receipts.length === 1
                  ? 'Find operation'
                  : `Find operation ending in ${receipt.slice(-8)}`}
              </button>
            ))}
          </div>
        </section>
      )}
      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Operation history</h2>
            <p>
              {count
                ? `${num(count)} ${count === 1 ? 'operation is' : 'operations are'} running. Progress updates automatically.`
                : 'View results or delete individual reports below.'}
            </p>
          </div>
          {(!remote || remote.result) && (
            <span className="status">
              {num(total)} {total === 1 ? 'operation' : 'operations'}
            </span>
          )}
        </div>
        <div className="view-toolbar">
          <label className="field toolbar-search">
            Search operations
            <input
              type="search"
              value={query}
              maxLength={256}
              onChange={(event) =>
                remote
                  ? remote.change({ ...remote.filter, query: event.target.value, page: 1 })
                  : setQuery(event.target.value)
              }
              placeholder="Username, operation, or job ID"
            />
          </label>
          <label className="field">
            Status
            <select
              value={status}
              onChange={(event) =>
                remote
                  ? remote.change({ ...remote.filter, status: event.target.value, page: 1 })
                  : setStatus(event.target.value)
              }
            >
              <option value="all">All operations</option>
              <option value="active">Running or queued</option>
              <option value="completed">Completed</option>
              <option value="partial">Needs review</option>
              <option value="failed">Failed</option>
              <option value="canceled">Canceled</option>
            </select>
          </label>
        </div>
        {remote?.error && (
          <p className="error-block" role="alert">
            {remote.error}
          </p>
        )}
        {remote?.pending && !remote.result && !remote.error ? (
          <p role="status">Loading operations…</p>
        ) : remote?.error && !remote.result ? null : (
          <JobsTable
            jobs={pagination.items}
            filtered={query.trim() !== '' || status !== 'all'}
            openJob={openJob}
            migrate={() => navigate('migrate')}
            clearReport={clearHistory ? (job) => clearHistory([job.id], true, job) : undefined}
          />
        )}
        <Pagination
          label="Operations"
          page={pagination.page}
          total={pagination.total}
          pageSize={pagination.pageSize}
          onPageChange={pagination.setPage}
          onPageSizeChange={pagination.setPageSize}
        />
        <div className="table-footer">
          <span>Newest first</span>
          <button
            type="button"
            className="text-button"
            onClick={() => navigateWorkspace({ page: 'settings', tab: 'activity' })}
          >
            Configure automatic cleanup
          </button>
        </div>
      </section>
    </div>
  );
}
export function SubscriptionsPage({
  events,
  refresh,
  openJob,
  navigate,
  review,
  ignore,
  busy,
  embedded = false,
}: Common & {
  embedded?: boolean;
  events: SubscriptionEvent[];
  refresh: () => void;
  review: (event: SubscriptionEvent) => void;
  ignore: (event: SubscriptionEvent) => void;
  busy: boolean;
}) {
  const [scope, setScope] = useRouteTab('memberships', 'events');
  const [query, setQuery] = useState('');
  const needsReview = (event: SubscriptionEvent) => ['pending', 'failed'].includes(event.status);
  const filtered = events.filter(
    (event) =>
      (scope === 'all' || (scope === 'review' ? needsReview(event) : !needsReview(event))) &&
      `${event.username ?? ''} ${event.discord_user_id ?? ''} ${event.detail ?? ''}`
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  );
  const pagination = usePagination(filtered, 25, `${scope}:${query}`);
  const pending = events.filter((event) => event.status === 'pending').length;
  const failed = events.filter((event) => event.status === 'failed').length;
  const attention = pending + failed;
  const names: Record<string, string> = {
    subscribe: 'Subscribed',
    cancel: 'Cancellation',
    expire: 'Access expired',
  };
  return (
    <div className="page-stack">
      {!embedded && (
        <Heading
          title="Subscriptions"
          description="Review trusted Discord membership events before making account changes."
          actions={
            <>
              <button className="btn btn-quiet" onClick={refresh}>
                <Icon name="refresh" />
                Refresh
              </button>
              <button
                className="btn btn-quiet"
                onClick={() =>
                  navigateWorkspace({ page: 'settings', tab: 'automation', subtab: 'rules' })
                }
              >
                Automation settings
              </button>
            </>
          }
        />
      )}
      {embedded && (
        <div className="form-actions">
          <button className="btn btn-quiet" onClick={refresh}>
            <Icon name="refresh" /> Refresh events
          </button>
          <button
            className="btn btn-quiet"
            onClick={() =>
              navigateWorkspace({ page: 'settings', tab: 'automation', subtab: 'rules' })
            }
          >
            Automation settings
          </button>
        </div>
      )}
      <Tabs
        id="subscription-queue"
        label="Subscription view"
        tabs={[
          { id: 'review', label: 'Needs review', count: events.filter(needsReview).length },
          { id: 'history', label: 'Processed' },
          { id: 'all', label: 'All events' },
        ]}
        value={scope}
        onChange={setScope}
      />
      <div className="view-toolbar">
        <label className="field toolbar-search">
          Search subscription events
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Member or plan"
          />
        </label>
      </div>
      {['review', 'history', 'all'].map((tab) => (
        <TabPanel key={tab} id="subscription-queue" tabId={tab} active={scope === tab}>
          {scope === tab && (
            <section className="panel">
              <div className="panel-header">
                <div>
                  <h2>Subscription events</h2>
                  <p>
                    {attention
                      ? `${num(attention)} ${attention === 1 ? 'event needs' : 'events need'} review · ${num(pending)} pending · ${num(failed)} failed.`
                      : 'Events appear when your configured Discord integration receives a membership change.'}
                  </p>
                </div>
                <span className={`status ${attention ? 'warn' : ''}`}>
                  {num(attention)} need review
                </span>
              </div>
              {filtered.length ? (
                <div className="table-wrap">
                  <table className="responsive-table">
                    <thead>
                      <tr>
                        <th>Member</th>
                        <th>Event</th>
                        <th>Status</th>
                        <th>Received</th>
                        <th className="right">Action</th>
                      </tr>
                    </thead>
                    <tbody>
                      {pagination.items.map((event) => (
                        <tr key={event.id}>
                          <td data-label="Member">
                            <strong>{event.username || 'Discord member'}</strong>
                            {event.source === 'mee6_roles' && event.result && !event.error && (
                              <small>{event.result}</small>
                            )}
                            {event.error && <small className="red">{event.error}</small>}
                            {event.status === 'superseded' && <small>{event.result}</small>}
                          </td>
                          <td data-label="Event">
                            <span>{names[event.action] || event.action}</span>
                            <small>
                              {event.source === 'mee6_roles'
                                ? 'Discord roles'
                                : event.source === 'mee6_message'
                                  ? 'MEE6 announcement'
                                  : event.source || 'Discord'}
                            </small>
                            {event.action === 'subscribe' &&
                              event.source === 'mee6_message' &&
                              event.detail && <small>Plan: {event.detail}</small>}
                            {event.account_limit !== undefined && (
                              <small>
                                {event.account_limit} entitled{' '}
                                {event.account_limit === 1 ? 'account' : 'accounts'}
                              </small>
                            )}
                          </td>
                          <td data-label="Status">
                            <Status value={event.status} />
                          </td>
                          <td className="nowrap" data-label="Received">
                            {date(event.created_at)}
                          </td>
                          <td className="right nowrap" data-label="Actions">
                            {event.source === 'mee6_roles' && needsReview(event) ? (
                              <button
                                className="btn btn-small btn-primary"
                                disabled={busy}
                                onClick={() => review(event)}
                              >
                                {event.job_id
                                  ? 'View operation'
                                  : event.error?.includes('Emby')
                                    ? 'Review in Migrate'
                                    : !event.discord_user_id || event.error?.includes('Refresh')
                                      ? 'Refresh members'
                                      : 'Review member'}
                              </button>
                            ) : ['pending', 'failed'].includes(event.status) ? (
                              <div className="row-actions">
                                <button
                                  className="btn btn-small btn-quiet"
                                  disabled={busy}
                                  onClick={() => ignore(event)}
                                >
                                  Ignore
                                </button>
                                {event.job_id && (
                                  <button
                                    className="btn btn-small btn-quiet"
                                    onClick={() => openJob(event.job_id!)}
                                  >
                                    View operation
                                  </button>
                                )}
                                {!event.stripe_price_review_accepted && (
                                  <button
                                    className="btn btn-small btn-primary"
                                    disabled={busy}
                                    onClick={() => review(event)}
                                  >
                                    {event.stripe_price_review_required
                                      ? 'Review household'
                                      : 'Review'}
                                  </button>
                                )}
                              </div>
                            ) : event.job_id ? (
                              <button
                                className="btn btn-small btn-quiet"
                                onClick={() => openJob(event.job_id!)}
                              >
                                View operation
                              </button>
                            ) : event.report_cleared ? (
                              <span className="subtle">Report deleted</span>
                            ) : (
                              '—'
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <Empty
                  icon="inbox"
                  title={
                    query
                      ? 'No events match'
                      : scope === 'review'
                        ? 'Your review queue is clear'
                        : 'No subscription events'
                  }
                  text={
                    query.trim()
                      ? 'Try a different member or plan.'
                      : events.length
                        ? 'Use another view to see previously processed events.'
                        : 'Connect the Discord bot and configure trusted membership events in Settings to start collecting subscription activity.'
                  }
                >
                  {!events.length && (
                    <button
                      className="btn btn-quiet"
                      onClick={() =>
                        navigateWorkspace({
                          page: 'settings',
                          tab: 'discord',
                          subtab: 'connection',
                        })
                      }
                    >
                      Configure Discord
                    </button>
                  )}
                </Empty>
              )}
              <Pagination
                label="Subscription events"
                page={pagination.page}
                total={pagination.total}
                pageSize={pagination.pageSize}
                onPageChange={pagination.setPage}
                onPageSizeChange={pagination.setPageSize}
              />
            </section>
          )}
        </TabPanel>
      ))}
      <details className="help-details">
        <summary>Membership automation</summary>
        <div className="help-body">
          Automatic creation and disabling are off by default. A subscription cancellation and an
          access expiration can be handled separately in Settings.
        </div>
      </details>
    </div>
  );
}
