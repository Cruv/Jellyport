import { resultOutcome } from './job-outcome.js';
import { createHash } from 'node:crypto';
import { discordAuthority } from './discord-authority.js';
import { DEFAULT_MEMBERSHIP_TIERS } from './memberships.js';
import { ServiceError } from './errors.js';
import type { Job, JobRequest, Service, SubscriptionEvent } from './service.js';
import type { Store } from './store.js';
import type { Settings } from './types.js';

export interface OnboardingDelivery {
  guild_id: string;
  role_ids: string[];
  guard: () => void;
}
export interface OnboardingRequest {
  event: string;
  revision: string;
  tier: string;
}
const failed = () =>
  new ServiceError('Verify the paid tier, Verified Crewmember and Blackbeard ToS in Discord.');
const source = 'mee6_roles';
const idFor = (owner: string, revision: string, tier: string) =>
  'onboard-' +
  createHash('sha256')
    .update(JSON.stringify([owner, revision, tier]))
    .digest('hex');

function enabled(settings: Settings) {
  return (
    settings.new_subscriber_source === source &&
    settings.auto_provision &&
    settings.auto_create_new_subscribers &&
    settings.discord_enabled &&
    settings.onboarding_roles?.guild_id === settings.discord_guild_id
  );
}
function required(settings: Settings, tier: string) {
  const config = settings.onboarding_roles;
  const role = config?.tiers.find((entry) => entry.tier_id === tier);
  if (!config || !role || config.guild_id !== settings.discord_guild_id) throw failed();
  const ids = [role.role_id, config.verified_role_id, config.tos_role_id];
  if (ids.some((id) => !id || id === config.guild_id) || new Set(ids).size !== 3) throw failed();
  return ids;
}
export function selectedPaidTier(settings: Settings, roles: string[]) {
  const tiers = settings.onboarding_roles?.tiers.filter((t) => roles.includes(t.role_id));
  return tiers?.length === 1 ? tiers[0]!.tier_id : undefined;
}

function verifySource(service: Service, request: JobRequest, settings: Settings, owner: string) {
  if (!request.source_user_id) return;
  const slot = request.membership_slot;
  const approved = service.mediaOwnerships.forOwner(owner, settings);
  const mappings = service.mappings.getAllForDiscord(owner, settings);

  const proof = request.migration_source;
  const link = approved.some(
    (o) =>
      o.kind === 'emby' &&
      o.account_id === proof?.user_id &&
      o.username === proof.username &&
      o.server_id === proof.server_id &&
      o.slot === slot,
  );
  const mapped = mappings.some(
    (m) =>
      m.id === request.mapping_id &&
      m.source_user_id === proof?.user_id &&
      m.source_username === proof.username &&
      (m.membership_slot ?? 1) === slot,
  );
  if (!proof || proof.user_id !== request.source_user_id || (!link && !mapped))
    throw new ServiceError('Approve the Emby owner in the migration plan before onboarding.');
}

export function assertOnboarding(service: Service, request: JobRequest, settings: Settings) {
  const binding = request.role_onboarding;
  const owner = request.discord_user_id;
  if (
    !binding ||
    !owner ||
    !enabled(settings) ||
    !enabled(service.store.settings()) ||
    service.mediaOwnerships.hasException('discord:' + owner, settings)
  )
    throw failed();
  service.newSubscriberPolicy.assertActive(settings, binding.revision);
  verifySource(service, request, service.store.settings(), owner);
  const event = service.store.subscription(binding.event);
  const current = service.memberships.get(owner, service.store.settings());
  if (
    !event ||
    event.status !== 'processing' ||
    event.source !== source ||
    event.discord_user_id !== owner ||
    event.tier_id !== binding.tier ||
    event.id !== idFor(owner, binding.revision, binding.tier) ||
    event.discord_authority !== discordAuthority(settings) ||
    !current?.active ||
    current.tier_id !== binding.tier ||
    current.revision !== request.membership_revision ||
    !request.membership_slot ||
    request.membership_slot > current.account_limit
  )
    throw failed();
}

