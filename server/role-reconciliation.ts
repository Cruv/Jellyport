import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { ServiceError } from './errors.js';
import { discordAuthority } from './discord-authority.js';
import { onboardingRoleScope } from './onboarding-role-settings.js';
import { onboardingRoleChange, selectedPaidTier } from './role-onboarding.js';
import { recordPaidTier } from './mee6-membership.js';
import type { IdentityDiscordMember as Person } from './identity-review-types.js';
import type { Service, SubscriptionEvent } from './service.js';
import type { Settings } from './types.js';

type Candidate = { id: string; username: string; tier?: string; context: string };
type Action = 'welcome' | 'disable';
type Review = { members: Candidate[]; revision: string };
interface State {
  scope: string;
  welcome: Review;
  disable: Review;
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
  return state?.scope === scope ? state : undefined;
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
function expiryKey(id: string, scope: string, revision: string) {
  return 'role-loss-' + hash([id, scope, revision]);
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
      losses.push(candidate(id, person?.username ?? member.base_username));
    }
  }
  // A single departure is normal even on a tiny install. Keep any larger
  // correlated loss held until the exact remaining set has been approved.
  const large = losses.length > 1 && losses.length * 4 >= managed.size;
  const hold = large || losses.some((l) => previous?.disable.members.some((m) => m.id === l.id));
  const next: State = {
    scope,
    welcome: review(scope, 'welcome', welcome),
    disable: review(scope, 'disable', hold ? losses : []),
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
    const { id, username } = entry;
    const key = expiryKey(id, scope, managed.get(id)!.revision);
    const prior = service.store.subscription(key);
    if (prior?.status === 'processing' || prior?.status === 'failed') {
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
      action: 'expire',
      source: 'mee6_roles',
      discord_authority: discordAuthority(settings),
      discord_user_id: id,
      username,
      status: 'processing',
      created_at: new Date().toISOString(),
    };
    const verify = async () => {
      if (!bot.verifyRoleLoss) throw stale();
      const member = await bot.verifyRoleLoss(id);
      if (service.mediaOwnerships.exceptions(settings).has('discord:' + id)) throw stale();
      guard();
      if (
        member
          ? member.id !== id ||
            member.username !== username ||
            conflict(member) ||
            qualified(settings, member)
          : byId.has(id)
      )
        throw stale();
    };
    try {
      if (entry.context !== service.membershipWorkflowContext(id)) throw stale();
      await verify();
      service.store.saveSubscription(event);
      const saved = await service.expireRoleHousehold(id, entry.context, guard, verify);
      event.role_expiry_revision = saved.revision;
      event.status = 'applied';
      event.result = 'Membership ended. Eligible accounts disabled.';
    } catch (error) {
      event.status = 'failed';
      event.error =
        error instanceof ServiceError ? error.message : 'Could not verify access. Refresh members.';
    }
    service.store.saveSubscription(event);
  }
  if (approval?.action === 'disable') {
    next.disable = review(scope, 'disable', []);
    save();
  }
}
