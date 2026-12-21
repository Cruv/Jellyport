import type { Settings } from './types.js';
import type { IdentityDiscordMember } from './identity-review-types.js';
import type { Service, MigrationOwnerMembership } from './service.js';
import { abortable } from './media.js';
import { discordAuthority } from './discord-authority.js';
import type { StripeMigrationMembershipProof } from './stripe-integration.js';
import { ServiceError } from './errors.js';
import { parseAccountUsername } from './account-naming.js';
import { nameKey } from './identity.js';
import { DEFAULT_MEMBERSHIP_TIERS } from './memberships.js';
import { sameReviewSettings } from './settings.js';

export type MigrationOwnerSuggestion = { id: string; username: string; slot: number };

export function discordUsernameIndex(members: IdentityDiscordMember[]) {
  const index = new Map<string, IdentityDiscordMember[]>();
  for (const member of members) {
    const key = nameKey(member.username);
    const entries = index.get(key) ?? [];
    entries.push(member);
    index.set(key, entries);
  }
  return index;
}

// Full Discord usernames take precedence over household suffixes. Case folding
// detects collisions but never turns a nickname or a variant into a proposal.
function matchOwner(
  name: string,
  names: ReturnType<typeof discordUsernameIndex>,
  settings: Settings,
): MigrationOwnerSuggestion | undefined {
  const full = names.get(nameKey(name));
  const parsed = full ? { base: name, slot: 1 } : parseAccountUsername(name, settings);
  if (!parsed || (!full && parsed.slot === 1)) return;
  const candidates = full ?? names.get(nameKey(parsed.base));
  if (candidates?.length !== 1 || candidates[0]!.username !== parsed.base) return;
  const { id, username } = candidates[0]!;
  return { id, username, slot: parsed.slot };
}

type Source = {
  source_user_id: string;
  source_username: string;
  discord_user_id: string | null;
  history_only?: true;
  target_user_id?: string | null;
};

