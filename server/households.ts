import { DEFAULT_MEMBERSHIP_TIERS } from './memberships.js';
import type { Service } from './service.js';
import type { MediaKind } from './media.js';
import type { StripeIntegration } from './stripe-integration.js';
import { readLifecycle, type HouseholdStage } from './household-lifecycle.js';

export interface HouseholdAccount {
  kind: MediaKind;
  account_id: string;
  username: string;
  slot: number;
  identity: 'confirmed' | 'mapped' | 'linked';
  access: 'owner_managed' | 'pending' | 'disabled_by_jellyport' | null;
}

/**
 * Resolve one household from authoritative relationship records. All providers
 * join on confirmed IDs and exact account numbers. Neither names nor a billing
 * candidate create a relationship. Keep private notes and keys out of this view.
 */
export function household(service: Service, stripe: StripeIntegration, discordId: string) {
  const { store, memberships, mappings, mediaOwnerships } = service;
  const settings = store.settings();
  const tiers = settings.membership_tiers ?? DEFAULT_MEMBERSHIP_TIERS;
  const membership = memberships.get(discordId, settings);
  const approved = mediaOwnerships.forOwner(discordId, settings);
  const accountMappings = mappings.getAllForDiscord(discordId, settings);
  const links =
    membership || !memberships.hasOtherScope(discordId, settings)
      ? store.linksForMember(discordId)
      : [];
  const billing = stripe.householdEvidence(discordId);
  const authority = service.discordAuthorityState(discordId, settings);
  const accounts = new Map<string, HouseholdAccount>();
  const key = (kind: MediaKind, id: string) => `${kind}:${id}`;
  for (const account of approved) {
    accounts.set(key(account.kind, account.account_id), {
      kind: account.kind,
      account_id: account.account_id,
      username: account.username,
      slot: account.slot,
      identity: 'confirmed',
      access: null,
    });
  }
  const addMapping = (kind: MediaKind, id: string, username: string, slot: number) => {
    if (!accounts.has(key(kind, id)))
      accounts.set(key(kind, id), {
        kind,
        account_id: id,
        username,
        slot,
        identity: 'mapped',
        access: null,
      });
  };
  for (const mapping of accountMappings) {
    addMapping(
      'emby',
      mapping.source_user_id,
      mapping.source_username,
      mapping.membership_slot ?? 1,
    );
    if (mapping.target_user_id)
      addMapping(
        'jellyfin',
        mapping.target_user_id,
        mapping.target_username,
        mapping.membership_slot ?? 1,
      );
  }
  for (const link of links) {
    const accountKey = key('jellyfin', link.remote_id);
    const existing = accounts.get(accountKey);
    accounts.set(accountKey, {
      kind: 'jellyfin',
      account_id: link.remote_id,
      username: link.username,
      slot: link.membership_slot,
      identity: existing?.identity ?? 'linked',
      access:
        link.pending_disabled !== null
          ? 'pending'
          : link.disabled_by_jellyport
            ? 'disabled_by_jellyport'
            : 'owner_managed',
    });
  }

  const list = [...accounts.values()];
  const pairs = [...new Set(list.map((account) => account.slot))]
    .sort((a, b) => a - b)
    .map((slot) => {
      const slotAccounts = list.filter((account) => account.slot === slot);
      const sources = slotAccounts.filter((account) => account.kind === 'emby');
      const targets = slotAccounts.filter((account) => account.kind === 'jellyfin');
      // A conflict stays visible in the account inventory. Never select the first of several IDs.
      const emby = sources.length === 1 ? sources[0] : undefined;
      const jellyfin = targets.length === 1 ? targets[0] : undefined;
      const conflict = sources.length > 1 || targets.length > 1;
      const family = slotAccounts.some(
        (account) =>
          service.profiles.get(account.kind, account.account_id, settings)?.family === true,
      );
      const assignment = jellyfin
        ? service.roles.getAssignment(jellyfin.account_id, settings)
        : null;
      const role =
        assignment && assignment.username === jellyfin?.username
          ? service.roles.get(assignment.role_id, settings)
          : null;
      const sourceServer =
        approved.find(
          (account) => account.kind === 'emby' && account.account_id === emby?.account_id,
        )?.server_id ?? store.serverIdentity('emby')?.id;
      const record =
        emby && sourceServer
          ? readLifecycle(store, {
              server_id: sourceServer,
              user_id: emby.account_id,
              username: emby.username,
            })
          : undefined;
      const sameTarget =
        !!record?.target_id &&
        record.target_id === jellyfin?.account_id &&
        (!record.target_server_id ||
          record.target_server_id ===
            (store.serverIdentity('jellyfin')?.id ??
              store.accountIdentityBinding('link', record.target_id)?.server_id));
      const state: HouseholdStage = conflict
        ? 'discovered'
        : record?.state === 'migrating'
          ? 'migrating'
          : sameTarget && record.last_synced_at
            ? record.state
            : jellyfin
              ? 'provisioned'
              : emby
                ? 'claimed'
                : 'discovered';
      return {
        slot,
        emby,
        jellyfin,
        family,
        role_id: role?.id ?? null,
        role_name: role?.name ?? null,
        state,
        conflict,
        last_synced_at: sameTarget ? record.last_synced_at : null,
        coverage: sameTarget ? record.coverage : null,
      };
    });
  return {
    pairs,
    discord_user_id: discordId,
    username:
      membership?.base_username ??
      accountMappings[0]?.discord_username ??
      billing.username ??
      links[0]?.username ??
      null,
    authority,
    membership: membership
      ? {
          access_mode: membership.access_mode,
          active: membership.active !== false,
          tier: tiers.find((tier) => tier.id === membership.tier_id)?.name ?? 'Subscription',
          account_limit: membership.account_limit,
          provision_jellyfin: membership.provision_jellyfin !== false,
        }
      : null,
    accounts: [...accounts.values()].sort(
      (a, b) => a.slot - b.slot || a.kind.localeCompare(b.kind),
    ),
    stripe: {
      customer_count: billing.customer_count,
      last_sync: billing.last_sync,
      complete: billing.complete,
      subscriptions: billing.subscriptions.map((subscription) => ({
        ...subscription,
        tier_name: tiers.find((tier) => tier.id === subscription.tier_id)?.name ?? null,
      })),
      invoice: authority === 'current' ? billing.invoice : null,
    },
  };
}
