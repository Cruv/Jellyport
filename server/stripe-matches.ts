import type { Settings } from './types.js';
import { DEFAULT_MEMBERSHIP_TIERS } from './memberships.js';
import type { IdentityDiscordMember } from './identity-review-types.js';
import type { StripeSnapshot, StripeSubscription } from './stripe-client.js';

type Match = {
  customer_id: string;
  customer_name: string;
  discord_user_id: string;
  username: string;
};
type Manual = { customer_id: string; customer_name: string; reason: string };
const key = (s?: string) => s?.trim().toLowerCase();

// Products can identify a tier for *matching* only. Billing enforcement still needs
// its own approved price mapping and complete, paid evidence.
export function stripeMatches(
  settings: Settings,
  data: StripeSnapshot,
  roster: IdentityDiscordMember[] | undefined,
  state: {
    links: { customer_id: string }[];
    price_tiers: { price_id: string; tier_id: string }[];
    excluded_customers?: string[];
  },
  now: number,
  unavailable?: string,
) {
  const auto: Match[] = [],
    matches: Match[] = [],
    manual: Manual[] = [];
  const rules = settings.onboarding_roles;
  const tiers = settings.membership_tiers ?? DEFAULT_MEMBERSHIP_TIERS;
  const prices = new Map(state.price_tiers.map((p) => [p.price_id, p.tier_id]));
  const products = new Map(data.products.filter((p) => p.active).map((p) => [p.id, key(p.name)]));
  const members = new Map(roster?.map((m) => [m.id, m]));
  const usernames = new Map<string, IdentityDiscordMember[]>();
  for (const m of members.values()) {
    const name = key(m.username);
    if (name) usernames.set(name, [...(usernames.get(name) ?? []), m]);
  }
  const linked = new Set(state.links.map((l) => l.customer_id));
  const skipped = new Set(state.excluded_customers);
  const customers = new Map<string, StripeSubscription[]>();
  for (const sub of data.subscriptions) {
    if (linked.has(sub.customer_id)) continue;
    const list = customers.get(sub.customer_id) ?? [];
    list.push(sub);
    customers.set(sub.customer_id, list);
  }
  for (const [customer_id, subscriptions] of customers) {
    const sub = subscriptions[0]!;
    const customer = {
      customer_id,
      customer_name: sub.customer_name?.trim() || 'Unnamed customer',
    };
    const review = (reason: string) => manual.push({ ...customer, reason });
    if (
      unavailable ||
      !roster ||
      !rules ||
      !settings.discord_enabled ||
      rules.guild_id !== settings.discord_guild_id
    ) {
      review(unavailable ?? 'Connect Discord and sync the paid roles.');
      continue;
    }
    if (skipped.has(customer_id)) {
      review('Previously unlinked. Choose a member to link again.');
      continue;
    }
    const item = sub.items[0];
    if (
      subscriptions.length !== 1 ||
      sub.items.length !== 1 ||
      !item ||
      item.quantity !== 1 ||
      sub.status !== 'active' ||
      sub.pause_collection ||
      sub.ended_at != null ||
      !(Number(item.current_period_end) > now / 1000) ||
      (item.current_period_start != null && item.current_period_start > now / 1000) ||
      (sub.cancel_at != null && sub.cancel_at <= now / 1000)
    ) {
      review('Review the subscription and paid tier.');
      continue;
    }
    const product = products.get(item.product_id);
    const named = tiers.filter((t) => product && key(t.name) === product);
    const tier = prices.get(item.price_id) ?? (named.length === 1 ? named[0]?.id : undefined);
    const ids = new Set(sub.identity_candidates.map((h) => h.discord_user_id));
    const id = sub.identity_candidates[0]?.discord_user_id;
    if (
      ids.size > 1 ||
      sub.identity_candidates.some((h) => h.guild_id !== undefined && h.guild_id !== rules.guild_id)
    ) {
      review('Resolve conflicting Discord details.');
      continue;
    }
    const hints = [key(sub.customer_name), key(sub.customer_email?.split('@')[0])];
    const candidates = new Set(hints.flatMap((h) => (h ? (usernames.get(h) ?? []) : [])));
    const who = id ? members.get(id) : candidates.size === 1 ? [...candidates][0] : undefined;
    if (!who || !who.username || !/^[1-9]\d{0,19}$/.test(who.id) || BigInt(who.id) >= 2n ** 64n) {
      review('Choose the Discord member.');
      continue;
    }
    const held = rules.tiers.filter((t) => who.roles.includes(t.role_id));
    if (
      !tier ||
      !tiers.some((t) => t.id === tier) ||
      held.length !== 1 ||
      held[0]?.tier_id !== tier
    ) {
      review('Review @' + who.username + ' and the paid tier.');
      continue;
    }
    const proven = sub.identity_candidates.some(
      (h) =>
        h.source === 'customer_metadata' ||
        h.source === 'subscription_metadata' ||
        (h.source === 'checkout_metadata' &&
          (h.field === 'discord_user_id' ||
            h.field === 'discord_id' ||
            (h.field === 'user_id' && h.guild_id === rules.guild_id))),
    );
    (proven ? auto : matches).push({
      ...customer,
      discord_user_id: who.id,
      username: who.username,
    });
  }
  return { auto, matches, manual };
}
