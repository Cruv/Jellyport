import { BotError, BotManager, type BotService } from './bot.js';
import { discordAuthority } from './discord-authority.js';
import type { StripeSubscription } from './stripe-client.js';
import type { StripeIntegration, StripeIntegrationOptions } from './stripe-integration.js';
import { DEMO_COMMUNITY_SETTINGS } from './types.js';

// Crew has a paid plan but its two media usernames still need an owner.
// The new member has no approved billing or media links.
const households = [
  {
    id: '111111111111111111',
    username: 'crew_owner',
    display_name: 'Alex & Sam',
    customer: 'Crew0',
    name: 'Synthetic crew owner',
    plan: 'Crew',
  },
  {
    id: '222222222222222222',
    username: 'new_member',
    display_name: 'New member',
    customer: 'New0',
    name: 'Synthetic new member',
    plan: 'New',
  },
  {
    id: '444444444444444444',
    username: 'river',
    display_name: 'River',
    customer: 'River0',
    name: 'Synthetic River',
    plan: 'New',
  },
];

export class DemoBot extends BotManager {
  constructor(service: BotService) {
    super(service, {
      clientFactory: () => {
        throw new BotError('The demo cannot connect to Discord.');
      },
    });
  }

  override status() {
    return { ...super.status(), enabled: true, connected: true };
  }

  override authority() {
    return discordAuthority(DEMO_COMMUNITY_SETTINGS);
  }

  override async recipientIdentity(id: string) {
    const member = households.find((row) => row.id === id);
    if (!member) throw new BotError('Select a demo Discord member.');
    return { id, username: member.username };
  }

  override async listIdentityMembers() {
    return {
      members: households.map(({ id, username, display_name }) => ({
        id,
        username,
        display_name,
        roles: [DEMO_COMMUNITY_SETTINGS.discord_member_role_id],
      })),
      complete: true,
      fetched_at: new Date().toISOString(),
    };
  }

  override async searchMembers(query: string) {
    const term = query.trim().replace(/^@/, '').toLowerCase();
    const members = households
      .filter(({ id, username, display_name }) =>
        [id, username, display_name].some((value) => value.toLowerCase().includes(term)),
      )
      .map(({ id, username, display_name }) => ({
        id,
        username,
        display_name,
        nickname: null,
        membership_active: true,
      }));
    return { members, truncated: false };
  }

  override async membershipActive(id: string) {
    return households.some((member) => member.id === id);
  }

  override async activeMemberPage(after?: string) {
    return {
      members: households
        .filter(({ id }) => !after || id > after)
        .map(({ id, username }) => ({ id, username })),
    };
  }

  override async sendCredentials(id: string) {
    await this.recipientIdentity(id);
    return { content: '' };
  }

  override async sendCutover(
    owner: string,
    guild: string,
    _username: string,
    _url: string,
    guard: () => void,
  ) {
    if (guild !== DEMO_COMMUNITY_SETTINGS.discord_guild_id)
      throw new BotError('Select the demo server.');
    await this.recipientIdentity(owner);
    guard();
  }
}

// Model paid live-mode invoices locally. No Stripe client, key from the caller,
// transport, or clock drift between a review and its verification.
export function demoBillingClient(): NonNullable<StripeIntegrationOptions['clientFactory']> {
  const start = Math.floor(Date.now() / 1000) - 86400;
  const end = start + 30 * 86400;
  const subscriptions: StripeSubscription[] = households.map(({ id, customer, name, plan }) => ({
    id: 'sub_' + customer,
    customer_id: 'cus_' + customer,
    customer_name: name,
    customer_email: customer.toLowerCase() + '@example.test',
    status: 'active',
    created: start,
    collection_method: 'charge_automatically',
    pause_collection: false,
    cancel_at_period_end: false,
    latest_invoice_id: 'in_' + customer,
    items: [
      {
        id: 'si_' + customer,
        price_id: 'price_' + plan,
        product_id: 'prod_' + plan,
        quantity: 1,
        current_period_start: start,
        current_period_end: end,
      },
    ],
    identity_candidates: [
      { discord_user_id: id, source: 'subscription_metadata', field: 'discord_user_id' },
    ],
  }));
  return () => ({
    mode: 'live',
    snapshot: async () => ({
      mode: 'live',
      products: [
        { id: 'prod_Crew', name: 'Synthetic crew plan', active: true },
        { id: 'prod_New', name: 'Synthetic individual plan', active: true },
      ],
      subscriptions: structuredClone(subscriptions),
      completed_at: new Date().toISOString(),
    }),
    customerSubscriptions: async (id) =>
      structuredClone(subscriptions.filter(({ customer_id }) => id === customer_id)),
    checkoutIdentityCandidates: async () => [],
    paidPeriod: async (id) => {
      const subscription = subscriptions.find((row) => row.id === id);
      if (!subscription) return null;
      return {
        invoice_id: subscription.latest_invoice_id!,
        customer_id: subscription.customer_id,
        subscription_id: id,
        price_id: subscription.items[0]!.price_id,
        created: start,
        paid_at: start,
        start,
        end,
      };
    },
  });
}

export async function initializeDemoBilling(stripe: StripeIntegration) {
  const firstRun = !stripe.status().configured;
  if (firstRun)
    await stripe.configure({
      api_key: 'rk_live_SyntheticDemoOnly',
      sync_enabled: false,
      expected_revision: stripe.status().revision,
    });
  await stripe.sync();
  if (!stripe.status().price_tiers.length)
    await stripe.configure({
      sync_enabled: false,
      expected_revision: stripe.status().revision,
      price_tiers: [
        { price_id: 'price_Crew', tier_id: 'brigantine' },
        { price_id: 'price_New', tier_id: 'sloop' },
      ],
    });
  if (firstRun)
    await stripe.linkCustomer({
      customer_id: 'cus_Crew0',
      discord_user_id: households[0]!.id,
      expected_revision: stripe.status().revision,
    });
}
