import { createHash } from 'node:crypto';
import { discordAuthority } from './discord-authority.js';
import { ServiceError } from './errors.js';
import { lifecycleRoster, type AccountLifecycle } from './household-lifecycle.js';
import { nameKey } from './identity.js';
import type { IdentityDiscordMember } from './identity-review-types.js';
import { abortable, type MediaKind, type MediaUser } from './media.js';
import { eligibleSlot } from './migration-entitlement.js';
import {
  discordUsernameIndex,
  establishedMember,
  matchOwner,
  migrationUsername,
} from './migration-owners.js';
import { validateUsername, type Service } from './service.js';
import { sameReviewSettings } from './settings.js';
import type { Settings } from './types.js';
import { validateExistingMappingUsername } from './user-mappings.js';

export interface MigrationPlanRow {
  source_user_id: string;
  source_username: string;
  username: string;
  target_user_id: string | null;
  mapping_revision: string | null;
  history_only: boolean;
  cut_over?: true;
  owner: { id: string; username: string | null; slot: number; joined_at?: string } | null;
  owner_required?: true;
  basis:
    | 'confirmed'
    | 'jellyfin'
    | 'discord'
    | 'numbered'
    | 'normalized'
    | 'nickname'
    | 'display'
    | 'none';
  confidence: 'high' | 'exception' | 'blocked';
  reason?: string;
  decision: 'pending' | 'accepted' | 'skipped';
  without_owner?: boolean;
  job_id?: string;
  revision: string;
}

export interface MigrationPlan {
  revision: string;
  source_server_id: string;
  destination_server_id: string;
  rows: MigrationPlanRow[];
}

export interface MigrationPlanChange {
  source_user_id: string;
  revision: string;
  decision: MigrationPlanRow['decision'];
  without_owner?: boolean;
  /** Set by the server after admission. Never accept a job ID from a browser. */
  job_id?: string;
}

type Owner = NonNullable<MigrationPlanRow['owner']>;
type Row = Omit<MigrationPlanRow, 'revision' | 'decision'>;
const digest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('base64url');
const stale = () =>
  new ServiceError('This migration plan changed. Reload it to see the current accounts.');
const scopeOf = (source: string, target: string, settings: Settings) =>
  digest([source, target, settings.discord_guild_id]);
function planPolicy(service: Service, settings: Settings) {
  return digest([
    discordAuthority(settings),
    settings.discord_enabled,
    settings.template_user_id,
    settings.default_role_id,
    settings.default_role_id
      ? service.roles.get(settings.default_role_id, settings)?.revision
      : null,
    settings.account_name_primary,
    settings.account_name_additional,
    settings.account_name_aliases,
    settings.path_mappings,
    settings.new_subscriber_source,
    settings.membership_tiers,
  ]);
}

// Bracket each roster with authenticated identity evidence. No per-account,
// catalog, playlist, watch-history or backup reads are needed for discovery.
async function mediaRoster(
  service: Service,
  settings: Settings,
  kind: MediaKind,
  signal: AbortSignal,
) {
  const client = service.client(settings, kind);
  try {
    const { Id } = await abortable(client.systemInfo({ signal }), signal);
    service.store.assertMediaIdentity(kind, settings, Id);
    const users = await abortable(client.users(), signal);
    const current = await abortable(client.systemInfo({ signal }), signal);
    service.store.assertMediaIdentity(kind, settings, current.Id);
    if (typeof Id !== 'string' || !Id || Id !== current.Id) throw stale();
    return { id: Id, users };
  } finally {
    await client.close();
  }
}
async function discordRoster(service: Service, settings: Settings, signal: AbortSignal) {
  const bot = service.bot;
  const current = () =>
    bot === service.bot && (!bot?.authority || bot.authority() === discordAuthority(settings));
  if (!settings.discord_enabled || !bot?.listIdentityMembers || !current()) return [];
  const stop = AbortSignal.any([signal, AbortSignal.timeout(6000)]);
  const roster = await abortable(
    Promise.resolve().then(() => bot.listIdentityMembers!()),
    stop,
  ).catch(() => null);
  if (!roster?.complete || !current()) return [];
  return roster.members.filter((member) => /^[0-9]{5,22}$/.test(member.id) && !!member.username);
}

