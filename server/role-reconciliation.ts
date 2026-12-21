import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { reviewSettings } from './settings.js';
import { ServiceError } from './errors.js';
import { discordAuthority } from './discord-authority.js';
import { onboardingRoleScope } from './onboarding-role-settings.js';
import { onboardingRoleChange, selectedPaidTier } from './role-onboarding.js';
import { paidRoleTier, recordPaidTier } from './mee6-membership.js';
import type { IdentityDiscordMember as Person } from './identity-review-types.js';
import type { Service, SubscriptionEvent } from './service.js';
import type { Settings } from './types.js';

type Candidate = {
  id: string;
  username: string;
  tier?: string;
  context: string;
  covered?: number;
  excluded?: string[];
};
type Action = 'welcome' | 'disable';
type Review = { members: Candidate[]; revision: string };
interface State {
  scope: string;
  provisioning?: string;
  welcome: Review;
  disable: Review;
  // Per-tier hashes of the exact owner, slots, links and exceptions after a
  // successful reduction. A new approval or account invalidates that decision.
  settled?: string[];
}
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const stale = () => new ServiceError('Discord membership changed. Refresh members and try again.');
const scopeOf = (service: Service, settings: Settings) =>
  hash([
    discordAuthority(settings),
    onboardingRoleScope(settings),
    service.newSubscriberPolicy.activation(settings)?.revision,
    settings.new_subscriber_source,
    settings.auto_provision,
  ]);
function load(service: Service, scope: string) {
  const row = service.store.db
    .prepare('SELECT encrypted FROM role_reconciliation WHERE id=1')
    .get();
  const state = row && service.store.decrypt<State>(row.encrypted as Uint8Array);
  if (state?.scope !== scope) return;
  // A freshly saved template or path choice can precede the next gateway
  // scan. Bind a newly displayed welcome list to current local inputs now.
  // Approval still verifies the entire live list and the exact revision.
  if (
    state.welcome.members.length &&
    state.provisioning !== hash(reviewSettings(service.store.settings()))
  ) {
    state.welcome = review(
      scope,
      'welcome',
      state.welcome.members.map((member) => ({
        ...member,
        context: service.membershipWorkflowContext(member.id),
      })),
    );
  }
  return state;
}
function review(scope: string, action: Action, members: Candidate[]): Review {
  return { members, revision: hash([scope, action, members]) };
}
export function currentRoleReview(service: Service) {
  const settings = service.store.settings(),
    scope = scopeOf(service, settings);
  const state = load(service, scope);
  const visible = (action: Action, active: boolean) => {
    const result = (active && state?.[action]) || review(scope, action, []);
    return {
      revision: result.revision,
      members: result.members.map(({ context, ...member }) => member),
    };
  };
  return {
    welcome: visible('welcome', !!settings.auto_create_new_subscribers),
    disable: visible('disable', settings.auto_disable),
  };
}