export async function migrationOwnerSuggestions(
  service: Service,
  users: Source[],
  settings: Settings,
  signal?: AbortSignal,
) {
  const result: Record<string, MigrationOwnerSuggestion> = Object.create(null);
  const candidates = users.filter((user) => !user.history_only && !user.discord_user_id);
  if (!candidates.length || !settings.discord_enabled || !service.bot?.listIdentityMembers)
    return result;
  const deadline = AbortSignal.timeout(6_000);
  const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const roster = await abortable(service.bot.listIdentityMembers(), stop).catch(() => null);
  if (!roster?.complete || signal?.aborted) return result;
  const names = discordUsernameIndex(roster.members);
  const slots = new Map<string, string | null>();
  const owners = new Set<string>();
  for (const user of candidates) {
    const suggestion = matchOwner(user.source_username, names, settings);
    if (!suggestion) continue;
    const key = suggestion.id + ':' + suggestion.slot;
    slots.set(key, slots.has(key) ? null : user.source_user_id);
    result[user.source_user_id] = suggestion;
    if (suggestion.slot > 1) owners.add(suggestion.id);
  }
  // Only numbered proposals depend on a paid or complimentary allowance.
  // Unknown billing cannot prevent a primary suggestion or a history merge.
  const limits = new Map<string, number>();
  const pending = [...owners];
  await Promise.all(
    Array.from({ length: Math.min(4, pending.length) }, async () => {
      while (pending.length && !stop.aborted) {
        const id = pending.shift()!;
        const access = await abortable(migrationAccess(service, id, settings, stop), stop).catch(
          () => null,
        );
        if (access) limits.set(id, access.limit);
      }
    }),
  );
  for (const user of candidates) {
    const suggestion = result[user.source_user_id];
    if (!suggestion) continue;
    const { id, slot } = suggestion;
    if (
      slots.get(id + ':' + slot) !== user.source_user_id ||
      (slot > 1 && slot > (limits.get(id) ?? 0)) ||
      service.mediaOwnerships
        .forOwner(id, settings)
        .some(
          (account) =>
            account.slot === slot &&
            account.account_id !==
              (account.kind === 'emby' ? user.source_user_id : user.target_user_id),
        ) ||
      service.mappings
        .getAllForDiscord(id, settings)
        .some(
          (mapping) =>
            (mapping.membership_slot ?? 1) === slot &&
            mapping.source_user_id !== user.source_user_id,
        ) ||
      (service.store.link(id, slot)?.remote_id ?? user.target_user_id) !== user.target_user_id
    )
      delete result[user.source_user_id];
  }
  return result;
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
  const requiresRole = !stripe && !complimentary && !!settings.discord_member_role_id;
  const tiers = settings.membership_tiers ?? DEFAULT_MEMBERSHIP_TIERS;
  const slots = (tier: string) => tiers.find(({ id }) => id === tier)?.account_limit ?? 0;
  const denied = {
    limit: 0,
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
  if (!complimentary && (stripe || !member) && service.reviewStripeMigrationMembership) {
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
    if (proof) service.verifyStripeMigrationMembership!(proof);
  };
  current();
  return { limit, manual: !limit && !member, assertCurrent: current };
}

export function carryMigrationFamily(
  service: Service,
  settings: Settings,
  source: string,
  target: string,
) {
  if (!service.profiles.get('emby', source, settings)?.family) return;
  const previous = service.profiles.get('jellyfin', target, settings);
  if (previous?.family) return;
  service.profiles.save(
    {
      kind: 'jellyfin',
      user_id: target,
      family: true,
      notes: previous?.notes ?? '',
      owner_name: previous?.owner_name ?? '',
    },
    settings,
    previous?.revision ?? '',
  );
}

// Selected proposals still belong to the exact Discord name and account from
// the preview. A user-edited owner is checked separately by immutable ID.
export async function confirmMigrationSuggestions(
  service: Service,
  suggestions: Record<string, MigrationOwnerSuggestion>,
  recipients: Record<string, string>,
  assignments: Record<string, { source_username: string }>,
  settings: Settings,
  guard?: () => void,
) {
  const result = new Map<string, string>();
  const pending = [...new Set(Object.values(recipients))];
  if (!pending.length) return result;
  const bot = service.bot;
  if (
    !settings.discord_enabled ||
    !bot ||
    (bot.authority && bot.authority() !== discordAuthority(settings))
  )
    throw new ServiceError('Connect the configured Discord server to link owners.');
  const selected = Object.entries(suggestions).filter(
    ([source, suggestion]) => recipients[source] === suggestion.id,
  );
  const proposedNames = new Map<string, string>();
  if (selected.length) {
    const roster = await bot.listIdentityMembers?.().catch(() => null);
    guard?.();
    if (!roster?.complete)
      throw new ServiceError('Discord member names are unavailable. Refresh the suggested owners.');
    const names = discordUsernameIndex(roster.members);
    for (const [source, suggestion] of selected) {
      const fresh = matchOwner(assignments[source]?.source_username ?? '', names, settings);
      if (
        fresh?.id !== suggestion.id ||
        fresh.username !== suggestion.username ||
        fresh.slot !== suggestion.slot
      )
        throw new ServiceError('A suggested Discord owner changed. Refresh the migration.');
      proposedNames.set(fresh.id, fresh.username);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(4, pending.length) }, async () => {
      while (pending.length) {
        guard?.();
        const id = pending.shift()!;
        const verified = await bot.recipientIdentity(id, false);
        guard?.();
        if (
          verified.id !== id ||
          (proposedNames.has(id) && proposedNames.get(id) !== verified.username)
        )
          throw new ServiceError('A Discord owner changed. Refresh the migration.');
        result.set(id, verified.username);
      }
    }),
  );
  return result;
}

export function migrationOccupiedSlots(
  service: Service,
  discordId: string,
  settings: Settings,
): MigrationOwnerMembership['occupied_slots'] {
  const slots = new Map<number, MigrationOwnerMembership['occupied_slots'][number]>();
  const occupy = (slot: number, kind: 'emby' | 'jellyfin', id: string) => {
    const row = slots.get(slot) ?? { slot };
    const key = kind === 'emby' ? 'emby_user_id' : 'jellyfin_user_id';
    if (row[key] && row[key] !== id)
      throw new ServiceError(
        'This owner has conflicting approved accounts in one slot. Review their identities before migrating.',
      );
    row[key] = id;
    slots.set(slot, row);
  };
  for (const account of service.mediaOwnerships.forOwner(discordId, settings))
    occupy(account.slot, account.kind, account.account_id);
  for (const link of service.store.linksForMember(discordId))
    occupy(link.membership_slot, 'jellyfin', link.remote_id);
  for (const mapping of service.mappings.getAllForDiscord(discordId, settings)) {
    occupy(mapping.membership_slot ?? 1, 'emby', mapping.source_user_id);
    if (mapping.target_user_id)
      occupy(mapping.membership_slot ?? 1, 'jellyfin', mapping.target_user_id);
  }
  return [...slots.values()].sort((a, b) => a.slot - b.slot);
}