// null records a collision. A duplicate must never silently pick a winner.
function index<T>(items: T[], key: (item: T) => string | undefined) {
  const result = new Map<string, T | null>();
  for (const item of items) {
    const value = key(item);
    if (value) result.set(value, result.has(value) ? null : item);
  }
  return result;
}

const normalized = (name: string) => nameKey(name.normalize('NFKC')).replace(/[^\p{L}\p{N}]/gu, '');
function proposals(service: Service, settings: Settings, members: IdentityDiscordMember[]) {
  const usernames = discordUsernameIndex(members);
  const hints = new Map<
    string,
    { member: IdentityDiscordMember; basis: 'normalized' | 'nickname' | 'display' } | null
  >();
  for (const basis of ['normalized', 'nickname', 'display'] as const) {
    for (const member of members) {
      const value =
        basis === 'normalized'
          ? member.username
          : basis === 'nickname'
            ? member.nickname
            : member.display_name;
      const key = value && normalized(value);
      if (!key) continue;
      if (!hints.has(key)) hints.set(key, { member, basis });
      else if (hints.get(key)?.member.id !== member.id) hints.set(key, null);
    }
  }
  return (name: string): Pick<Row, 'owner' | 'basis' | 'confidence' | 'reason'> | undefined => {
    const owner = matchOwner(name, usernames, settings);
    if (owner) {
      const member = usernames.get(nameKey(owner.username))![0]!;
      if (owner.slot > 1 && !eligibleSlot(service, settings, member, owner.slot)) {
        const covered =
          [2, 1].find(
            (slot) => slot < owner.slot && eligibleSlot(service, settings, member, slot),
          ) ?? 0;
        return {
          owner: null,
          basis: 'none',
          confidence: 'exception',
          reason: `@${owner.username} has ${covered} covered account${covered === 1 ? '' : 's'}. Edit to choose another owner.`,
        };
      }
      return { owner, basis: owner.slot === 1 ? 'discord' : 'numbered', confidence: 'high' };
    }
    const hint = hints.get(normalized(name));
    if (hint) {
      const { id, username, joined_at } = hint.member;
      return {
        owner: { id, username, slot: 1, ...(joined_at ? { joined_at } : {}) },
        basis: hint.basis,
        confidence: 'exception',
      };
    }
  };
}