function qualified(settings: Settings, member: Person) {
  const rules = settings.onboarding_roles!;
  return member.roles.includes(rules.verified_role_id) && member.roles.includes(rules.tos_role_id)
    ? selectedPaidTier(settings, member.roles)
    : undefined;
}
function expiryKey(id: string, scope: string, revision: string, tier?: string) {
  return tier
    ? 'role-reduction-' + hash([id, scope, revision, tier])
    : 'role-loss-' + hash([id, scope, revision]);
}
// Only confirmed IDs are allowed to put an account into a role-loss review.
// The access workflow verifies them against both servers before each change.
function excessAccounts(service: Service, settings: Settings, id: string, covered: number) {
  const names = new Map<string, string>();
  const add = (kind: 'emby' | 'jellyfin', account: string, username: string, slot: number) => {
    if (slot > covered && !service.roleAccessExempt(id, kind, account, settings))
      names.set(kind + ':' + account, (kind === 'emby' ? 'Emby ' : 'Jellyfin ') + username);
  };
  for (const row of service.store.linksForMember(id))
    add('jellyfin', row.remote_id, row.username, row.membership_slot);
  for (const row of service.mediaOwnerships.forOwner(id, settings))
    add(row.kind, row.account_id, row.username, row.slot);
  for (const row of service.mappings.getAllForDiscord(id, settings)) {
    add('emby', row.source_user_id, row.source_username, row.membership_slot ?? 1);
    if (row.target_user_id)
      add('jellyfin', row.target_user_id, row.target_username, row.membership_slot ?? 1);
  }
  return [...names.values()].sort();
}
function report(service: Service, settings: Settings, id: string, username: string, error: string) {
  const key = 'role-review-' + hash([discordAuthority(settings), id, error]);
  const prior = service.store.subscription(key);
  if (prior?.status === 'failed' && prior.username === username) return;
  service.store.saveSubscription({
    id: key,
    source: 'mee6_roles',
    discord_authority: discordAuthority(settings),
    action: 'subscribe',
    status: 'failed',
    created_at: new Date().toISOString(),
    username,
    discord_user_id: id || undefined,
    error,
  });
}
type Approval = { action: Action; revision: string; authorize: () => void };
const scans = new WeakMap<Service, Promise<unknown>>();
// Serialize the timer, gateway bursts and administrator approval. A notification
// during an older read must cause another fresh read, not join that stale result.
export async function scanRoles(
  service: Service,
  changed = new Map<string, string>(),
  approval?: Approval,
) {
  const prior = scans.get(service) ?? Promise.resolve();
  const task = prior.catch(() => {}).then(() => pass(service, changed, approval));
  scans.set(service, task);
  try {
    await task;
  } finally {
    if (scans.get(service) === task) scans.delete(service);
  }
}

