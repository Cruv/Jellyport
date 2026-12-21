export type Page =
  | 'overview'
  | 'users'
  | 'migrate'
  | 'roles'
  | 'accounts'
  | 'memberships'
  | 'subscriptions'
  | 'activity'
  | 'settings';
export interface Session {
  authenticated: boolean;
  csrf_token: string;
  demo: boolean;
  setup_required: boolean;
  setup_connected: boolean;
  secure_cookie?: boolean;
  build_revision?: string;
  setup_server_url?: string;
  user?: { id: string; name: string };
}
export interface SetupConnection {
  session: Session;
  server: { url: string };
  templates: MediaUser[];
  defaults: { template_user_id: string; jellyfin_public_url: string };
}
export type MigrationLifecycle = Pick<
  import('../../server/household-lifecycle').AccountLifecycle,
  'state' | 'last_synced_at' | 'coverage' | 'last_outcome' | 'catch_up'
> & {
  revision?: string;
  cutover_pending?: 'disabling' | 'enabling';
  cutover_error?: string;
  catch_up_error?: string;
  pending_cutover_sync?: boolean;
  last_job_id?: string;
};
export interface MediaUser {
  migration?: MigrationLifecycle;
  Id: string;
  Name: string;
  Policy?: { IsDisabled?: boolean; IsAdministrator?: boolean };
}
export interface Users {
  emby: MediaUser[];
  jellyfin: MediaUser[];
  errors?: Record<string, string>;
  template_user_id?: string;
}
export interface UserMapping {
  id: string;
  source_user_id: string;
  source_username: string;
  target_user_id: string | null;
  target_username: string;
  discord_user_id: string | null;
  discord_username: string | null;
  membership_slot?: number;
  revision: string;
  source_server_url?: string;
  target_server_url?: string;
}
export interface DiscordMember {
  occupied_slots?: number[];
  id: string;
  username: string;
  display_name: string | null;
  nickname: string | null;
  membership_active: boolean | null;
}
export interface MembershipTier {
  id: string;
  name: string;
  plan_name: string;
  account_limit: number;
}
export type OnboardingRoles = import('../../server/types').OnboardingRoles;
export const defaultMembershipTiers: MembershipTier[] = [
  { id: 'sloop', name: 'Sloop', plan_name: 'Sloop Crewman Plan', account_limit: 1 },
  { id: 'brigantine', name: 'Brigantine', plan_name: 'Brigantine Crewman Plan', account_limit: 2 },
  { id: 'galleon', name: 'Galleon', plan_name: 'Galleon Crewman Plan', account_limit: 3 },
];
export interface MembershipLink {
  discord_user_id: string;
  username: string;
  remote_id: string;
  membership_slot: number;
  disabled_by_jellyport: number;
  pending_disabled: number | null;
}
export interface Membership {
  access_mode?: 'subscription' | 'complimentary';
  provision_jellyfin?: boolean;
  discord_user_id: string;
  base_username: string;
  tier_id: string;
  account_limit: number;
  revision: string;
  active?: boolean;
  links: MembershipLink[];
}
export interface MigrationOwnerMembership {
  review_token: string;
  discord_user_id: string;
  status: 'active' | 'complimentary' | 'unlinked' | 'inactive' | 'unavailable' | 'held';
  source: 'stripe' | 'saved' | 'legacy';
  tier_id: string | null;
  tier_name: string | null;
  account_limit: number | null;
  allowed_slots: number[];
  message: string;
  existing_member?: {
    access_mode: 'subscription' | 'complimentary';
    active: boolean;
    held: boolean;
    account_limit: number;
    tier_id: string;
  } | null;
  occupied_slots?: Array<{ slot: number; emby_user_id?: string; jellyfin_user_id?: string }>;
  billing_changes?: {
    customer_links: Array<{ customer_id: string; name: string | null; email: string | null }>;
    price_mappings: Array<{
      price_id: string;
      price_name: string | null;
      tier_id: string;
      tier_name: string;
    }>;
  };
}
export interface MigrationBillingInventory {
  customers: Array<{
    id: string;
    name: string | null;
    email: string | null;
    linked_discord_id: string | null;
    linked_username: string | null;
    suggested: boolean;
    /** Optional during rolling updates; Stripe status does not verify paid access. */
    subscription_count?: number;
    subscription_statuses?: string[];
    prices: Array<{ price_id: string; name: string; tier_id: string | null }>;
  }>;
  tiers: Array<{ id: string; name: string; account_limit: number }>;
  next_cursor: string | null;
  last_sync: string | null;
  available: boolean;
  message: string;
}
export interface MigrationBillingSelection {
  customer_ids: string[];
  price_tiers: Array<{ price_id: string; tier_id: string }>;
}
export interface MigrationAccountReview {
  source_user_id: string;
  target_user_id: string;
  target_username: string;
  review_token: string;
}
export type RoleSection = 'policy' | 'configuration' | 'display';
export interface RoleParameters {
  policy: Record<string, unknown>;
  configuration: Record<string, unknown>;
  display: Record<string, unknown> | null;
}
export interface AccountRole {
  id: string;
  name: string;
  revision: string;
  server_url: string;
  server_id: string;
  parameters: RoleParameters;
  updated_at: string;
}
export interface RoleAssignment {
  user_id: string;
  username: string;
  role_id: string;
  revision: string;
  applied_revision: string | null;
  applied_sections?: Partial<Record<RoleSection, string>>;
  updated_at: string;
  server_url?: string;
  server_id?: string;
}
export interface Connection {
  connected?: boolean;
  configured?: boolean;
  enabled?: boolean;
  name?: string;
  version?: string;
  error?: string;
}
export type Connections = Record<'emby' | 'jellyfin' | 'discord', Connection>;
export interface ItemIdentitySummary {
  id?: string;
  name?: string;
  type?: string;
  series_name?: string;
  season_number?: number;
  episode_number?: number;
  episode_number_end?: number;
  production_year?: number;
  path?: string;
  provider_ids?: Record<string, string>;
  series_provider_ids?: Record<string, string>;
}
export interface ItemIssue extends ItemIdentitySummary {
  Id?: string;
  Name?: string;
  title?: string;
  Type?: string;
  source?: { Name?: string };
  candidate_ids?: string[];
  candidates?: ItemIdentitySummary[];
  candidate_count?: number;
  method?: string;
  reason?: string;
  reason_codes?: string[];
  path_resolution?: string;
}
export interface DestinationCatalogMetadata {
  id: string;
  items: number;
  keys: number;
  bytes: number;
  server_version?: string;
  backup_engine_version?: string;
  backup_created_at: string;
  imported_at: string;
  import_elapsed_ms: number;
  expires_at: string;
}
export interface JobResult {
  source_user_id?: string;
  can_resend?: boolean;
  can_continue?: boolean;
  history_only?: boolean;
  migration_outcome?: {
    version: 1;
    execution: 'verified' | 'needs_review';
    separate_delivery?: true;
    unresolved_source_history: number;
  };
  destination_catalog?: DestinationCatalogMetadata;
  timing?: {
    elapsed_ms: number;
    phase_ms: Record<string, number>;
    checkpoints?: { count: number; total_duration_ms: number; max_duration_ms: number };
  };
  source_catalog?: { captured_at: string; items: number };
  source_snapshot?: SourceSnapshotMetadata;
  username?: string;
  source_username?: string;
  source_played?: number;
  source_favorites?: number;
  cloned_from_user_id?: string;
  cloned_from_username?: string;
  mapping_id?: string;
  role_id?: string;
  role_name?: string;
  role_sections?: RoleSection[];
  warnings?: string[];
  data?: MigrationDetails;
  status: string;
  created?: boolean;
  matched?: number;
  applied?: number;
  already_played?: number;
  unmatched?: number;
  ambiguous?: number;
  unmatched_items?: ItemIssue[];
  ambiguous_items?: ItemIssue[];
  discord_delivery?: string | { status?: string };
  delivery_issue?: import('../../server/bot-messages').DiscordDeliveryIssue;
  delivery_error?: string;
  error?: string;
}
export interface MigrationDetails {
  write_metrics?: {
    attempts: number;
    succeeded: number;
    failed: number;
    cumulative_ms: number;
    max_ms: number;
    peak_in_flight: number;
  };
  failed_updates?: Array<{ target_id: string; item_type: string; error: string }>;
  verification?: {
    checked: number;
    verified: number;
    preserved_newer: number;
    missing: number;
    mismatched: number;
    unsupported_fields: number;
  };
  items_updated: number;
  favorites: number;
  resume_positions: number;
  play_counts: number;
  last_played_dates: number;
  ratings: number;
  preferences: string[];
  avatar: boolean;
  playlists_created: number;
  playlists_existing: number;
  playlist_items_added: number;
  playlist_items_skipped: number;
  playlist_duplicates_skipped: number;
  failed_items: number;
  history_dates_missing: number;
  warnings: string[];
}
export interface JobProgress {
  processed?: number;
  completed?: number;
  current?: number;
  total?: number;
  current_user?: string;
  phase?:
    | 'reading_source'
    | 'preparing_account'
    | 'indexing_target'
    | 'reading_target'
    | 'matching'
    | 'transferring_history'
    | 'verifying_history'
    | 'transferring_playlists'
    | 'delivering_credentials';
  items_processed?: number;
  items_total?: number;
  items_updated?: number;
  catalog_pages?: number;
  catalog_items?: number;
  catalog_elapsed_ms?: number;
  catalog_last_page_ms?: number;
  catalog_cache_hit?: boolean;
}
export type MigrationScope = 'played_favorites' | 'watched_only';
/** Older recorded jobs and approvals retain their original transfer scope. */
export type HistoricalMigrationScope = MigrationScope | 'complete';
/** Complete describes database capture contents, not the fields a migration imports. */
export type SnapshotCaptureScope = 'complete' | 'watched_only';
export interface SourceSnapshotMetadata {
  source_type?: 'sqlite_online_backup' | 'file_copy' | 'plugin_backup';
  backup_created_at?: string;
  backup_fingerprint?: string;
  plugin_version?: string;
  orphan_identity_version?: 1;
  diagnostics?: {
    unsupported_state_items: number;
    invalid_resume_positions: number;
    invalid_display_names: number;
    orphan_state_items?: number;
    recovered_orphan_state_items?: number;
  };
  schema?: string;
  id: string;
  source_server_url: string;
  source_server_id: string;
  source_server_version?: string;
  source_user_id: string;
  source_username: string;
  scope: SnapshotCaptureScope;
  started_at: string;
  finished_at: string;
  expires_at: string;
  items: number;
  playlists: number;
  playlist_entries: number;
  bytes: number;
  avatar: boolean;
}
export interface ImportScheduleConfig {
  enabled: boolean;
  hour: number;
  minute: number;
  time_zone: string;
  revision: string;
}
export interface DestinationCatalogConfig extends ImportScheduleConfig {
  /** Missing on older servers; creating server backups is always opt-in. */
  create_backup?: boolean;
}
export interface DestinationBackupCreation {
  /** Required for recovery writes on current servers; absent on older status responses. */
  attempt_id?: string;
  phase: 'creating' | 'waiting' | 'uncertain';
  started_at: string;
  deadline_at: string;
}
export interface JellyfinBackupRetentionConfig {
  enabled: boolean;
  keep: number;
  revision: string;
}
export interface JellyfinBackupCleanupStatus {
  config: JellyfinBackupRetentionConfig;
  supported: boolean;
  running: boolean;
  owned_backups: number;
  last_run_at: string | null;
  last_outcome: 'succeeded' | 'failed' | 'interrupted' | null;
  last_deleted: number;
  error: string | null;
}
export type ImportOutcome = 'running' | 'succeeded' | 'failed' | 'interrupted' | null;
export interface ImportWorkflowStatus {
  running: boolean;
  last_attempt_at: string | null;
  last_finished_at?: string | null;
  last_outcome?: ImportOutcome;
  next_run_at?: string | null;
  last_error: string | null;
}
export interface SourceSnapshotConfig extends ImportScheduleConfig {
  scope: SnapshotCaptureScope;
}
export type DestinationCatalogStage =
  | 'validating_backup'
  | 'reading_items'
  | 'reading_providers'
  | 'enriching'
  | 'indexing'
  | 'fingerprinting'
  | 'encrypting'
  | 'validating_catalog';