function buildRows(
  service: Service,
  settings: Settings,
  emby: { id: string; users: MediaUser[] },
  jellyfin: { id: string; users: MediaUser[] },
  members: IdentityDiscordMember[],
  initial?: ReadonlyMap<string, string>,
) {
  const { store } = service;
  const targets = index(jellyfin.users, (u) => u.Id);
  const names = index(jellyfin.users, (u) => u.Name && nameKey(u.Name));
  const sources = index(emby.users, (u) => u.Id);
  const membersById = index(members, (m) => m.id);
  const propose = proposals(service, settings, members);
  const ownerships = service.mediaOwnerships.list(settings, {
    emby: emby.id,
    jellyfin: jellyfin.id,
  });
  const approved = index(ownerships, (a) => a.kind + ':' + a.account_id);
  const slotKey = (id: string, slot: number) => id + ':' + slot;
  const occupied = index(ownerships, (a) => a.kind + ':' + slotKey(a.discord_user_id, a.slot));
  const links = store.links();
  const targetLinks = index(links, (l) => l.remote_id);
  const slotLinks = index(links, (l) => slotKey(l.discord_user_id, l.membership_slot));
  const mappings = service.mappings.list(settings);
  const bySource = index(mappings, (m) => m.source_user_id);
  const byTarget = index(mappings, (m) => m.target_user_id ?? undefined);
  const byName = index(mappings, (m) => nameKey(m.target_username));
  const bySlot = index(mappings, (m) =>
    m.discord_user_id ? slotKey(m.discord_user_id, m.membership_slot ?? 1) : undefined,
  );
  const slotAvailable = (row: Row, owner: Owner) => {
    const key = slotKey(owner.id, owner.slot);
    return (
      (!bySlot.has(key) || bySlot.get(key)?.source_user_id === row.source_user_id) &&
      (!occupied.has('emby:' + key) ||
        occupied.get('emby:' + key)?.account_id === row.source_user_id) &&
      (!occupied.has('jellyfin:' + key) ||
        occupied.get('jellyfin:' + key)?.account_id === row.target_user_id) &&
      (!slotLinks.has(key) || slotLinks.get(key)?.remote_id === row.target_user_id)
    );
  };
  const local = store.db.prepare('SELECT status FROM accounts WHERE name_key=?');
  const rows: Row[] = [];
  for (const source of emby.users) {
    const id = source.Id;
    if (!sources.has(id)) continue;
    const unique = sources.get(id);
    sources.delete(id);
    const mapping = bySource.get(id);
    const name =
      mapping?.target_username ??
      migrationUsername(source.Name, source.Name && names.get(nameKey(source.Name))?.Name);
    const row: Row = {
      source_user_id: id,
      source_username: source.Name,
      username: name,
      target_user_id: mapping?.target_user_id ?? null,
      mapping_revision: mapping?.revision ?? null,
      history_only: false,
      owner: null,
      basis: 'none',
      confidence: 'exception',
    };
    rows.push(row);
    try {
      if (!unique || id.length > 128 || ['__proto__', 'constructor', 'prototype'].includes(id))
        throw new ServiceError('Resolve the duplicate or invalid Emby account ID.');
      if (mapping === null) throw new ServiceError('Resolve conflicting approved Emby mappings.');
      const registered = approved.get('emby:' + id);
      if (
        (mapping && mapping.source_username !== source.Name) ||
        (registered && registered.username !== source.Name)
      )
        throw new ServiceError(
          'Update the renamed Emby account in its saved mapping or owner link.',
        );
      if (mapping?.target_user_id) validateExistingMappingUsername(name);
      else validateUsername(name);
      const target = mapping?.target_user_id
        ? targets.get(mapping.target_user_id)
        : names.get(nameKey(name));
      if (
        target === null ||
        (target && (!target.Id || targets.get(target.Id) !== target || target.Name !== name))
      )
        throw new ServiceError('Edit this match to choose the exact Jellyfin account.');
      if (mapping && (mapping.target_user_id ?? null) !== (target?.Id ?? null))
        throw new ServiceError('The mapped Jellyfin account changed. Update its mapping.');
      row.target_user_id = target?.Id ?? null;
      if (
        (target && byTarget.has(target.Id) && byTarget.get(target.Id) !== mapping) ||
        (byName.has(nameKey(name)) && byName.get(nameKey(name)) !== mapping)
      )
        throw new ServiceError('Another Emby account is mapped to this destination.');
      if (
        target &&
        (target.Policy?.IsDisabled !== false || typeof target.Policy?.IsAdministrator !== 'boolean')
      )
        throw new ServiceError(
          'The Jellyfin account is disabled or its permissions are unavailable.',
        );
      if (['uncertain', 'provisioning'].includes(String(local.get(nameKey(name))?.status)))
        throw new ServiceError('Finish account recovery in Activity first.');
      if (
        target &&
        (target.Policy?.IsAdministrator === true || target.Id === settings.template_user_id)
      ) {
        row.history_only = true;
        row.basis = mapping ? 'confirmed' : 'jellyfin';
        row.reason = 'Protected account. Merge history only.';
        continue;
      }
      const registeredTarget = target ? approved.get('jellyfin:' + target.Id) : null;
      const link = target ? targetLinks.get(target.Id) : null;
      if (
        (registeredTarget && registeredTarget.username !== name) ||
        (link && link.username !== name)
      )
        throw new ServiceError('Review the renamed Jellyfin account in its owner links.');
      const ownerId = mapping?.discord_user_id ?? registered?.discord_user_id;
      if (ownerId || registeredTarget || link) row.owner_required = true;
      const slot = mapping?.discord_user_id
        ? (mapping.membership_slot ?? 1)
        : (registered?.slot ?? 1);
      if (ownerId) {
        if (registered && (ownerId !== registered.discord_user_id || slot !== registered.slot))
          throw new ServiceError('The approved mapping and Emby owner disagree.');
        row.owner = {
          id: ownerId,
          username: membersById.get(ownerId)?.username ?? mapping?.discord_username ?? null,
          slot,
        };
        row.basis = 'confirmed';
        row.confidence = 'high';
        if (!membersById.get(ownerId)) {
          row.confidence = 'exception';
          row.reason = 'The confirmed owner is missing from the Discord roster.';
        }
      } else if (mapping) {
        row.basis = 'confirmed';
        row.confidence = 'high';
      } else {
        const suggestion = propose(source.Name);
        if (suggestion?.confidence === 'high' || (!target && suggestion))
          Object.assign(row, suggestion);
        else if (target) {
          row.basis = 'jellyfin';
          row.confidence = 'high';
        }
      }
      if (
        row.owner &&
        (!slotAvailable(row, row.owner) ||
          service.discordAuthorityState(row.owner.id, settings) !== 'current')
      ) {
        if (ownerId) throw new ServiceError('Review the approved owner and account slot.');
        row.owner = null;
        row.basis = target ? 'jellyfin' : 'none';
        row.confidence = target ? 'high' : 'exception';
      }
      if (
        (registeredTarget &&
          (registeredTarget.discord_user_id !== row.owner?.id ||
            registeredTarget.slot !== row.owner.slot)) ||
        (link &&
          (link.discord_user_id !== row.owner?.id || link.membership_slot !== row.owner.slot))
      )
        throw new ServiceError('Review the existing Jellyfin owner before merging this account.');
      if (!target && row.owner && row.basis !== 'numbered') {
        const member = membersById.get(row.owner.id);
        if (member && !eligibleSlot(service, settings, member, row.owner.slot)) {
          row.confidence = row.owner_required ? 'blocked' : 'exception';
          row.reason = 'Review this owner’s access before creating a Jellyfin account.';
        }
      }
      if (!ownerId && row.owner && row.confidence === 'high') {
        const member = membersById.get(row.owner.id);
        if (!member || !establishedMember(member, initial)) {
          row.confidence = 'exception';
          row.reason = 'Recently joined Discord. Confirm this Emby owner.';
        }
      }
    } catch (error) {
      if (!(error instanceof ServiceError)) throw error;
      row.confidence = 'blocked';
      row.reason = error.message;
    }
  }
  const eligible = rows.filter((r) => r.confidence !== 'blocked');
  const destinations = index(eligible, (r) => nameKey(r.username));
  const claims = index(
    eligible.filter((r) => r.confidence === 'high'),
    (r) => (r.owner ? slotKey(r.owner.id, r.owner.slot) : undefined),
  );
  for (const row of eligible) {
    if (destinations.get(nameKey(row.username)) === null) {
      row.confidence = 'blocked';
      row.reason = 'Choose a different destination for each Emby account.';
    } else if (row.owner && claims.get(slotKey(row.owner.id, row.owner.slot)) === null) {
      row.confidence = 'exception';
      row.reason = 'Choose which account belongs in this Discord slot.';
    }
  }
  return rows;
}