async function pass(service: Service, changed: Map<string, string>, approval?: Approval) {
  const settings = service.store.settings(),
    bot = service.bot,
    rules = settings.onboarding_roles;
  const creating = settings.auto_provision && settings.auto_create_new_subscribers;
  if (
    !bot?.roleRoster ||
    !settings.discord_enabled ||
    settings.new_subscriber_source !== 'mee6_roles' ||
    !rules ||
    rules.guild_id !== settings.discord_guild_id ||
    (!creating && !settings.auto_disable)
  ) {
    if (approval) throw stale();
    return;
  }
  const guard = () => {
    approval?.authorize();
    if (
      service.bot !== bot ||
      service.rolesStopped() ||
      !isDeepStrictEqual(settings, service.store.settings()) ||
      (bot.authority && bot.authority() !== discordAuthority(settings))
    )
      throw stale();
  };
  guard();
  const scope = scopeOf(service, settings);
  const previous = load(service, scope);
  let members: Person[];
  try {
    members = await bot.roleRoster();
  } catch {
    if (!service.rolesStopped()) {
      if (!changed.size) changed.set('', 'Discord members');
      for (const [id, username] of changed)
        report(
          service,
          settings,
          id,
          username,
          'Could not verify the full Discord member list. Refresh members.',
        );
    }
    if (approval) throw stale();
    return;
  }
  guard();
  const held = new Set(previous?.welcome.members.map((m) => m.id));
  const exceptions = service.mediaOwnerships.exceptions(settings);
  const settled = new Set(previous?.settled);
  const stillSettled: string[] = [];
  const settlement = (id: string, tier: string) =>
    hash([id, tier, service.membershipWorkflowContext(id)]);
  const households = service.listMemberships();
  const managed = new Map(
    households
      .filter(
        (m) =>
          m.access_mode !== 'complimentary' &&
          m.active !== false &&
          !exceptions.has('discord:' + m.discord_user_id),
      )
      .map((m) => [m.discord_user_id, m]),
  );
  const existing = new Set(households.map((m) => m.discord_user_id));
  const welcome: Candidate[] = [],
    losses: Candidate[] = [],
    newlyQualified: Person[] = [];
  const byId = new Map(members.map((m) => [m.id, m]));
  const conflict = (p: Person) => rules.tiers.filter((t) => p.roles.includes(t.role_id)).length > 1;
  const candidate = (id: string, username: string, tier?: string): Candidate => ({
    id,
    username,
    tier,
    context: service.membershipWorkflowContext(id),
  });
  for (const person of members) {
    const { id, username } = person;
    if (conflict(person)) {
      const names = rules.tiers
        .filter((t) => person.roles.includes(t.role_id))
        .map((t) => settings.membership_tiers?.find((x) => x.id === t.tier_id)?.name ?? t.tier_id);
      report(
        service,
        settings,
        id,
        username,
        'Multiple paid roles (' + names.join(', ') + '). Keep one paid role in Discord.',
      );
      continue;
    }
    const tier = qualified(settings, person);
    if (!tier) continue;
    if (existing.has(id) || service.store.linksForMember(id).length) {
      if (service.discordAuthorityState(id, settings) !== 'current') {
        report(
          service,
          settings,
          id,
          username,
          'Discord server or roles changed. Review the household.',
        );
        continue;
      }
      const member = service.memberships.get(id, settings);
      if (
        member?.active === false &&
        member.inactive_reason === 'expire' &&
        member.access_mode === 'subscription'
      ) {
        const expiry = service.store.db
          .prepare(
            "SELECT id FROM subscriptions WHERE json_extract(payload,'$.role_expiry_revision')=? AND json_extract(payload,'$.discord_user_id')=? AND json_extract(payload,'$.source')='mee6_roles'",
          )
          .get(member.revision, id);
        if (
          expiry &&
          service.store.subscription(String(expiry.id))?.status === 'applied' &&
          !service.store.hasActiveMemberJob(id)
        ) {
          // A renewal restores entitlement only. Manually disabled accounts stay
          // disabled until an administrator explicitly enables the household.
          const { inactive_reason: _, ...current } = member;
          service.memberships.save({ ...current, active: true }, settings, member.revision);
          report(service, settings, id, username, 'Paid roles restored. Review household access.');
        }
      }
      const paid = paidRoleTier(settings, person.roles);
      if (paid && managed.has(id)) {
        const excluded = excessAccounts(service, settings, id, paid.account_limit);
        if (excluded.length) {
          if (settings.auto_disable) {
            const key = settlement(id, tier);
            if (settled.has(key)) stillSettled.push(key);
            else
              losses.push({
                ...candidate(id, username, tier),
                covered: paid.account_limit,
                excluded,
              });
            continue;
          }
          report(
            service,
            settings,
            id,
            username,
            `Outside ${paid.name}: ${excluded.join(', ')}. Review household access.`,
          );
        }
      }
      try {
        recordPaidTier(service, settings, id, username, tier);
      } catch {
        report(
          service,
          settings,
          id,
          username,
          'Could not update the membership tier. Review the household.',
        );
      }
      continue;
    }
    if (!creating || exceptions.has('discord:' + id)) continue;
    if (!previous || held.has(id)) welcome.push(candidate(id, username, tier));
    else newlyQualified.push(person);
  }
  if (settings.auto_disable) {
    for (const [id, member] of managed) {
      const person = byId.get(id);
      if (person && (qualified(settings, person) || conflict(person))) continue;
      if (service.discordAuthorityState(id, settings) !== 'current') {
        report(
          service,
          settings,
          id,
          member.base_username,
          'Discord server or roles changed. Review the household.',
        );
        continue;
      }
      if (service.mediaOwnerships.hasException('discord:' + id, settings)) continue;
      losses.push(candidate(id, person?.username ?? member.base_username));
    }
  }
  // A single departure is normal even on a tiny install. Keep any larger
  // correlated loss held until the exact remaining set has been approved.
  const large = losses.length > 1 && losses.length * 4 >= managed.size;
  const hold = large || losses.some((l) => previous?.disable.members.some((m) => m.id === l.id));
  const next: State = {
    scope,
    provisioning: hash(reviewSettings(settings)),
    welcome: review(scope, 'welcome', welcome),
    disable: review(scope, 'disable', hold ? losses : []),
    settled: stillSettled,
  };
  const save = () =>
    service.store.db
      .prepare('INSERT OR REPLACE INTO role_reconciliation VALUES(1,?)')
      .run(service.store.encrypt(next));
  const approved =
    approval &&
    previous?.[approval.action].revision === approval.revision &&
    next[approval.action].revision === approval.revision &&
    next[approval.action].members.length > 0;
  save();
  if (approval && !approved) throw stale();
  if (approval?.action === 'welcome') {
    for (const member of welcome) newlyQualified.push(byId.get(member.id)!);
  }
  const exactNames = new Map(members.map((m) => [m.username.toLowerCase(), m.id]));
  for (const person of newlyQualified) {
    guard();
    try {
      await onboardingRoleChange(
        service,
        person.id,
        [],
        person.roles,
        rules.guild_id,
        person.username,
        exactNames,
      );
    } catch {
      report(
        service,
        settings,
        person.id,
        person.username,
        'Could not start onboarding. Review the household.',
      );
    }
  }
  if (approval?.action === 'welcome') {
    next.welcome = review(scope, 'welcome', []);
    save();
  }
  if (hold && approval?.action !== 'disable') return;
  for (const entry of losses) {
    guard();
    const { id, username, tier, covered = 0, excluded } = entry;
    const household = managed.get(id)!;
    const key = expiryKey(id, scope, household.revision, tier);
    const prior = service.store.subscription(key);
    if (
      prior?.status === 'processing' ||
      (prior?.status === 'failed' && prior.role_access_attempted !== false)
    ) {
      if (prior.status === 'processing')
        service.store.saveSubscription({
          ...prior,
          status: 'failed',
          error: 'An access change was interrupted. Review the household.',
        });
      continue;
    }
    const event: SubscriptionEvent = {
      id: key,
      action: tier ? 'subscribe' : 'expire',
      ...(tier ? { tier_id: tier, account_limit: covered } : {}),
      source: 'mee6_roles',
      discord_authority: discordAuthority(settings),
      discord_user_id: id,
      username,
      status: 'processing',
      created_at: new Date().toISOString(),
    };
    // Record intent at the first write boundary. A failed read before this
    // point may be retried on a fresh scan. Old or interrupted writes may not.
    let attempted = false;
    const begin = () => {
      if (attempted) return;
      event.role_access_attempted = true;
      service.store.saveSubscription(event);
      attempted = true;
    };
    const verify = async () => {
      if (!bot.verifyRoleLoss) throw stale();
      const member = await bot.verifyRoleLoss(id);
      if (service.mediaOwnerships.hasException('discord:' + id, settings)) throw stale();
      guard();
      if (
        member
          ? member.id !== id ||
            member.username !== username ||
            conflict(member) ||
            qualified(settings, member) !== tier
          : !!tier || byId.has(id)
      )
        throw stale();
    };
    try {
      if (entry.context !== service.membershipWorkflowContext(id)) throw stale();
      await verify();
      const reviewed = await service.reviewRoleLoss(id, entry.context, guard);
      if (reviewed)
        await service.applyHouseholdAccess(reviewed, guard, undefined, { verify, begin, covered });
      guard();
      if (!attempted) {
        await verify();
        if (entry.context !== service.membershipWorkflowContext(id)) throw stale();
      }
      if (tier) {
        if (!recordPaidTier(service, settings, id, username, tier)) throw stale();
        stillSettled.push(settlement(id, tier));
        event.result = `Tier changed to ${covered} account${covered === 1 ? '' : 's'}. Outside the allowance: ${excluded!.join(', ')}.`;
      } else {
        const saved = service.memberships.save(
          { ...household, active: false, inactive_reason: 'expire' },
          settings,
          household.revision || undefined,
        );
        event.role_expiry_revision = saved.revision;
        event.result = 'Membership ended. Eligible accounts disabled.';
      }
      event.status = 'applied';
    } catch (error) {
      event.status = 'failed';
      event.role_access_attempted = attempted;
      event.error =
        (excluded?.length ? `Outside the allowance: ${excluded.join(', ')}. ` : '') +
        (attempted
          ? 'Access could not be confirmed. Review this member before trying again.'
          : error instanceof ServiceError
            ? error.message
            : 'Could not verify access. Refresh members.');
    }
    service.store.saveSubscription(event);
  }
  if (approval?.action === 'disable') {
    next.disable = review(scope, 'disable', []);
  }
  save();
}
