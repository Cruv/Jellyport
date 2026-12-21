import { discordAuthority } from './discord-authority.js';
import { ServiceError } from './errors.js';
import { abortable } from './media.js';
import { DEFAULT_MEMBERSHIP_TIERS, type MembershipTier } from './memberships.js';
import type { Service } from './service.js';
import type { Settings } from './types.js';

export function onboardingRoleIds(settings: Partial<Settings>): string[] {
  const rules = settings.onboarding_roles;
  return rules
    ? [rules.verified_role_id, rules.tos_role_id, ...rules.tiers.map((tier) => tier.role_id)]
    : [];
}

const exactId = (value: unknown): value is string =>
  typeof value === 'string' && /^[1-9][0-9]{4,19}$/.test(value) && BigInt(value) < 2n ** 64n;

function reserved(settings: Settings) {
  return new Set([
    settings.discord_guild_id,
    settings.discord_admin_role_id,
    settings.discord_emby_role_id,
    settings.discord_jellyfin_role_id,
    settings.discord_role_events ? settings.discord_member_role_id : undefined,
  ]);
}

export function validateOnboardingRoles(settings: Settings, tiers: MembershipTier[]) {
  const rules = settings.onboarding_roles;
  if (
    settings.new_subscriber_source === 'mee6_roles' &&
    (settings.auto_create_new_subscribers || settings.auto_provision || settings.auto_disable) &&
    (!rules || !settings.discord_enabled)
  )
    throw new ServiceError(
      'Connect Discord and select the MEE6 paid, Verified Crewmember and Blackbeard ToS roles first.',
    );
  if (rules === undefined) return;
  if (
    !rules ||
    typeof rules !== 'object' ||
    Object.keys(rules).sort().join(',') !== 'guild_id,tiers,tos_role_id,verified_role_id' ||
    !exactId(rules.guild_id) ||
    rules.guild_id !== settings.discord_guild_id
  )
    throw new ServiceError('Select onboarding roles from the current Discord server.');
  if (
    !Array.isArray(rules.tiers) ||
    !rules.tiers.length ||
    rules.tiers.length > tiers.length ||
    rules.tiers.some(
      (row) =>
        !row ||
        typeof row !== 'object' ||
        Object.keys(row).sort().join(',') !== 'role_id,tier_id' ||
        !tiers.some((tier) => tier.id === row.tier_id),
    ) ||
    new Set(rules.tiers.map((row) => row.tier_id)).size !== rules.tiers.length
  )
    throw new ServiceError('Choose one paid role per selected membership tier.');
  const ids = onboardingRoleIds(settings);
  const excluded = reserved(settings);
  if (new Set(ids).size !== ids.length || ids.some((id) => !exactId(id) || excluded.has(id)))
    throw new ServiceError(
      'Choose distinct Discord roles outside the administrator, organization and active subscriber roles.',
    );
}

// A display-name edit or picker reordering is not an authority change. Include
// effective slot counts so a stale event cannot acquire a newly expanded allowance.
export function onboardingRoleScope(settings: Settings) {
  const rules = settings.onboarding_roles;
  if (!rules) return null;
  const limits = new Map(
    (settings.membership_tiers ?? DEFAULT_MEMBERSHIP_TIERS).map((tier) => [
      tier.id,
      tier.account_limit,
    ]),
  );
  return [
    rules.guild_id,
    rules.verified_role_id,
    rules.tos_role_id,
    [...rules.tiers]
      .sort((a, b) => a.tier_id.localeCompare(b.tier_id))
      .map(({ tier_id, role_id }) => [tier_id, role_id, limits.get(tier_id)]),
  ];
}

export async function readOnboardingRoles(service: Service, signal: AbortSignal) {
  const { store, bot } = service;
  const before = store.settings();
  const authority = discordAuthority(before);
  const current = () => {
    const settings = store.settings();
    return (
      settings.discord_enabled &&
      settings.discord_bot_token === before.discord_bot_token &&
      discordAuthority(settings) === authority &&
      bot === service.bot &&
      bot?.authority?.() === authority
    );
  };
  if (!bot?.onboardingRoles || !before.discord_guild_id || !current())
    throw new ServiceError('Connect Discord before choosing onboarding roles.');
  const { guild_id, roles } = await abortable(bot.onboardingRoles(), signal);
  if (
    !current() ||
    guild_id !== before.discord_guild_id ||
    !Array.isArray(roles) ||
    new Set(roles.map((role) => role.id)).size !== roles.length
  )
    throw new ServiceError('Discord roles changed. Reload roles for the connected server.');
  const excluded = reserved(store.settings());
  return {
    guild_id,
    roles: roles
      .filter(
        ({ id, name }) =>
          exactId(id) && !excluded.has(id) && typeof name === 'string' && name.trim(),
      )
      .map(({ id, name }) => ({ id, name })),
  };
}