export async function requireOnboardingRoles(
  service: Service,
  owner: string,
  settings: Settings,
  tier?: string,
  slot = 1,
  guard = () => {},
): Promise<OnboardingDelivery> {
  const bot = service.bot;
  if (!bot?.onboardingMember) throw failed();
  const check = () => {
    guard();
    const current = service.store.settings();
    if (
      bot !== service.bot ||
      current.new_subscriber_source !== source ||
      current.discord_guild_id !== settings.discord_guild_id ||
      !current.discord_enabled ||
      JSON.stringify(current.onboarding_roles) !== JSON.stringify(settings.onboarding_roles) ||
      JSON.stringify(current.membership_tiers) !== JSON.stringify(settings.membership_tiers) ||
      (bot.authority && bot.authority() !== discordAuthority(current)) ||
      service.discordAuthorityState(owner, current) !== 'current'
    )
      throw failed();
  };
  check();
  const member = await bot.onboardingMember(owner);
  check();
  const paid = selectedPaidTier(settings, member.roles);
  const definition = (settings.membership_tiers ?? DEFAULT_MEMBERSHIP_TIERS).find(
    (t) => t.id === paid,
  );
  if (
    !paid ||
    !definition ||
    slot < 1 ||
    slot > definition.account_limit ||
    member.id !== owner ||
    (tier && tier !== paid)
  )
    throw failed();
  const ids = required(settings, paid);
  if (!ids.every((id) => member.roles.includes(id))) throw failed();
  return { guild_id: settings.discord_guild_id, role_ids: ids, guard: check };
}

function pending(
  service: Service,
  settings: Settings,
  owner: string,
  tier: string,
  revision: string,
) {
  const id = idFor(owner, revision, tier);
  const event = service.store.subscription(id);
  if (
    !enabled(settings) ||
    !event ||
    event.status !== 'pending' ||
    event.source !== source ||
    event.job_id ||
    event.report_cleared ||
    event.discord_user_id !== owner ||
    event.tier_id !== tier ||
    event.discord_authority !== discordAuthority(settings)
  )
    throw failed();
  service.newSubscriberPolicy.assertActive(settings, revision);
  return event;
}

// Admission and the event-to-job link share the membership queue transaction.
// An existing target, unconfirmed history or another household never becomes
// part of an automatic welcome, even if its username happens to match.
export function bindOnboarding(
  service: Service,
  settings: Settings,
  owner: string,
  tier: string,
  requests: JobRequest[],
  job: Job,
) {
  const revision = service.newSubscriberPolicy.activation(settings)?.revision;
  if (!revision) throw failed();
  const event = pending(service, settings, owner, tier, revision);
  for (const request of requests) {
    const slot = request.membership_slot;
    if (
      !slot ||
      request.discord_user_id !== owner ||
      request.access_disabled !== undefined ||
      request.target_user_id ||
      request.migration_destination?.target_user_id ||
      !request.username ||
      service.store.account(request.username)
    )
      throw new ServiceError('Review the existing account before onboarding.');
    verifySource(service, request, settings, owner);
    request.role_onboarding = { event: event.id, revision, tier };
  }
  service.store.saveSubscription({
    ...event,
    job_id: job.id,
    error: null,
    status: 'processing',
    result: 'Creating accounts.',
  });
}

export function finishOnboarding(store: Store, job: Job) {
  if (job.kind !== 'membership' || job.status === 'running' || job.status === 'queued') return;
  const row = store.db
    .prepare(
      "SELECT id FROM subscriptions WHERE json_extract(payload,'$.job_id')=? AND json_extract(payload,'$.source')='mee6_roles'",
    )
    .get(job.id);
  if (!row) return;
  const event = store.subscription(String(row.id));
  if (!event || !['processing', 'failed'].includes(event.status)) return;
  const delivered =
    ['completed', 'partial'].includes(job.status) &&
    !job.error &&
    job.results.length === event.account_limit &&
    job.results.every(
      (row) =>
        row.discord_delivery === 'sent' &&
        resultOutcome(row, job.migration_scope).value === 'completed',
    );
  // A successful, explicit resend can finish the exact linked job. Keep
  // failed or uncertain work in review until every delivery is confirmed.
  if (event.status === 'failed' && (!delivered || event.error || event.action !== 'subscribe'))
    return;
  store.saveSubscription({
    ...event,
    status: delivered ? 'applied' : job.status === 'canceled' ? 'canceled' : 'failed',
    result: delivered
      ? 'Accounts created and onboarding sent privately.'
      : 'Open the linked job to review account creation and delivery.',
  });
}