// Keep decisions separately from the latest roster. A temporary omission or a
// Discord outage cannot erase a decision or attach it to a replacement account.
type Choice = Omit<MigrationPlanChange, 'revision'> & {
  binding: string;
  generation: number;
  owner?: string;
};
interface StoredPlan {
  scope: string;
  policy: string;
  plan: MigrationPlan;
  choices: Choice[];
  initial_members?: [string, string][];
}
export function initialMigrationMembers(
  service: Service,
  settings: Settings,
  source: string,
  destination: string,
) {
  if (
    !settings.discord_enabled ||
    !service.store.db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='migration_plans'")
      .get()
  )
    return;
  const saved = read(service, scopeOf(source, destination, settings))?.data.initial_members;
  return saved ? new Map(saved) : undefined;
}
function read(service: Service, scope: string) {
  const { store } = service;
  const record = store.db.prepare('SELECT encrypted FROM migration_plans WHERE scope=?').get(scope);
  if (!record) return;
  const bytes = record.encrypted as Uint8Array;
  const data = store.decrypt<StoredPlan>(bytes);
  if (data.scope !== scope) throw stale();
  return { data, bytes };
}
// One compare-and-swap also works inside saveQueuedJob's transaction. A failed
// admission must roll back its receipt, ownership changes and plan decisions together.
function write(service: Service, data: StoredPlan, previous?: Uint8Array) {
  const { store } = service;
  const encrypted = store.encrypt(data);
  const result = previous
    ? store.db
        .prepare('UPDATE migration_plans SET encrypted=? WHERE scope=? AND encrypted=?')
        .run(encrypted, data.scope, previous)
    : store.db
        .prepare('INSERT OR IGNORE INTO migration_plans(scope,encrypted) VALUES (?,?)')
        .run(data.scope, encrypted);
  if (result.changes !== 1) throw stale();
}

