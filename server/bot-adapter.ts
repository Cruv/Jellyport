import type { BotMessageReceipt } from './bot-messages.js';
import type { DiscordMemberSearchResult } from './discord-members.js';
import type { IdentityRoster } from './identity-review-types.js';
import type { OnboardingDelivery } from './role-onboarding.js';

export interface BotAdapter {
  roleRoster?(): Promise<IdentityRoster['members']>;
  verifyRoleLoss?(id: string): Promise<IdentityRoster['members'][number] | null>;
  onboardingRoles?(): Promise<{ guild_id: string; roles: Array<{ id: string; name: string }> }>;
  onboardingMember?(id: string): Promise<{ id: string; username: string; roles: string[] }>;
  sendCutover?(
    owner: string,
    guildId: string,
    username: string,
    publicUrl: string,
    guard: () => void,
  ): Promise<void>;
  status(): Record<string, unknown>;
  authority?(): string;
  recipientIdentity(
    id: string,
    requireMembership?: boolean,
  ): Promise<{ id?: string; username: string; joined_at?: string }>;
  validateRecipient(id: string, requireMembership?: boolean): Promise<unknown>;
  sendCredentials(
    id: string,
    username: string,
    password: string,
    url: string,
    requireMembership?: boolean,
    message?: string,
    onboarding?: OnboardingDelivery,
    checkRecipient?: (id: string, username: string) => void,
  ): Promise<BotMessageReceipt | void>;
  listTagRoles?(): Promise<{
    roles: Array<{ id: string; name: string; manageable: boolean }>;
    can_manage_roles: boolean;
  }>;
  memberTagState?(id: string): Promise<{ id: string; username: string; roles: string[] } | null>;
  updateTagRoles?(id: string, add: string[], remove: string[], guard?: () => void): Promise<void>;
  listSubscriberRoles?(): Promise<{
    roles: Array<{ id: string; name: string; manageable: boolean }>;
    can_manage_roles: boolean;
  }>;
  removeSubscriberRole?(
    id: string,
    roleId: string,
    allowedRoleIds: string[],
    guard: () => void,
  ): Promise<void>;
  membershipActive(id: string): Promise<boolean | null>;
  activeMemberPage?(after?: string): Promise<{
    members: Array<{ id: string; username: string }>;
    next?: string;
  } | null>;
  searchMembers?(query: string): Promise<DiscordMemberSearchResult>;
  listIdentityMembers?(): Promise<IdentityRoster>;
}
