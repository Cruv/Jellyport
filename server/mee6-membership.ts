import { discordAuthority } from './discord-authority.js';
import { DEFAULT_MEMBERSHIP_TIERS, type Membership } from './memberships.js';
import { selectedPaidTier } from './role-onboarding.js';
import { sameReviewSettings } from './settings.js';
import type { Service } from './service.js';
import type { Settings } from './types.js';

export function paidRoleTier(settings: Settings, roles: string[]) {
  const rules = settings.onboarding_roles;
  if (
    settings.new_subscriber_source !== 'mee6_roles' ||
    !settings.discord_enabled ||
    !rules ||
    rules.guild_id !== settings.discord_guild_id ||
    !roles.includes(rules.verified_role_id) ||
    !roles.includes(rules.tos_role_id)
  )
    return;
  const paid = selectedPaidTier(settings, roles);
  return (settings.membership_tiers ?? DEFAULT_MEMBERSHIP_TIERS).find((tier) => tier.id === paid);
}

// A missing or ambiguous role cannot authorize a restore. A paid-role lookup
// is never a prerequisite for disabling access or merging existing history.
export async function readPaidOwner(service: Service, settings: Settings, owner: string) {
  const bot = service.bot;
  if (
    settings.new_subscriber_source !== 'mee6_roles' ||
    !settings.discord_enabled ||
    !bot?.onboardingMember
  )
    return;
  const member = await bot.onboardingMember(owner).catch(() => undefined);
  if (
    !member ||
    member.id !== owner ||
    !member.username ||
    bot !== service.bot ||
    (bot.authority && bot.authority() !== discordAuthority(settings)) ||
    !sameReviewSettings(settings, service.store.settings()) ||
    service.discordAuthorityState(owner, settings) !== 'current'
  )
    return;
  const tier = paidRoleTier(settings, member.roles);
  return { id: member.id, username: member.username, tier_id: tier?.id };
}

// Called with exact, verified role evidence for an already approved owner.
// The migration queue uses the same transaction for the ownership and tier.
// Recording an allowance must never opt a migrated member into provisioning.
export function recordPaidTier(
  service: Service,
  settings: Settings,
  owner: string,
  username: string,
  tierId: string,
): Membership | undefined {
  const tier = (settings.membership_tiers ?? DEFAULT_MEMBERSHIP_TIERS).find(
    (tier) => tier.id === tierId,
  );
  const previous = service.memberships.get(owner, settings);
  if (
    !tier ||
    settings.new_subscriber_source !== 'mee6_roles' ||
    !settings.discord_enabled ||
    settings.onboarding_roles?.guild_id !== settings.discord_guild_id ||
    !settings.onboarding_roles.tiers.some((row) => row.tier_id === tierId) ||
    !sameReviewSettings(settings, service.store.settings()) ||
    service.discordAuthorityState(owner, settings) !== 'current' ||
    service.store.hasActiveMemberJob(owner) ||
    previous?.access_mode === 'complimentary' ||
    previous?.new_subscriber_pending ||
    previous?.active === false ||
    (!previous &&
      (service.memberships.hasOtherScope(owner, settings) ||
        (!service.store.linksForMember(owner).length &&
          !service.mediaOwnerships.forOwner(owner, settings).length &&
          !service.mappings.getAllForDiscord(owner, settings).length)))
  )
    return;
  if (previous?.tier_id === tier.id && previous.account_limit === tier.account_limit)
    return previous;
  const input = {
    discord_user_id: owner,
    base_username: previous?.base_username ?? username,
    tier_id: tier.id,
    account_limit: tier.account_limit,
    provision_jellyfin: previous?.provision_jellyfin ?? false,
  };
  return service.store.db.isTransaction
    ? service.memberships.saveInTransaction(input, settings, previous?.revision)
    : service.memberships.save(input, settings, previous?.revision);
}