function binding(row: Row) {
  return digest([
    row.source_user_id,
    row.source_username,
    row.username,
    row.target_user_id,
    row.mapping_revision,
    row.history_only,
    !!row.owner_required,
    row.owner?.id,
    row.owner?.username,
    row.owner?.slot,
    row.basis,
  ]);
}

// A suggestion becomes confirmed when the job is admitted. The label and
// username may change, but the approved Discord ID and slot must still match.
function ownerKey(row: Row) {
  return row.owner ? digest([row.owner.id, row.owner.slot]) : undefined;
}

function applyChoice(
  row: Row,
  choice: Choice | undefined,
  record: AccountLifecycle | undefined,
  destination: string,
  disabled:boolean,
  exists: (job: string) => boolean,
): MigrationPlanRow {
  const result: MigrationPlanRow = { ...row, decision: 'pending', revision: '' };
  const same = choice?.binding === binding(row);
  const lifecycle = record?.source.username === row.source_username ? record : undefined;
  const job = lifecycle?.state === 'migrating' ? choice?.job_id : lifecycle?.last_job_id;
  if (job && exists(job)) result.job_id = job;
  const sameOwner = choice?.owner === (row.basis === 'confirmed' ? ownerKey(row) : undefined);
  const cutover=lifecycle?.cutover;
  if(disabled && lifecycle && !lifecycle.pendingCutover && lifecycle.state==='cut_over' && cutover?.phase==='disabled'
    && row.confidence!=='blocked' && lifecycle.last_synced_at && lifecycle.last_outcome==='completed'
    && cutover.job_id===lifecycle.last_job_id && cutover.job_id===lifecycle.verified_job_id
    && cutover.target_server_id===destination && lifecycle.target_server_id===destination
    && cutover.target_id===row.target_user_id && lifecycle.target_id===row.target_user_id
    && cutover.target_username===row.username && lifecycle.target_username===row.username
    && cutover.owner===(row.basis==='confirmed'?row.owner?.id:undefined)
    && cutover.slot===(row.basis==='confirmed'?row.owner?.slot:undefined)){
    result.decision='accepted';
    result.cut_over=true;
    result.reason=undefined;
  }else if (lifecycle?.pendingCutover || (cutover && cutover.phase !== 'enabled')) {
    result.confidence = 'blocked';
    result.reason = lifecycle?.pendingCutover?'Final sync in progress.':'Review Emby access under Sync & cutover.';
  } else if (lifecycle?.state === 'migrating') {
    if (choice?.decision === 'accepted' && sameOwner) {
      result.decision = 'accepted';
    } else {
      result.confidence = 'blocked';
      result.reason = 'Migration in progress.';
    }
  } else if (lifecycle?.last_outcome && lifecycle.last_outcome !== 'completed') {
    if (result.job_id) {
      result.confidence = 'blocked';
      result.reason = 'Open the operation to review the remaining work.';
    } else if (result.confidence !== 'blocked') {
      result.confidence = 'exception';
      result.reason = 'A previous migration did not finish. Review the account again.';
    }
  } else if (
    (lifecycle?.last_synced_at ||
      lifecycle?.last_outcome === 'completed' ||
      choice?.decision === 'accepted') &&
    (!lifecycle?.last_synced_at ||
      lifecycle.scope !== 'played_favorites' ||
      lifecycle.last_outcome !== 'completed')
  ) {
    if (result.confidence !== 'blocked') {
      result.confidence = 'exception';
      result.reason =
        lifecycle?.scope === 'watched_only'
          ? 'Only played status was synced. Approve a merge to add favorites.'
          : 'The previous merge could not be verified. Review this match again.';
    }
  } else if (
    lifecycle?.last_synced_at &&
    (choice?.decision !== 'accepted' || choice.job_id !== job || sameOwner) &&
    lifecycle.target_server_id === destination &&
    lifecycle.target_id === row.target_user_id &&
    lifecycle.target_username === row.username
  ) {
    // A successful creation gains a target ID and may also gain confirmed
    // ownership. Only exact verified lifecycle evidence can bridge this change.
    result.decision = 'accepted';
  } else if (
    ((choice && !same && choice.decision !== 'pending') || lifecycle?.last_synced_at) &&
    result.confidence !== 'blocked'
  ) {
    result.confidence = 'exception';
    result.reason = 'The account or owner changed. Review this match again.';
  }
  // An owner suggestion arriving after admission has no approval. Never show
  // today's nickname match as the recipient of yesterday's migration.
  if (
    result.decision === 'accepted' &&
    row.basis !== 'confirmed' &&
    (row.owner || (choice?.without_owner && choice.job_id === job))
  ) {
    result.without_owner = true;
    result.owner = null;
    result.basis = row.target_user_id ? 'jellyfin' : 'none';
  }
  if (same && choice.decision === 'skipped' && result.decision === 'pending')
    result.decision = 'skipped';
  return result;
}

