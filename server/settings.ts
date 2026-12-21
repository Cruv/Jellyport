import { isDeepStrictEqual } from 'node:util';
import { ServiceError } from './errors.js';
import { DEFAULT_SETTINGS, SUBSCRIBER_SOURCES, type Settings } from './types.js';
import { validateOnboardingRoles } from './onboarding-role-settings.js';
import { validateMembershipTiers } from './memberships.js';
import { validateCredentialMessageTemplate } from './credential-message.js';
import { validatePasswordOptions, validateCredentialMessageOptions } from './credentials.js';
import { validateAccountNaming } from './account-naming.js';
import { validateBotMessageTemplates } from './bot-messages.js';
import { validateSubscriptionMessagePatterns } from './subscription-messages.js';
export const SECRET_FIELDS = ['emby_api_key', 'jellyfin_api_key', 'discord_bot_token'] as const;
/** Fields used by account and migration reviews. Message display and retention save independently. */
export function reviewSettings(settings: Settings) {
  const {
    bot_message_templates: _templates,
    bot_message_retention_days: _retention,
    subscription_message_patterns: _patterns,
    discord_application_id: _applicationId,
    discord_admin_role_id: _administratorRole,
    discord_emby_role_id: _embyTag,
    discord_jellyfin_role_id: _jellyfinTag,
    discord_auto_role_sync: _tagSync,
    discord_emby_only_role: _embyOnlyTag,
    disable_on_cancel: _disableOnCancel,
    ...policy
  } = settings;
  return policy;
}
export function sameReviewSettings(left: Settings, right: Settings): boolean {
  return isDeepStrictEqual(reviewSettings(left), reviewSettings(right));
}
const snowflake = /^[0-9]{5,22}$/;
const control = /[\x00-\x1f]/;

export function validateActivityRetentionDays(value: unknown): asserts value is number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 3650)
    throw new ServiceError('Activity retention must be a whole number from 0 to 3650 days.');
}

export function validateSettings(input: unknown): asserts input is Settings {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw new ServiceError('Settings must be an object.');
  const settings = input as Record<string, unknown>;
  if (Object.keys(settings).some((key) => !Object.hasOwn(DEFAULT_SETTINGS, key)))
    throw new ServiceError('Unknown setting supplied.');
  for (const [key, defaultValue] of Object.entries(DEFAULT_SETTINGS)) {
    const value = settings[key];
    if (typeof defaultValue === 'boolean' && typeof value !== 'boolean')
      throw new ServiceError(`${key} must be a boolean.`);
    if (typeof defaultValue === 'string' && (typeof value !== 'string' || value.length > 4096))
      throw new ServiceError(`${key} must be a string of at most 4096 characters.`);
    if (typeof value === 'string' && key !== 'credential_message_template' && control.test(value))
      throw new ServiceError('Settings cannot contain control characters.');
  }
  validatePasswordOptions(settings);
  try {
    validateCredentialMessageTemplate(settings.credential_message_template);
    validateAccountNaming(settings as unknown as Settings);
    validateBotMessageTemplates(settings.bot_message_templates ?? {});
    validateSubscriptionMessagePatterns(settings.subscription_message_patterns ?? []);
    validateActivityRetentionDays(settings.bot_message_retention_days ?? 30);
  } catch (error) {
    throw new ServiceError((error as Error).message);
  }
  for (const key of ['emby_url', 'jellyfin_url', 'jellyfin_public_url']) {
    if (!settings[key]) continue;
    try {
      const url = new URL(settings[key] as string);
      if (
        !['http:', 'https:'].includes(url.protocol) ||
        !url.hostname ||
        url.username ||
        url.password ||
        url.search ||
        url.hash
      )
        throw new Error();
    } catch {
      throw new ServiceError(
        'Server URLs must use http:// or https:// without embedded credentials, query strings or fragments.',
      );
    }
  }
  validateCredentialMessageOptions(settings);
  for (const key of [
    'discord_guild_id',
    'discord_admin_role_id',
    'discord_member_role_id',
    'discord_emby_role_id',
    'discord_jellyfin_role_id',
    'discord_application_id',
    'discord_subscription_channel_id',
    'discord_subscription_bot_id',
  ]) {
    if (settings[key] && !snowflake.test(settings[key] as string))
      throw new ServiceError(`${key} must be a Discord numeric ID.`);
  }
  const tagRoles = [settings.discord_emby_role_id, settings.discord_jellyfin_role_id].filter(
    Boolean,
  );
  if (
    new Set(tagRoles).size !== tagRoles.length ||
    tagRoles.some((role) =>
      [
        settings.discord_guild_id,
        settings.discord_admin_role_id,
        settings.discord_member_role_id,
      ].includes(role),
    )
  )
    throw new ServiceError(
      'Organization roles must be distinct from each other, the subscriber role, and the administrator role.',
    );
  if (settings.discord_auto_role_sync && (!settings.discord_enabled || tagRoles.length !== 2))
    throw new ServiceError('Automatic organization requires Discord and both organization roles.');
  const mappings = settings.path_mappings;
  const tiers = validateMembershipTiers(
    settings.membership_tiers === undefined
      ? DEFAULT_SETTINGS.membership_tiers
      : settings.membership_tiers,
  );
  if (tiers.some((tier) => tier.id.toLowerCase() === 'complimentary'))
    throw new ServiceError(
      'The complimentary tier ID is reserved for administrator-managed access.',
    );
  validateOnboardingRoles(settings as unknown as Settings, tiers);
  if (!Array.isArray(mappings) || mappings.length > 20)
    throw new ServiceError('Provide at most 20 path mappings.');
  for (const item of mappings) {
    if (
      !item ||
      typeof item !== 'object' ||
      Array.isArray(item) ||
      Object.keys(item).sort().join(',') !== 'source,target' ||
      !Object.values(item).every(
        (value) =>
          typeof value === 'string' &&
          value.length > 0 &&
          value.length < 1024 &&
          !control.test(value),
      )
    )
      throw new ServiceError('Each path mapping needs nonempty source and target prefixes.');
  }
  if (settings.discord_enabled && (!settings.discord_bot_token || !settings.discord_guild_id))
    throw new ServiceError('To enable Discord, supply the bot token and server ID.');
  if (
    settings.discord_message_events &&
    (!settings.discord_subscription_channel_id || !settings.discord_subscription_bot_id)
  )
    throw new ServiceError(
      'MEE6 message events require the trusted bot ID and subscription channel ID.',
    );
  if (settings.discord_role_events && !settings.discord_member_role_id)
    throw new ServiceError('Membership role events require an active subscriber role ID.');
  if (
    settings.auto_create_new_subscribers &&
    (!settings.discord_enabled ||
      (settings.new_subscriber_source === 'trusted_messages' && !settings.discord_message_events))
  )
    throw new ServiceError(
      'New-subscriber Jellyfin accounts require Discord and a configured Stripe or trusted subscription message source.',
    );
  if (
    (settings.auto_provision || settings.auto_disable) &&
    (!settings.discord_enabled ||
      !(
        settings.discord_message_events ||
        settings.discord_role_events ||
        settings.new_subscriber_source === 'stripe' ||
        settings.new_subscriber_source === 'mee6_roles'
      ))
  )
    throw new ServiceError(
      'Automation requires a connected Discord configuration and a message or role event source.',
    );
  if (!SUBSCRIBER_SOURCES.some((source) => source === settings.new_subscriber_source))
    throw new ServiceError(
      'Choose MEE6 paid roles, trusted subscription messages or Stripe as the subscriber source.',
    );
}