export interface DestinationCatalogDiagnostic {
  stage: DestinationCatalogStage;
  started_at: string;
  updated_at: string;
  source_rows: number;
  provider_rows: number;
  items: number;
  keys: number;
  bytes: number;
}
export type DestinationCatalogErrorCode =
  | 'backup_missing'
  | 'backup_expired'
  | 'backup_future'
  | 'version_unsupported'
  | 'version_mismatch'
  | 'backup_invalid'
  | 'backup_changed'
  | 'storage_error'
  | 'timeout'
  | 'interrupted'
  | 'canceled'
  | 'worker_failed';
export interface DestinationCatalogStatus extends ImportWorkflowStatus {
  config: DestinationCatalogConfig;
  usable?: boolean;
  configured: boolean;
  available: boolean;
  record: DestinationCatalogMetadata | null;
  diagnostic?: DestinationCatalogDiagnostic | null;
  error_code?: DestinationCatalogErrorCode | null;
  backup_creation?: DestinationBackupCreation | null;
  /** Missing until both services support scoped native-backup retention. */
  backup_cleanup?: JellyfinBackupCleanupStatus;
}
export interface SourceSnapshotStatus extends ImportWorkflowStatus {
  configured?: boolean;
  available?: boolean;
  history_source_known?: boolean;
  capture_method?: 'sqlite_online_backup' | 'file_copy' | 'plugin_backup';
  config: SourceSnapshotConfig;
  running: boolean;
  last_attempt_at: string | null;
  last_finished_at: string | null;
  last_error: string | null;
  users_total: number;
  users_processed: number;
  users_succeeded: number;
  users_failed: number;
  snapshots: number;
  encrypted_bytes: number;
  records: SourceSnapshotMetadata[];
}
export interface Job {
  migration_actions?: import('../../server/job-outcome').MigrationActions;
  credential_availability?: { available: number; claimed_elsewhere: number };
  outcome_status?: string;
  outcome_label?: string;
  preview_timing?: {
    preview_id: string;
    started_at: string;
    finished_at: string;
    elapsed_ms: number;
    user_count: number;
  };
  workflow_elapsed_ms?: number;
  destination_catalog_id?: string;
  elapsed_ms?: number;
  queue_ms?: number;
  id: string;
  kind: string;
  status: string;
  created_at: string;
  started_at?: string;
  finished_at?: string;
  updated_at?: string;
  results?: JobResult[];
  error?: string;
  progress?: number | JobProgress;
  migration_scope?: HistoricalMigrationScope;
  cancel_requested?: boolean;
}
export interface ActivityFilter {
  query: string;
  status: string;
  page: number;
  pageSize: number;
}
export interface ActivityResults {
  jobs: Job[];
  total: number;
  overall: number;
  active: number;
}
export interface LiveOperations {
  cutover?: { pending: boolean; revision: number };
  active: Job[];
  active_count: number;
  recent: Job[];
  total: number;
  revision: string;
}
export interface Overview {
  counts: { emby_users?: number; jellyfin_users?: number; jobs?: number };
  connections: Connections;
  recent_jobs: Job[];
  pending_subscriptions?: number;
  inbox?: Array<{
    id: string;
    title: string;
    detail?: string;
    attention: boolean;
    next_run_at?: string | null;
    last_successful_at?: string | null;
    repair?:
      | 'emby_history'
      | 'jellyfin_history'
      | 'stripe'
      | 'identity'
      | 'discord'
      | 'events'
      | 'account_recovery';
    job_id?: string;
  }>;
  backup_verification?: { verified_at: string; encrypted_records: number } | null;
}
export interface PreviewUser {
  suggested_owner?: { id: string; username: string; slot: number };
  membership_slot?: number;
  owner_basis?: 'mapping' | 'approved' | 'numbered_suggestion';
  owner_search?: string;
  history_only?: boolean;
  target_user_id?: string | null;
  source_snapshot?: SourceSnapshotMetadata;
  source_user_id: string;
  username: string;
  source_username?: string;
  mapping_id?: string | null;
  mapping_revision?: string | null;
  discord_user_id?: string | null;
  discord_username?: string | null;
  warnings?: string[];
  target_exists: boolean;
  history_deferred?: boolean;
  stats: {
    source_played?: number;
    matched?: number;
    unmatched?: number;
    ambiguous?: number;
    already_played?: number;
    source_items?: number;
    source_favorites?: number;
    source_resume?: number;
    source_playlists?: number;
  } | null;
  unmatched?: ItemIssue[];
  ambiguous?: ItemIssue[];
}
export interface ReviewedHistoryTarget {
  target_user_id: string;
  target_username: string;
  server_id: string;
  administrator: boolean;
  template: boolean;
  template_user_id: string;
}
export interface Preview {
  follow_up_job_id?: string;
  source_server_id?: string;
  destination_server_id?: string;
  history_only_targets?: Record<string, ReviewedHistoryTarget>;
  users: PreviewUser[];
  migration_scope?: HistoricalMigrationScope;
  source_snapshot_ids?: Record<string, string>;
}
export interface PreviewTask {
  started_at?: string;
  finished_at?: string;
  elapsed_ms?: number;
  id: string;
  status: 'running' | 'ready' | 'failed';
  progress: { processed: number; total: number };
  preview?: Preview;
  error?: string;
}
export function subscriptionSource(source?: string): string {
  switch (source) {
    case 'mee6_roles':
    case 'discord_role':
    case 'role_reconciliation':
      return 'Discord roles';
    case 'mee6_message':
      return 'MEE6 announcement';
    case 'stripe':
      return 'Stripe';
    default:
      return 'Discord';
  }
}
export interface SubscriptionEvent {
  id: string;
  role_review_action?: 'member' | 'refresh';
  stripe_price_review_required?: true;
  stripe_price_review_accepted?: true;
  username?: string;
  discord_user_id?: string;
  action: string;
  status: string;
  created_at: string;
  source?: string;
  detail?: string;
  tier_id?: string;
  account_limit?: number;
  error?: string;
  result?: string;
  job_id?: string;
  report_cleared?: boolean;
}
export function roleReviewAction(event: SubscriptionEvent) {
  if (event.job_id) return 'operation';
  if (event.role_review_action) return event.role_review_action;
  // Earlier role events carry no structured repair action.
  if (event.error?.includes('Emby')) return 'migration';
  if (event.discord_user_id && event.username && !event.error?.includes('Refresh')) return 'member';
  return 'refresh';
}
export interface HistoryCleanupResult {
  removed_ids: string[];
  skipped: { id: string; reason: string }[];
}
export interface ActivityRetentionStatus {
  retention_days: number;
  interval_seconds: 60;
  batch_limit: 100;
  last_run_at: string | null;
  last_removed: number;
  last_kept: number;
  error: string | null;
}
export interface Recovery {
  username: string;
  eligible: boolean;
  reason: string;
  target_user_id?: string;
}
export interface Credential {
  username: string;
  password: string;
  server_url?: string;
  message?: string;
}
export interface Settings {
  field_revisions?: Record<string, string>;
  emby_url: string;
  emby_api_key_set: boolean;
  jellyfin_url: string;
  jellyfin_api_key_set: boolean;
  jellyfin_auth_managed: boolean;
  jellyfin_public_url: string;
  template_user_id: string;
  default_role_id?: string;
  password_length?: number;
  password_exclude_ambiguous?: boolean;
  credential_message_template?: string;
  bot_message_templates?: import('../../server/bot-messages').BotMessageTemplates;
  bot_message_retention_days?: number;
  subscription_message_patterns?: import('../../server/subscription-messages').SubscriptionMessagePattern[];
  account_name_primary?: string;
  account_name_additional?: string;
  account_name_aliases?: string[];
  path_mappings: { source: string; target: string }[];
  discord_enabled: boolean;
  discord_bot_token_set: boolean;
  discord_guild_id: string;
  discord_admin_role_id: string;
  discord_member_role_id: string;
  discord_application_id: string;
  discord_subscription_channel_id: string;
  discord_subscription_bot_id: string;
  discord_message_events: boolean;
  discord_role_events: boolean;
  discord_emby_role_id?: string;
  discord_jellyfin_role_id?: string;
  discord_auto_role_sync?: boolean;
  discord_emby_only_role?: boolean;
  auto_provision: boolean;
  auto_create_new_subscribers?: boolean;
  new_subscriber_source?: import('../../server/types').Settings['new_subscriber_source'];
  onboarding_roles?: OnboardingRoles;
  auto_disable: boolean;
  disable_on_cancel: boolean;
  membership_tiers?: MembershipTier[];
  bot_invite_url: string;
  bot_organization_invite_url?: string;
}
export interface ApiOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  body?: unknown;
  signal?: AbortSignal;
  keepalive?: boolean;
}
export class ApiResponseError extends Error {
  constructor(
    message: string,
    readonly status: number,
    cause: unknown,
  ) {
    super(message, { cause });
  }
}
export type Api = <T>(path: string, options?: ApiOptions) => Promise<T>;
export type Notify = (message: string, error?: boolean) => void;
export const activeJob = (job: Job) => ['queued', 'running'].includes(job.status);
/** Unknown statuses stay protected until the application explicitly supports their lifecycle. */
export const finishedJob = (job: Pick<Job, 'status'>) =>
  ['completed', 'partial', 'failed', 'interrupted', 'cancelled', 'canceled'].includes(job.status);
