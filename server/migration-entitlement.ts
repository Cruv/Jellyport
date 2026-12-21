import {
  selectedPaidTier,
  requireOnboardingRoles,
  type OnboardingDelivery,
} from './role-onboarding.js';
import type { Settings } from './types.js';
import type { IdentityDiscordMember } from './identity-review-types.js';
import type { Service } from './service.js';
import { discordAuthority } from './discord-authority.js';
import type { StripeMigrationMembershipProof } from './stripe-integration.js';
import { ServiceError } from './errors.js';
import { DEFAULT_MEMBERSHIP_TIERS } from './memberships.js';
import { sameReviewSettings } from './settings.js';

// The worker checks live evidence immediately before provisioning. Discovery
// only uses approvals, current cached evidence and the one verified guild roster.
export function eligibleSlot(
  service: Service,
  settings: Settings,
  member: IdentityDiscordMember,
  slot: number,
) {
  const saved = service.memberships.get(member.id, settings);
  if (
    saved?.new_subscriber_pending ||
    saved?.active === false ||
    (!saved && service.memberships.hasOtherScope(member.id, settings)) ||
    (saved && slot > saved.account_limit)
  )
    return false;
  if (saved?.access_mode === 'complimentary') return true;
  const tiers = settings.membership_tiers ?? DEFAULT_MEMBERSHIP_TIERS;
  const limit = (id: string) => tiers.find((tier) => tier.id === id)?.account_limit ?? 0;
  if (saved && slot > limit(saved.tier_id)) return false;
  if (settings.new_subscriber_source === 'mee6_roles') {
    const roles = settings.onboarding_roles;
    const tier = selectedPaidTier(settings, member.roles);
    return (
      !!roles &&
      roles.guild_id === settings.discord_guild_id &&
      !!tier &&
      member.roles.includes(roles.verified_role_id) &&
      member.roles.includes(roles.tos_role_id) &&
      slot <= limit(tier)
    );
  }
  if (settings.new_subscriber_source === 'stripe') {
    const proof = service.currentStripeAccountEntitlement?.(member.id);
    return (
      proof?.action === 'subscribe' &&
      proof.discord_user_id === member.id &&
      Date.parse(proof.paid_through) > Date.now() &&
      slot <= limit(proof.tier_id)
    );
  }
  return (
    (slot === 1 || !!saved) &&
    (!settings.discord_member_role_id || member.roles.includes(settings.discord_member_role_id))
  );
}

/** Read-only. Never adopt a Stripe customer, change a tier or clear a hold. */
export async function migrationAccess(
  service: Service,
  owner: string,
  settings: Settings,
  signal?: AbortSignal,
) {
  const member = service.memberships.get(owner, settings);
  const stripe = settings.new_subscriber_source === 'stripe';
  const complimentary = member?.access_mode === 'complimentary';
  const mee6 = settings.new_subscriber_source === 'mee6_roles';
  const requiresRole = !mee6 && !stripe && !complimentary && !!settings.discord_member_role_id;
  const tiers = settings.membership_tiers ?? DEFAULT_MEMBERSHIP_TIERS;
  const slots = (tier: string) => tiers.find(({ id }) => id === tier)?.account_limit ?? 0;
  const denied = {
    covers: (_slot: number) => false,
    manual: false,
    assertCurrent: () => {
      throw new ServiceError(
        'Review this owner’s current access before creating a Jellyfin account.',
      );
    },
  };
  if (
    !settings.discord_enabled ||
    !service.bot ||
    (service.bot.authority && service.bot.authority() !== discordAuthority(settings)) ||
    service.discordAuthorityState(owner, settings) !== 'current' ||
    (!member && service.memberships.hasOtherScope(owner, settings)) ||
    member?.new_subscriber_pending ||
    member?.active === false
  )
    return denied;
  let proof: StripeMigrationMembershipProof | undefined;
  let limit = member
    ? Math.min(member.account_limit, complimentary ? 3 : slots(member.tier_id))
    : 0;
  if (member && !limit) return denied;
  let roles: OnboardingDelivery | undefined;
  if (mee6 && !complimentary) {
    try {
      roles = await requireOnboardingRoles(service, owner, settings);
      limit = Math.min(member ? limit : 3, slots(selectedPaidTier(settings, roles.role_ids)!));
    } catch {
      return denied;
    }
  } else if (!complimentary && (stripe || !member) && service.reviewStripeMigrationMembership) {
    const billing = await service.reviewStripeMigrationMembership(owner, signal).catch(() => null);
    if (billing?.status === 'inactive') return denied;
    if (billing?.status === 'verified') {
      proof = billing.proof;
      if (
        !proof ||
        proof.owner_id !== owner ||
        proof.draft ||
        proof.tier_id !== billing.tier_id ||
        proof.account_limit !== billing.account_limit ||
        proof.account_limit !== slots(proof.tier_id) ||
        !service.verifyStripeMigrationMembership
      )
        return denied;
      service.verifyStripeMigrationMembership(proof);
      limit = Math.min(member ? limit : 3, proof.account_limit);
    }
  }
  if (stripe && !complimentary && !proof) return denied;
  if (requiresRole) {
    const active = await service.bot.membershipActive(owner).catch(() => null);
    if (!active) return denied;
    if (!limit) limit = 1;
  }
  const current = () => {
    const now = service.store.settings();
    if (
      !sameReviewSettings(settings, now) ||
      (service.bot?.authority && service.bot.authority() !== discordAuthority(now)) ||
      service.discordAuthorityState(owner, now) !== 'current' ||
      member?.revision !== service.memberships.get(owner, now)?.revision ||
      (!member && service.memberships.hasOtherScope(owner, now))
    )
      throw new ServiceError('This owner’s access changed. Review the account before retrying.');
    roles?.guard();
    if (proof) service.verifyStripeMigrationMembership!(proof);
  };
  current();
  return {
    covers: (slot: number) => Number.isSafeInteger(slot) && slot > 0 && slot <= limit,
    manual: !limit && !member,
    assertCurrent: current,
  };
}