function revise(row: MigrationPlanRow, scope: string, policy: string, generation = 0) {
  row.revision = digest([
    scope,
    policy,
    binding(row),
    row.confidence,
    row.reason,
    row.owner?.joined_at,
    row.decision,
    row.job_id,
    !!row.without_owner,
    !!row.cut_over,
    generation,
  ]);
}

function planRevision(scope: string, policy: string, rows: MigrationPlanRow[]) {
  return digest([scope, policy, rows.map((row) => row.revision)]);
}

export async function discoverMigrationPlan(
  service: Service,
  signal?: AbortSignal,
): Promise<MigrationPlan> {
  const { store } = service;
  const settings = store.settings();
  const abort = new AbortController();
  const stop = AbortSignal.any([signal ?? AbortSignal.timeout(90_000), abort.signal]);
  stop.throwIfAborted();
  const [source, target, members] = await Promise.all([
    mediaRoster(service, settings, 'emby', stop),
    mediaRoster(service, settings, 'jellyfin', stop),
    discordRoster(service, settings, stop),
  ]).catch((error) => {
    abort.abort();
    throw error;
  });
  stop.throwIfAborted();
  if (!sameReviewSettings(settings, store.settings())) throw stale();
  const scope = scopeOf(source.id, target.id, settings);
  const policy = planPolicy(service, settings);
  store.db.exec(
    'CREATE TABLE IF NOT EXISTS migration_plans(scope TEXT PRIMARY KEY, encrypted BLOB NOT NULL)',
  );
  const previous = read(service, scope);
  const initial =
    previous?.data.initial_members ??
    (members.length
      ? members
          .filter((member) => establishedMember(member))
          .map((member): [string, string] => [member.id, member.joined_at ?? ''])
      : undefined);
  const choices = previous?.data.choices ?? [];
  const byId = new Map(choices.map((choice) => [choice.source_user_id, choice]));
  const lifecycle = lifecycleRoster(store, source.id);
  const disabled=new Set(source.users.filter(u=>u.Policy?.IsDisabled===true).map(u=>u.Id));
  const retained = store.db.prepare('SELECT 1 FROM job_summaries WHERE id=?');
  const rows = buildRows(
    service,
    settings,
    source,
    target,
    members,
    initial ? new Map(initial) : undefined,
  ).map((row) => {
    const choice = byId.get(row.source_user_id);
    const result = applyChoice(
      row,
      choice,
      lifecycle.get(row.source_user_id),
      target.id,
      disabled.has(row.source_user_id),
      (id) => !!retained.get(id),
    );
    revise(result, scope, policy, choice?.generation);
    return result;
  });
  rows.sort((a, b) => a.source_user_id.localeCompare(b.source_user_id));
  const plan = {
    source_server_id: source.id,
    destination_server_id: target.id,
    rows,
    revision: planRevision(scope, policy, rows),
  };
  if (
    previous?.data.plan.revision !== plan.revision ||
    (initial && !previous?.data.initial_members)
  )
    write(service, { scope, policy, plan, choices, initial_members: initial }, previous?.bytes);
  return plan;
}