export const num = (value?: number) => Number(value || 0).toLocaleString();
export const date = (value?: string) => {
  if (!value) return '—';
  const result = new Date(value);
  return Number.isNaN(result.getTime())
    ? '—'
    : result.toLocaleString(undefined, {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      });
};
export const safeUrl = (value?: string) => {
  try {
    const url = new URL(value || '');
    return ['https:', 'http:'].includes(url.protocol) ? url.href : '';
  } catch {
    return '';
  }
};

export interface DirectoryAccount {
  id: string;
  name: string;
  disabled: boolean;
  protected: boolean;
  profile?: {
    family: boolean;
    owner_name: string;
    notes: string;
    revision: string;
  } | null;
}
export interface DirectoryUser {
  id: string;
  emby: DirectoryAccount[];
  jellyfin: DirectoryAccount[];
  discord_user_id: string | null;
  discord_username: string | null;
  access_mode: 'subscription' | 'complimentary' | 'standalone' | 'unlinked';
  account_limit: number | null;
  protected: boolean;
  family?: boolean;
  requires_review?: boolean;
}
export type WorkflowAction =
  | 'create_account'
  | 'migrate'
  | 'migrate_saved'
  | 'account_roles'
  | 'account_mappings'
  | 'discord_roles'
  | 'identity_review'
  | 'account_access_emby'
  | 'account_access_jellyfin';
export interface WorkflowBlocker {
  code: string;
  message: string;
  route: { page: 'settings' | 'roles'; tab?: string; subtab?: string };
}
export interface WorkflowReadinessSnapshot {
  checked_at: string;
  actions: Record<
    WorkflowAction,
    { ready: boolean; blockers: WorkflowBlocker[]; warnings: string[] }
  >;
  sources: Record<'emby' | 'jellyfin', { configured: boolean; available: boolean }>;
}
export interface DiscordTagRole {
  id: string;
  name: string;
  manageable: boolean;
}
export interface DiscordTagPreview {
  token: string;
  changes: Array<{ discord_user_id: string; username: string; add: string[]; remove: string[] }>;
  unchanged: number;
  unlinked: number;
  unavailable?: number;
}
