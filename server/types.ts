import { DEFAULT_MEMBERSHIP_TIERS, type MembershipTier } from './memberships.js';
import { DEFAULT_CREDENTIAL_MESSAGE_TEMPLATE } from './credential-message.js';
import { DEFAULT_PASSWORD_LENGTH, DEFAULT_PASSWORD_EXCLUDE_AMBIGUOUS } from './credentials.js';
import { DEFAULT_PRIMARY_NAME, DEFAULT_ADDITIONAL_NAME } from './account-naming.js';
import type { BotMessageTemplateId } from './bot-messages.js';

export interface PathMapping {
  source: string;
  target: string;
}
export interface MediaServerObservation {
  id: string;
  observed_at: number;
}
export interface OnboardingRoles {
  guild_id: string;
  verified_role_id: string;
  tos_role_id: string;
  tiers: Array<{ tier_id: string; role_id: string }>;
}
export const SUBSCRIBER_SOURCES = ['trusted_messages', 'stripe', 'mee6_roles'] as const;
export interface Settings {
  emby_url: string;
  emby_api_key: string;
  jellyfin_url: string;
  jellyfin_api_key: string;
  jellyfin_public_url: string;
  password_length?: number;
  password_exclude_ambiguous?: boolean;
  credential_message_template?: string;
  bot_message_templates?: Partial<Record<BotMessageTemplateId, string>>;
  bot_message_retention_days?: number;
  subscription_message_patterns?: import('./subscription-messages.js').SubscriptionMessagePattern[];
  account_name_primary?: string;
  account_name_additional?: string;
  account_name_aliases?: string[];
  template_user_id: string;
  default_role_id?: string;
  path_mappings: PathMapping[];
  discord_enabled: boolean;
  discord_bot_token: string;
  discord_guild_id: string;
  discord_admin_role_id: string;
  discord_member_role_id: string;
  discord_emby_role_id?: string;
  discord_jellyfin_role_id?: string;
  discord_auto_role_sync?: boolean;
  discord_emby_only_role?: boolean;
  discord_application_id: string;
  discord_subscription_channel_id: string;
  discord_subscription_bot_id: string;
  discord_message_events: boolean;
  discord_role_events: boolean;
  auto_provision: boolean;
  /** Future verified subscribers only; existing membership choices stay unchanged. */
  auto_create_new_subscribers?: boolean;
  new_subscriber_source?: (typeof SUBSCRIBER_SOURCES)[number];
  onboarding_roles?: OnboardingRoles;
  auto_disable: boolean;
  disable_on_cancel: boolean;
  membership_tiers?: MembershipTier[];
}
export const DEFAULT_SETTINGS: Settings = {
  emby_url: '',
  emby_api_key: '',
  jellyfin_url: '',
  jellyfin_api_key: '',
  jellyfin_public_url: '',
  password_length: DEFAULT_PASSWORD_LENGTH,
  password_exclude_ambiguous: DEFAULT_PASSWORD_EXCLUDE_AMBIGUOUS,
  credential_message_template: DEFAULT_CREDENTIAL_MESSAGE_TEMPLATE,
  bot_message_templates: {},
  bot_message_retention_days: 30,
  subscription_message_patterns: [],
  account_name_primary: DEFAULT_PRIMARY_NAME,
  account_name_additional: DEFAULT_ADDITIONAL_NAME,
  account_name_aliases: [],
  template_user_id: '',
  default_role_id: '',
  path_mappings: [],
  discord_enabled: false,
  discord_bot_token: '',
  discord_guild_id: '',
  discord_admin_role_id: '',
  discord_member_role_id: '',
  discord_emby_role_id: '',
  discord_jellyfin_role_id: '',
  discord_auto_role_sync: false,
  discord_emby_only_role: false,
  discord_application_id: '',
  discord_subscription_channel_id: '',
  discord_subscription_bot_id: '',
  discord_message_events: false,
  discord_role_events: false,
  auto_provision: false,
  auto_create_new_subscribers: false,
  new_subscriber_source: 'trusted_messages',
  onboarding_roles: undefined,
  auto_disable: false,
  disable_on_cancel: false,
  membership_tiers: structuredClone(DEFAULT_MEMBERSHIP_TIERS),
};

export const DEMO_SETTINGS: Settings = {
  ...structuredClone(DEFAULT_SETTINGS),
  emby_url: 'http://demo-emby',
  emby_api_key: 'demo',
  jellyfin_url: 'http://demo-jellyfin',
  jellyfin_api_key: 'demo',
  jellyfin_public_url: 'https://jellyfin.example.com',
  template_user_id: 'template',
};

export const DEMO_COMMUNITY_SETTINGS: Settings = {
  ...structuredClone(DEMO_SETTINGS),
  discord_enabled: true,
  discord_guild_id: '333333333333333333',
  discord_member_role_id: '555555555555555555',
};
