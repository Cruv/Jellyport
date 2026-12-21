import type { Service, SubscriptionEvent, Job, JobRequest } from './service.js';
import type { Settings } from './types.js';
import type { StripeEntitlementFact } from './stripe-entitlements.js';
import type { MediaAPI, MediaUser } from './media.js';
import { membershipUsername, type Membership } from './memberships.js';
import { automaticAccountNameCandidates } from './account-naming.js';
import { caseFold } from './matching.js';
import { ServiceError } from './errors.js';
export interface NewSubscriberGuard {
  stripe_entitlement?: StripeEntitlementFact;
  revision: string;
  emitted_at: string;
  event_id: string;
  enrolled_membership?: Membership;
}

export function subscriberGuard(
  service: Service,
  assert: (fact: StripeEntitlementFact) => void,
  event: SubscriptionEvent,
  settings: Settings,
): NewSubscriberGuard | null {
  if (settings.new_subscriber_source === 'mee6_roles') return null;
  const activation = service.newSubscriberPolicy.activation(settings);
  const emitted = Date.parse(event.emitted_at ?? '');
  const time = Date.now();
  if (event.source === 'stripe') {
    if (
      settings.new_subscriber_source !== 'stripe' ||
      !activation ||
      !event.stripe_entitlement?.is_new
    )
      return null;
    assert(event.stripe_entitlement);
    if (
      Date.parse(event.stripe_entitlement.created_at) < Date.parse(activation.enabled_at) ||
      Date.parse(event.created_at) < Date.parse(activation.enabled_at)
    )
      return null;
    return {
      revision: activation.revision,
      emitted_at: event.emitted_at!,
      event_id: event.id,
      stripe_entitlement: event.stripe_entitlement,
    };
  }
  if (
    !activation ||
    settings.new_subscriber_source === 'stripe' ||
    event.source !== 'mee6_message' ||
    !event.detail?.trim() ||
    !Number.isFinite(Date.parse(event.created_at)) ||
    Date.parse(event.created_at) < Date.parse(activation.enabled_at) ||
    !Number.isFinite(emitted) ||
    emitted < Date.parse(activation.enabled_at) ||
    emitted > time + 30_000 ||
    time - emitted > 10 * 60_000
  )
    return null;
  return { revision: activation.revision, emitted_at: event.emitted_at!, event_id: event.id };
}

export async function checkUnusedAccounts(
  service: Service,
  member: Membership,
  request: JobRequest,
  job: Job,
  settings: Settings,
  newSubscriberDiscordUsername: string | undefined,
  jellyfin: MediaAPI,
  guard: () => void,
  readSources: () => Promise<MediaUser[]>,
) {
  const names = new Set(
    [member.base_username, ...(newSubscriberDiscordUsername ? [newSubscriberDiscordUsername] : [])]
      .flatMap((base) => automaticAccountNameCandidates(base, settings))
      .map(caseFold),
  );
  const isCreatedSibling = (id: string | null, name: string) => {
    const link = id ? service.store.linkForRemote(id) : null;
    return Boolean(
      link &&
      link.discord_user_id === request.discord_user_id &&
      link.membership_slot !== request.membership_slot &&
      link.username === name &&
      membershipUsername(member.base_username, link.membership_slot, settings) === name &&
      job.results.some(
        (result) =>
          result.created === true &&
          ['completed', 'partial'].includes(result.status) &&
          result.target_user_id === id &&
          result.username === name,
      ),
    );
  };
  if (
    [...names].some((name) => {
      const local = service.store.account(name);
      return local && !isCreatedSibling(local.remote_id, local.username);
    })
  )
    throw new ServiceError('An existing local account appeared. Review its identity manually.');
  if (Boolean(settings.emby_url) !== Boolean(settings.emby_api_key))
    throw new ServiceError('Verify the configured Emby connection before automatic onboarding.');
  if (settings.emby_url && settings.emby_api_key) {
    const sources = await readSources();
    guard();
    if (sources.some((source) => names.has(caseFold(source.Name))))
      throw new ServiceError(
        'An existing Emby account appeared. Review its Jellyfin opt-in manually.',
      );
  }
  const targets = await jellyfin.users();
  guard();
  if (
    targets.some(
      (target) => names.has(caseFold(target.Name)) && !isCreatedSibling(target.Id, target.Name),
    )
  )
    throw new ServiceError(
      'An existing Jellyfin account appeared. Review its Jellyfin opt-in manually.',
    );
}