const busy = new WeakMap<Service, Set<string>>();
async function attempt(
  service: Service,
  event: SubscriptionEvent,
  exactNames?: Map<string, string>,
) {
  const settings = service.store.settings();
  const active = service.newSubscriberPolicy.activation(settings);
  const { discord_user_id: owner, tier_id: tier } = event;
  if (
    !enabled(settings) ||
    !owner ||
    !tier ||
    !active ||
    event.id !== idFor(owner, active.revision, tier)
  )
    return;
  const inFlight = busy.get(service) ?? new Set<string>();
  busy.set(service, inFlight);
  if (inFlight.has(owner) || inFlight.size >= 4) return;
  inFlight.add(owner);
  try {
    const guard = () => {
      pending(service, settings, owner, tier, active.revision);
      if (
        service.memberships.get(owner, settings) ||
        service.memberships.hasOtherScope(owner, settings) ||
        service.mediaOwnerships.hasException('discord:' + owner, settings) ||
        service.store.linksForMember(owner).length ||
        service.mediaOwnerships.forOwner(owner, settings).some((a) => a.kind === 'jellyfin')
      )
        throw failed();
    };
    try {
      await requireOnboardingRoles(service, owner, settings, tier, 1, guard);
      if (!exactNames && service.bot?.roleRoster) {
        const roster = await service.bot.roleRoster();
        exactNames = new Map(roster.map((m) => [m.username.toLowerCase(), m.id]));
      }
      if (exactNames && event.username && exactNames.get(event.username.toLowerCase()) !== owner)
        throw failed();
    } catch {
      const current = service.store.subscription(event.id);
      if (current?.status === 'pending' && !current.job_id && event.username)
        service.store.saveSubscription({
          ...current,
          error: 'Could not verify the member. Refresh Discord members.',
        });
      return;
    }
    try {
      guard();
      await service.provisionMembership(
        owner,
        tier,
        undefined,
        undefined,
        undefined,
        undefined,
        source,
        {
          authorize: guard,
          checkNames: (requests) => {
            for (const request of requests) {
              const name = request.username;
              const assigned = name && exactNames?.get(name.toLowerCase());
              if (assigned && assigned !== owner)
                throw new ServiceError(
                  '@' +
                    name +
                    ' is a different Discord member. Edit the household account name in Migrate.',
                );
            }
          },
        },
      );
    } catch (error) {
      const latest = service.store.subscription(event.id);
      if (latest?.status === 'pending' && !latest.job_id)
        service.store.saveSubscription({
          ...latest,
          status: 'failed',
          result: 'Review account setup in Memberships.',
          error: error instanceof ServiceError ? error.message : 'Account setup could not start.',
        });
    }
  } finally {
    inFlight.delete(owner);
  }
}

export async function onboardingRoleChange(
  service: Service,
  owner: string,
  _before: string[],
  after: string[],
  guild: string,
  username?: string,
  exactNames?: Map<string, string>,
) {
  const settings = service.store.settings();
  if (
    !enabled(settings) ||
    guild !== settings.discord_guild_id ||
    !owner ||
    service.memberships.get(owner, settings) ||
    service.store.linksForMember(owner).length
  )
    return;
  const activation = service.newSubscriberPolicy.activation(settings);
  const tier = selectedPaidTier(settings, after);
  if (!tier || !activation) return;
  required(settings, tier);
  const definition = (settings.membership_tiers ?? DEFAULT_MEMBERSHIP_TIERS).find(
    (t) => t.id === tier,
  );
  if (!definition) return;
  const id = idFor(owner, activation.revision, tier);
  const previous = service.store.subscription(id);
  if (previous && previous.status !== 'pending') return;
  const event: SubscriptionEvent = previous ?? {
    id,
    source,
    username,
    action: 'subscribe',
    discord_user_id: owner,
    discord_authority: discordAuthority(settings),
    created_at: new Date().toISOString(),
    tier_id: tier,
    detail: definition.plan_name,
    account_limit: definition.account_limit,
    status: 'pending',
    result: 'Waiting for the paid tier, Verified Crewmember and Blackbeard ToS.',
  };
  if (!previous) service.store.saveSubscription(event);
  await attempt(service, event, exactNames);
}

const cursors = new WeakMap<Service, number>();
export async function reconcileOnboarding(service: Service) {
  if (!enabled(service.store.settings())) return;
  const rows = service.store.db
    .prepare(
      "SELECT rowid,id FROM subscriptions WHERE json_extract(payload,'$.source')='mee6_roles' AND json_extract(payload,'$.status')='pending' AND rowid>? ORDER BY rowid LIMIT 10",
    )
    .all(cursors.get(service) ?? 0);
  for (const row of rows) {
    cursors.set(service, Number(row.rowid));
    const event = service.store.subscription(String(row.id));
    if (event) await attempt(service, event);
  }
  if (rows.length < 10) cursors.delete(service);
}