export function saveMigrationDecisions(
  service: Service,
  plan: MigrationPlan,
  changes: MigrationPlanChange[],
): MigrationPlan {
  const { store } = service;
  const settings = store.settings();
  store.assertMediaIdentity('emby', settings, plan.source_server_id);
  store.assertMediaIdentity('jellyfin', settings, plan.destination_server_id);
  const scope = scopeOf(plan.source_server_id, plan.destination_server_id, settings);
  const saved = read(service, scope);
  if (!saved || saved.data.policy !== planPolicy(service, settings) || !changes.length)
    throw stale();
  const { data, bytes } = saved;
  const rows = new Map(data.plan.rows.map((row) => [row.source_user_id, row]));
  const choices = new Map(data.choices.map((choice) => [choice.source_user_id, choice]));
  const seen = new Set<string>();
  for (const change of changes) {
    const id = change.source_user_id;
    const row = rows.get(id);
    if (
      !row ||
      seen.has(id) ||
      change.revision !== row.revision ||
      !['accepted', 'skipped', 'pending'].includes(change.decision) ||
      row.decision !== (change.decision === 'pending' ? 'skipped' : 'pending') ||
      (change.decision === 'accepted' && (row.confidence === 'blocked' || !change.job_id)) ||
      (change.decision !== 'accepted' && (change.job_id || change.without_owner)) ||
      (change.without_owner && (!row.owner || row.owner_required || row.basis === 'confirmed'))
    )
      throw stale();
    seen.add(id);
    const choice: Choice = {
      source_user_id: id,
      decision: change.decision,
      binding: binding(row),
      generation: (choices.get(id)?.generation ?? 0) + 1,
      ...(change.job_id ? { job_id: change.job_id } : {}),
      ...(change.decision === 'accepted' && !change.without_owner && row.owner
        ? { owner: ownerKey(row) }
        : {}),
      ...(change.without_owner ? { without_owner: true } : {}),
    };
    choices.set(id, choice);
    row.decision = choice.decision;
    if (choice.job_id) row.job_id = choice.job_id;
    if (choice.without_owner) {
      row.without_owner = true;
      row.owner = null;
      row.basis = row.target_user_id ? 'jellyfin' : 'none';
    }
    revise(row, scope, data.policy, choice.generation);
  }
  data.choices = [...choices.values()];
  data.plan.revision = planRevision(scope, data.policy, data.plan.rows);
  write(service, data, bytes);
  return data.plan;
}
