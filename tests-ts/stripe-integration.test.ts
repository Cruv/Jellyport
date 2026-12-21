import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../server/store.js';
import { readRoleRoster } from '../server/role-roster.js';
import {
  StripeClient,
  StripeClientError,
  type StripeSnapshot,
  type StripeIdentityCandidate,
} from '../server/stripe-client.js';
import { StripeIntegration, type StripeIntegrationOptions } from '../server/stripe-integration.js';

const guild = '123456789012345678',
  member = '234567890123456789';
const key = 'rk_test_syntheticOnly123';
const resources: Array<{ store: Store; integration: StripeIntegration; directory: string }> = [];
function snapshot(count = 1): StripeSnapshot {
  return {
    mode: 'test',
    completed_at: '2026-10-20T12:00:00Z',
    products: [{ id: 'prod_Crew', name: 'Sloop Crewman Plan', active: true }],
    subscriptions: Array.from({ length: count }, (_, index) => ({
      id: `sub_${index}`,
      customer_id: `cus_${index}`,
      customer_name: index === 0 ? 'jim' : `member${index}`,
      customer_email: `member${index}@example.test`,
      status: 'active',
      collection_method: 'charge_automatically',
      pause_collection: false,
      cancel_at_period_end: false,
      items: [
        {
          id: `si_${index}`,
          price_id: 'price_Crew',
          product_id: 'prod_Crew',
          quantity: 1,
          current_period_end: 1_800_000_000,
        },
      ],
      identity_candidates: [],
    })),
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}
function fixture(overrides: StripeIntegrationOptions = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'jellyport-stripe-integration-'));
  const store = new Store(directory);
  store.saveSettings({ ...store.settings(), discord_guild_id: guild });
  let data = snapshot(),
    fail = false,
    clock = Date.parse('2026-10-20T12:00:00Z');
  const checkout = vi.fn(async (_subscriptionId: string): Promise<StripeIdentityCandidate[]> => []);
  const read = vi.fn(async () => {
    if (fail) throw new StripeClientError('forbidden');
    return structuredClone(data);
  });
  const memberLookup = vi.fn(async (id: string) => ({ id, username: 'jim' }));
  const integration = new StripeIntegration(store, {
    clientFactory: () => ({ mode: 'test', snapshot: read, checkoutIdentityCandidates: checkout }),
    resolveDiscordMember: memberLookup,
    now: () => clock,
    ...overrides,
  });
  resources.push({ store, integration, directory });
  const configure = (input: Partial<Parameters<StripeIntegration['configure']>[0]> = {}) =>
    integration.configure({
      api_key: key,
      sync_enabled: false,
      expected_revision: integration.status().revision,
      ...input,
    });
  return {
    store,
    integration,
    directory,
    read,
    checkout,
    memberLookup,
    configure,
    setData: (value: StripeSnapshot) => {
      data = value;
    },
    fail: () => {
      fail = true;
    },
    advance: (ms: number) => {
      clock += ms;
    },
  };
}
afterEach(async () => {
  for (const { store, integration, directory } of resources.splice(0)) {
    await integration.stop();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

const paid = '600001',
  otherPaid = '600002';
const memberAt = (index: number) => ({
  id: String(800_000 + index),
  username: `sailor${index}`,
  roles: [paid],
});
function matchingFixture(count: number, overrides: StripeIntegrationOptions = {}) {
  const roster = Array.from({ length: count }, (_, i) => memberAt(i));
  const listDiscordMembers = vi.fn(async () => structuredClone(roster));
  const f = fixture({ listDiscordMembers, ...overrides });
  f.store.saveSettings({
    ...f.store.settings(),
    discord_enabled: true,
    new_subscriber_source: 'mee6_roles',
    onboarding_roles: {
      guild_id: guild,
      verified_role_id: '600003',
      tos_role_id: '600004',
      tiers: [
        { tier_id: 'sloop', role_id: paid },
        { tier_id: 'galleon', role_id: otherPaid },
      ],
    },
  });
  const rows = snapshot(count);
  rows.products[0]!.name = 'Sloop';
  for (const [i, row] of rows.subscriptions.entries()) {
    row.customer_name = `Customer ${i}`;
    row.customer_email = `customer${i}@example.test`;
    row.identity_candidates = [
      { source: 'subscription_metadata', field: 'discord_id', discord_user_id: roster[i]!.id },
    ];
  }
  return { ...f, roster, listDiscordMembers, rows };
}

describe('matching Stripe customers to current Discord tier roles', () => {
  it.each(['failed', 'partial', 'missing roles'])(
    'keeps the billing snapshot but never links a %s Discord roster',
    async (failure) => {
      let complete = false;
      const listDiscordMembers = () =>
        readRoleRoster(
          () => 2,
          async () => {
            const page = [memberAt(0), memberAt(1)].map(({ id, username, roles }) => ({
              user: { id, username },
              roles,
            }));
            if (complete) return page;
            if (failure === 'failed') throw new Error('Synthetic Discord outage');
            if (failure === 'partial') return page.slice(0, 1);
            return [page[0], { user: page[1]!.user }];
          },
        );
      const { integration, configure, rows, setData } = matchingFixture(2, { listDiscordMembers });
      setData(rows);
      await configure();
      await integration.sync();
      expect(integration.status()).toMatchObject({
        subscription_count: 2,
        linked_customer_count: 0,
      });
      const review = await integration.matchReview();
      expect(review.matches).toEqual([]);
      expect(review.manual.map((r) => r.reason)).toEqual([
        expect.stringMatching(/Discord/),
        expect.stringMatching(/Discord/),
      ]);
      complete = true;
      await integration.sync();
      expect(integration.status().linked_customer_count).toBe(2);
    },
  );

  it('does not adopt an old roster response after tier authority changed during sync', async () => {
    const waiting = deferred<ReturnType<typeof memberAt>[]>();
    const listDiscordMembers = vi.fn(() => waiting.promise);
    const { integration, configure, rows, roster, store, setData } = matchingFixture(1, {
      listDiscordMembers,
    });
    setData(rows);
    await configure();
    const started = integration.sync();
    await vi.waitFor(() => expect(listDiscordMembers).toHaveBeenCalledOnce());
    const settings = store.settings();
    settings.onboarding_roles!.tiers[0]!.role_id = '700001';
    store.saveSettings(settings);
    waiting.resolve(roster);
    await started;
    expect(integration.approvedCustomerOwners()).toEqual([]);
  });

  it('links 59 proven IDs from 91 raw subscriptions, confirms 20 names once, and leaves 12 manual', async () => {
    const subscriptions = Array.from({ length: 91 }, (_, index) => {
      const { id, username } = memberAt(index);
      const metadata = index < 59 ? { discord_user_id: id } : undefined;
      return {
        object: 'subscription',
        id: `sub_${index}`,
        livemode: false,
        status: 'active',
        collection_method: 'charge_automatically',
        cancel_at_period_end: false,
        metadata: index % 2 === 0 ? metadata : undefined,
        customer: {
          id: `cus_${index}`,
          object: 'customer',
          livemode: false,
          name: index >= 59 && index < 69 ? username : `Customer ${index}`,
          email:
            index >= 69 && index < 79
              ? `${username}@example.test`
              : `customer${index}@example.test`,
          metadata: index % 2 === 1 ? metadata : undefined,
        },
        items: {
          has_more: false,
          data: [
            {
              id: `si_${index}`,
              quantity: 1,
              current_period_end: 1_800_000_000,
              price: { id: 'price_Crew', product: 'prod_Crew' },
            },
          ],
        },
      };
    });
    const transport = vi.fn(async (address: string, init: RequestInit) => {
      expect(init.method).toBe('GET');
      const path = new URL(address).pathname;
      const data =
        path === '/v1/subscriptions'
          ? subscriptions
          : path === '/v1/products'
            ? [{ id: 'prod_Crew', object: 'product', active: true, livemode: false, name: 'Sloop' }]
            : [];
      return Response.json({ object: 'list', has_more: false, data });
    });
    const { integration, store, configure, roster, memberLookup, listDiscordMembers } =
      matchingFixture(91, {
        clientFactory: (token) => new StripeClient(token, { requestGapMs: 0, transport }),
      });
    await configure();
    await integration.sync();
    expect(integration.status().linked_customer_count).toBe(59);
    expect(integration.subscriptions().map((row) => row.linked_discord_id)).toEqual(
      roster.map((m, i) => (i < 59 ? m.id : null)),
    );
    const review = await integration.matchReview();
    expect(review.matches.map((m) => m.discord_user_id).sort()).toEqual(
      roster
        .slice(59, 79)
        .map((m) => m.id)
        .sort(),
    );
    expect(review.manual.map((m) => m.customer_id).sort()).toEqual(
      Array.from({ length: 12 }, (_, i) => `cus_${79 + i}`).sort(),
    );
    await integration.confirmMatches(review.revision);
    expect(integration.status().linked_customer_count).toBe(79);
    await integration.sync();
    expect(integration.status().linked_customer_count).toBe(79);
    expect((await integration.matchReview()).matches).toEqual([]);
    expect(memberLookup).not.toHaveBeenCalled();
    expect(listDiscordMembers.mock.calls.length).toBeLessThanOrEqual(6);
    expect(store.jobs()).toEqual([]);
    expect(store.links()).toEqual([]);
    expect(store.membershipRecords()).toEqual([]);
    expect(store.subscriptions()).toEqual([]);
    const restored = new StripeIntegration(store);
    try {
      expect(restored.status().linked_customer_count).toBe(79);
    } finally {
      await restored.stop();
    }
  });

  it('links a completed MEE6 checkout with its own guild and current tier, never a foreign one', async () => {
    const { integration, configure, roster, rows, setData, checkout } = matchingFixture(2);
    for (const sub of rows.subscriptions) sub.identity_candidates = [];
    checkout.mockImplementation(async (id) => {
      const index = rows.subscriptions.findIndex((s) => s.id === id);
      return [
        {
          source: 'checkout_metadata',
          field: 'user_id',
          guild_id: index ? '543210' : guild,
          discord_user_id: roster[index]!.id,
        },
      ];
    });
    setData(rows);
    await configure();
    await integration.sync();
    expect(integration.subscriptions().map((s) => s.linked_discord_id)).toEqual([
      roster[0]!.id,
      null,
    ]);
  });

  it('uses an explicit price mapping before product names and never switches an approved owner on sync', async () => {
    const { integration, configure, roster, rows, setData } = matchingFixture(2);
    roster[1]!.roles = [otherPaid];
    await configure();
    await configure({ price_tiers: [{ price_id: 'price_Crew', tier_id: 'galleon' }] });
    setData(rows);
    await integration.sync();
    expect(integration.subscriptions().map((row) => row.linked_discord_id)).toEqual([
      null,
      roster[1]!.id,
    ]);
    roster[0]!.roles = [otherPaid];
    rows.subscriptions[1]!.identity_candidates[0]!.discord_user_id = roster[0]!.id;
    setData(rows);
    await integration.sync();
    expect(integration.subscriptions()[1]?.linked_discord_id).toBe(roster[1]!.id);
  });

  it('respects an explicit unlink across restarts and fresh syncs with the same identity evidence', async () => {
    const { store, integration, configure, rows, setData, listDiscordMembers, read, checkout } =
      matchingFixture(1);
    setData(rows);
    await configure();
    await integration.sync();
    expect(integration.status().linked_customer_count).toBe(1);
    integration.unlinkCustomer({
      customer_id: 'cus_0',
      expected_revision: integration.status().revision,
    });
    await integration.stop();
    const restarted = new StripeIntegration(store, {
      clientFactory: () => ({ mode: 'test', snapshot: read, checkoutIdentityCandidates: checkout }),
      listDiscordMembers,
      now: () => Date.parse('2026-10-21T12:00:00Z'),
    });
    try {
      await restarted.sync();
      expect(restarted.approvedCustomerOwners()).toEqual([]);
    } finally {
      await restarted.stop();
    }
  });

  it('withholds foreign, competing, expired, suspended, incomplete and ambiguous customer evidence', async () => {
    const { integration, configure, roster, rows, setData } = matchingFixture(12);
    const all = rows.subscriptions;
    all[0]!.identity_candidates[0]!.guild_id = '312345678901234567';
    all[1]!.identity_candidates.push({
      source: 'customer_metadata',
      discord_user_id: roster[0]!.id,
      field: 'discord_id',
    });
    all[2]!.items[0]!.current_period_end = 1_500_000_000;
    all[3]!.pause_collection = true;
    all[4]!.status = 'canceled';
    all[5]!.items[0]!.current_period_end = undefined;
    all[6]!.customer_id = all[7]!.customer_id;
    roster[8]!.roles = [paid, otherPaid];
    roster[9]!.roles = [];
    all[10]!.identity_candidates[0]!.discord_user_id = '400000001';
    all[11]!.identity_candidates = [
      {
        source: 'checkout_client_reference',
        field: 'client_reference_id',
        discord_user_id: roster[11]!.id,
      },
    ];
    setData(rows);
    await configure();
    await integration.sync();
    expect(integration.approvedCustomerOwners()).toEqual([]);
    expect((await integration.matchReview()).manual.length).toBeGreaterThan(0);
  });

  it('revalidates a bulk confirmation after a Discord rename without committing another candidate first', async () => {
    const { integration, configure, roster, rows, setData } = matchingFixture(2);
    for (const [i, row] of rows.subscriptions.entries()) {
      row.identity_candidates = [];
      row.customer_name = roster[i]!.username;
    }
    setData(rows);
    await configure();
    await integration.sync();
    const review = await integration.matchReview();
    expect(review.matches).toHaveLength(2);
    roster[1]!.username = 'renamed';
    await expect(integration.confirmMatches(review.revision)).rejects.toThrow(
      /changed|refresh|review/i,
    );
    expect(integration.approvedCustomerOwners()).toEqual([]);
  });
});

describe('read-only Stripe billing integration', () => {
  it('requires reduction review for older configured mappings with unknown remap history', async () => {
    const { store, configure } = fixture();
    await configure();
    await configure({ price_tiers: [{ price_id: 'price_Crew', tier_id: 'sloop' }] });
    const readState = () =>
      store.decrypt<Record<string, unknown>>(
        store.db.prepare('SELECT encrypted FROM stripe_integration_state WHERE id=1').get()!
          .encrypted as Uint8Array,
      );
    expect(readState().price_reduction_review_required).toBe(false);
    const cutovers = [
      { price_id: 'price_Crew', owners: [{ id: member, prior_slots: 3, scope: 'fixture' }] },
    ];
    const legacy: Record<string, unknown> = { ...readState(), price_cutovers: cutovers };
    delete legacy.price_reduction_review_required;
    store.db
      .prepare('UPDATE stripe_integration_state SET encrypted=? WHERE id=1')
      .run(store.encrypt(legacy));
    const restarted = new StripeIntegration(store);
    try {
      expect(readState()).toMatchObject({
        price_reduction_review_required: true,
        price_cutovers: cutovers,
      });
      expect(restarted.status().price_tiers).toEqual([
        { price_id: 'price_Crew', tier_id: 'sloop' },
      ]);
    } finally {
      await restarted.stop();
    }
  });

  it('projects only the exact owner’s approved Stripe inventory without customer PII', async () => {
    const { integration, configure, setData } = fixture();
    setData(snapshot(2));
    await configure({ price_tiers: [{ price_id: 'price_Crew', tier_id: 'sloop' }] });
    await integration.sync();
    await integration.linkCustomer({
      customer_id: 'cus_0',
      discord_user_id: member,
      expected_revision: integration.status().revision,
    });
    const result = integration.householdEvidence(member);
    expect(result).toMatchObject({
      customer_count: 1,
      complete: true,
      subscriptions: [{ id: 'sub_0', status: 'active' }],
    });
    expect(integration.householdEvidence('987654321')).toMatchObject({
      customer_count: 0,
      complete: false,
      subscriptions: [],
    });
    expect(JSON.stringify(result)).not.toMatch(/sub_1|cus_|example\.test/);
  });

  it('proposes MEE6 Checkout identities only for the configured Discord guild', async () => {
    const { integration, configure, setData } = fixture();
    const foreign = snapshot();
    foreign.subscriptions[0]!.identity_candidates = [
      {
        discord_user_id: member,
        source: 'checkout_metadata',
        field: 'user_id',
        guild_id: '999999999999999999',
      },
    ];
    setData(foreign);
    await configure();
    await integration.sync();
    expect(integration.subscriptions()[0]!.proposed_discord_id).toBeNull();
    const matching = snapshot();
    matching.subscriptions[0]!.identity_candidates = [
      {
        discord_user_id: member,
        source: 'checkout_metadata',
        field: 'user_id',
        guild_id: guild,
      },
    ];
    setData(matching);
    await integration.sync();
    expect(integration.subscriptions()[0]).toMatchObject({
      proposed_discord_id: member,
      linked_discord_id: null,
    });
  });
  it('encrypts billing details and keys, exposes no secrets in status, and makes no media account or membership changes', async () => {
    const { store, integration, directory, configure, checkout } = fixture();
    await configure();
    expect(integration.status()).toMatchObject({
      configured: true,
      mode: 'test',
      sync_enabled: false,
      review_only: true,
      last_sync: null,
    });
    expect(checkout).not.toHaveBeenCalled();
    await integration.sync();
    expect(integration.status()).toMatchObject({
      running: false,
      subscription_count: 1,
      last_error: null,
    });
    expect(integration.subscriptions()[0]).toMatchObject({
      customer_id: 'cus_0',
      customer_email: 'member0@example.test',
      linked_discord_id: null,
    });
    expect(JSON.stringify(integration.status())).not.toContain(key);
    expect(JSON.stringify(integration)).not.toContain(key);
    expect(JSON.stringify(integration.status())).not.toContain('member0@example.test');
    expect(store.jobs()).toEqual([]);
    expect(store.links()).toEqual([]);
    expect(store.membershipRecords()).toEqual([]);
    expect(store.subscriptions()).toEqual([]);
    store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const disk = readFileSync(join(directory, 'jellyport.db')).toString('utf8');
    for (const secret of [key, 'member0@example.test', 'Sloop Crewman Plan', 'cus_0'])
      expect(disk).not.toContain(secret);
    const restarted = new StripeIntegration(store);
    expect(restarted.status().subscription_count).toBe(1);
    await restarted.stop();
  });
  it('rejects full-access keys, stale configuration, malformed price maps and keyless automatic polling', async () => {
    const { integration, configure } = fixture();
    await expect(configure({ api_key: 'sk_live_syntheticOnly123' })).rejects.toThrow('restricted');
    await expect(configure({ api_key: '', sync_enabled: true })).rejects.toThrow('restricted');
    await configure();
    await expect(configure({ expected_revision: 'old-review' })).rejects.toThrow('changed');
    await expect(
      configure({ price_tiers: [{ price_id: 'price_Crew', tier_id: 'unknown' }] }),
    ).rejects.toThrow('configured');
    await expect(
      configure({
        price_tiers: [
          { price_id: 'price_Crew', tier_id: 'sloop' },
          { price_id: 'price_Crew', tier_id: 'brigantine' },
        ],
      }),
    ).rejects.toThrow('once');
  });
  it('shares overlapping sync work and reuses successful checkout identity discovery including empty results', async () => {
    const blocked = deferred<StripeSnapshot>();
    const { integration, configure, read, checkout } = fixture();
    await configure();
    read.mockImplementationOnce(() => blocked.promise);
    const first = integration.sync(),
      second = integration.sync();
    expect(first).toBe(second);
    expect(read).toHaveBeenCalledTimes(1);
    expect(integration.status().running).toBe(true);
    blocked.resolve(snapshot(3));
    await first;
    expect(checkout).toHaveBeenCalledTimes(3);
    await integration.sync();
    expect(checkout).toHaveBeenCalledTimes(3);
  });
  it('bounds checkout discovery and eventually fills missing identity lookups without restarting old work', async () => {
    const { integration, configure, checkout, setData } = fixture();
    setData(snapshot(125));
    await configure();
    await integration.sync();
    expect(checkout).toHaveBeenCalledTimes(100);
    await integration.sync();
    expect(checkout).toHaveBeenCalledTimes(125);
    expect(integration.subscriptions()).toHaveLength(125);
  });
  it('preserves the previous successful catalog and reviewed links when a later billing read fails', async () => {
    const { integration, configure, fail } = fixture();
    await configure();
    await integration.sync();
    await integration.linkCustomer({
      customer_id: 'cus_0',
      discord_user_id: member,
      expected_revision: integration.status().revision,
    });
    const last = integration.status().last_sync;
    fail();
    await expect(integration.sync()).rejects.toThrow('permission');
    expect(integration.status()).toMatchObject({
      last_sync: last,
      subscription_count: 1,
      linked_customer_count: 1,
    });
    expect(integration.status().last_error).toContain('permission');
    expect(integration.subscriptions()[0]?.linked_discord_id).toBe(member);
  });
  it('requires reviewed customer ownership and a fresh exact Discord identity; metadata and username hints never create a link', async () => {
    const { integration, configure, checkout, memberLookup } = fixture();
    checkout.mockResolvedValue([
      {
        discord_user_id: member,
        source: 'checkout_client_reference',
        field: 'client_reference_id',
      },
    ]);
    await configure();
    integration.recordDiscordHint({
      id: member,
      username: 'jim',
      tier: '',
      source_event: 'message-1',
    });
    await integration.sync();
    expect(integration.subscriptions()[0]).toMatchObject({
      proposed_discord_id: member,
      linked_discord_id: null,
    });
    expect(memberLookup).not.toHaveBeenCalled();
    memberLookup.mockResolvedValueOnce({ id: guild, username: 'someone-else' });
    await expect(
      integration.linkCustomer({
        customer_id: 'cus_0',
        discord_user_id: member,
        expected_revision: integration.status().revision,
      }),
    ).rejects.toThrow('verified');
    expect(integration.status().linked_customer_count).toBe(0);
    await integration.linkCustomer({
      customer_id: 'cus_0',
      discord_user_id: member,
      expected_revision: integration.status().revision,
    });
    expect(memberLookup).toHaveBeenLastCalledWith(member);
    expect(integration.subscriptions()[0]?.linked_discord_username).toBe('jim');
    await expect(
      integration.linkCustomer({
        customer_id: 'cus_0',
        discord_user_id: guild,
        expected_revision: integration.status().revision,
      }),
    ).rejects.toThrow('Unlink');
  });
  it('does not suggest contradictory identity fields or infer tier allowances from plan names', async () => {
    const { integration, configure, setData } = fixture();
    const data = snapshot();
    data.subscriptions[0]!.identity_candidates = [
      { discord_user_id: member, source: 'customer_metadata', field: 'discord_id' },
      { discord_user_id: guild, source: 'subscription_metadata', field: 'discord_id' },
    ];
    setData(data);
    await configure();
    await integration.sync();
    expect(integration.subscriptions()[0]).toMatchObject({
      proposed_discord_id: null,
      tier_id: null,
    });
    await configure({ api_key: '', price_tiers: [{ price_id: 'price_Crew', tier_id: 'sloop' }] });
    expect(integration.subscriptions()[0]?.tier_id).toBe('sloop');
  });
  it('checks Checkout identity even when customer or subscription metadata contains an ID and exposes paused collection', async () => {
    const { integration, configure, setData, checkout } = fixture();
    const data = snapshot();
    data.subscriptions[0]!.identity_candidates = [
      { discord_user_id: member, source: 'subscription_metadata', field: 'discord_id' },
    ];
    data.subscriptions[0]!.pause_collection = true;
    data.subscriptions[0]!.collection_method = 'send_invoice';
    checkout.mockResolvedValue([
      { discord_user_id: guild, source: 'checkout_metadata', field: 'discord_id' },
    ]);
    setData(data);
    await configure();
    await integration.sync();
    expect(checkout).toHaveBeenCalledTimes(1);
    expect(integration.subscriptions()[0]).toMatchObject({
      proposed_discord_id: null,
      identity_source: 'Conflicting Stripe identity fields; review required',
      pause_collection: true,
      collection_method: 'send_invoice',
    });
    await integration.sync();
    expect(checkout).toHaveBeenCalledTimes(1);
    expect(integration.subscriptions()[0]?.proposed_discord_id).toBeNull();
  });
  it('invalidates customer links, mappings and cached discoveries on key replacement and Discord server changes', async () => {
    const { store, integration, configure, checkout } = fixture();
    await configure();
    await integration.sync();
    await integration.linkCustomer({
      customer_id: 'cus_0',
      discord_user_id: member,
      expected_revision: integration.status().revision,
    });
    await configure({ api_key: '', price_tiers: [{ price_id: 'price_Crew', tier_id: 'sloop' }] });
    await configure({
      api_key: 'rk_test_replacementOnly456',
      price_tiers: [{ price_id: 'price_Crew', tier_id: 'sloop' }],
    });
    expect(integration.status()).toMatchObject({
      subscription_count: 0,
      linked_customer_count: 0,
      price_tiers: [],
    });
    await integration.sync();
    expect(checkout).toHaveBeenCalledTimes(2);
    store.saveSettings({ ...store.settings(), discord_guild_id: member });
    expect(integration.status()).toMatchObject({
      configured: true,
      sync_enabled: false,
      subscription_count: 0,
      linked_customer_count: 0,
    });
  });
  it('does not adopt a stale in-flight sync after configuration changes and rejects concurrent customer link review', async () => {
    const blocked = deferred<StripeSnapshot>();
    const { integration, configure, read } = fixture();
    await configure();
    await integration.sync();
    read.mockImplementationOnce(() => blocked.promise);
    const syncing = integration.sync();
    await expect(
      integration.linkCustomer({
        customer_id: 'cus_0',
        discord_user_id: member,
        expected_revision: integration.status().revision,
      }),
    ).rejects.toThrow('finish');
    const changed = configure({ api_key: 'rk_test_replacementOnly456' });
    blocked.resolve(snapshot(10));
    await expect(syncing).rejects.toThrow('preserved');
    await changed;
    expect(integration.status()).toMatchObject({ subscription_count: 0, running: false });
  });
  it('rejects a changed configuration during Discord identity verification and stale catalog links', async () => {
    const blocked = deferred<{ id: string; username: string }>();
    const { integration, configure, memberLookup, advance } = fixture();
    await configure();
    await integration.sync();
    memberLookup.mockImplementationOnce(() => blocked.promise);
    const linking = integration.linkCustomer({
      customer_id: 'cus_0',
      discord_user_id: member,
      expected_revision: integration.status().revision,
    });
    await configure({ api_key: '' });
    blocked.resolve({ id: member, username: 'jim' });
    await expect(linking).rejects.toThrow('changed');
    expect(integration.status().linked_customer_count).toBe(0);
    advance(25 * 60 * 60 * 1000);
    await expect(
      integration.linkCustomer({
        customer_id: 'cus_0',
        discord_user_id: member,
        expected_revision: integration.status().revision,
      }),
    ).rejects.toThrow('Refresh');
  });
  it('deduplicates trusted identity hints, bounds retained members and never treats a name hint as verified ownership', async () => {
    const { integration, configure } = fixture();
    await configure();
    integration.recordDiscordHint({
      id: member,
      username: 'jim',
      tier: '',
      source_event: 'message-1',
    });
    integration.recordDiscordHint({
      id: member,
      username: 'jim-new',
      tier: '',
      source_event: 'message-2',
    });
    integration.recordDiscordHint({
      id: member,
      username: 'jim',
      tier: '',
      source_event: 'message-1',
    });
    expect(integration.status().hints[0]?.username).toBe('jim-new');
    integration.recordDiscordHint({
      id: member,
      username: 'jim',
      tier: 'sloop',
      source_event: 'message-3',
    });
    await integration.sync();
    expect(integration.subscriptions()[0]).toMatchObject({
      proposed_discord_id: member,
      identity_source: 'MEE6 username hint; unverified',
      linked_discord_id: null,
    });
    for (let index = 0; index < 550; index++)
      integration.recordDiscordHint({
        id: `34567890123456${String(index).padStart(4, '0')}`,
        username: `member${index}`,
        tier: '',
        source_event: `new-${index}`,
      });
    expect(integration.status().hints).toHaveLength(500);
    expect(JSON.stringify(integration.status())).not.toContain('source_event');
  });
  it('aborts an active read promptly on stop', async () => {
    const started = deferred<void>();
    const { integration, configure } = fixture({
      clientFactory: () => ({
        mode: 'test',
        checkoutIdentityCandidates: async () => [],
        snapshot: (signal) => {
          started.resolve();
          return new Promise((_resolve, reject) => {
            signal!.addEventListener('abort', () => reject(new StripeClientError('cancelled')), {
              once: true,
            });
          });
        },
      }),
    });
    await configure();
    const read = integration.sync();
    await started.promise;
    const rejected = expect(read).rejects.toThrow('cancelled');
    await integration.stop();
    await rejected;
    expect(integration.status().running).toBe(false);
    await expect(integration.sync()).rejects.toThrow('stopping');
  });
  it('shows only a single shared known billing period end and never interprets it as paid access', async () => {
    const { integration, configure, setData } = fixture();
    const data = snapshot();
    data.subscriptions[0]!.items.push({
      ...data.subscriptions[0]!.items[0]!,
      id: 'si_second',
      current_period_end: 1_900_000_000,
    });
    setData(data);
    await configure();
    await integration.sync();
    expect(integration.subscriptions()[0]?.current_period_end).toBeNull();
    data.subscriptions[0]!.items[1]!.current_period_end =
      data.subscriptions[0]!.items[0]!.current_period_end;
    setData(data);
    await integration.sync();
    expect(integration.subscriptions()[0]?.current_period_end).toBe(
      new Date(1_800_000_000_000).toISOString(),
    );
    delete data.subscriptions[0]!.items[1]!.current_period_end;
    setData(data);
    await integration.sync();
    expect(integration.subscriptions()[0]?.current_period_end).toBeNull();
  });
  it('rejects malformed or overflowing Discord IDs and securely disconnects the read-only connection', async () => {
    const { integration, configure, store } = fixture();
    await configure();
    await integration.sync();
    for (const id of ['0', '012345678901234567', '18446744073709551616', '99999999999999999999']) {
      integration.recordDiscordHint({ id, username: 'jim', tier: '', source_event: `bad-${id}` });
      await expect(
        integration.linkCustomer({
          customer_id: 'cus_0',
          discord_user_id: id,
          expected_revision: integration.status().revision,
        }),
      ).rejects.toThrow('current member');
    }
    expect(integration.status().hints).toEqual([]);
    await integration.linkCustomer({
      customer_id: 'cus_0',
      discord_user_id: member,
      expected_revision: integration.status().revision,
    });
    await integration.disconnect({ expected_revision: integration.status().revision });
    expect(integration.status()).toMatchObject({
      configured: false,
      mode: null,
      sync_enabled: false,
      subscription_count: 0,
      linked_customer_count: 0,
      hints: [],
      price_tiers: [],
    });
    expect(integration.subscriptions()).toEqual([]);
    const saved = store.decrypt(
      store.db.prepare('SELECT encrypted FROM stripe_integration_state WHERE id=1').get()!
        .encrypted as Uint8Array,
    );
    expect(JSON.stringify(saved)).not.toContain(key);
    expect(JSON.stringify(saved)).not.toContain('member0@example.test');
  });
  it('finds a fresh suggested Discord member without approving ownership or mutating accounts', async () => {
    const { integration, store, configure, checkout, memberLookup } = fixture();
    checkout.mockResolvedValue([
      { discord_user_id: member, source: 'checkout_metadata', field: 'discord_id' },
    ]);
    await configure();
    await integration.sync();
    const before = integration.status();
    expect(
      await integration.resolveCandidate({
        customer_id: 'cus_0',
        expected_revision: before.revision,
      }),
    ).toEqual({ id: member, username: 'jim' });
    expect(memberLookup).toHaveBeenLastCalledWith(member);
    expect(integration.status()).toEqual(before);
    expect(integration.subscriptions()[0]?.linked_discord_id).toBeNull();
    expect(store.links()).toEqual([]);
    expect(store.membershipRecords()).toEqual([]);
    expect(store.jobs()).toEqual([]);
  });
  it('rejects missing or conflicting suggestions across every subscription belonging to a customer', async () => {
    const { integration, configure, setData, checkout, memberLookup } = fixture();
    const data = snapshot(2);
    data.subscriptions[1]!.customer_id = 'cus_0';
    checkout.mockImplementation(async (subscriptionId: string) => [
      {
        discord_user_id: subscriptionId === 'sub_0' ? member : guild,
        source: 'checkout_metadata',
        field: 'discord_id',
      },
    ]);
    setData(data);
    await configure();
    await integration.sync();
    await expect(
      integration.resolveCandidate({
        customer_id: 'cus_0',
        expected_revision: integration.status().revision,
      }),
    ).rejects.toThrow('no unique');
    expect(memberLookup).not.toHaveBeenCalled();
    await integration.disconnect({ expected_revision: integration.status().revision });
    checkout.mockResolvedValue([]);
    setData(snapshot());
    await configure();
    await integration.sync();
    await expect(
      integration.resolveCandidate({
        customer_id: 'cus_0',
        expected_revision: integration.status().revision,
      }),
    ).rejects.toThrow('no unique');
    expect(memberLookup).not.toHaveBeenCalled();
  });
  it('rejects a customer with contradictory metadata even when another subscription suggests one identity', async () => {
    const { integration, configure, setData, checkout, memberLookup } = fixture();
    const data = snapshot(2);
    data.subscriptions[1]!.customer_id = 'cus_0';
    data.subscriptions[0]!.identity_candidates = [
      { discord_user_id: guild, source: 'subscription_metadata', field: 'discord_id' },
    ];
    checkout.mockResolvedValue([
      { discord_user_id: member, source: 'checkout_metadata', field: 'discord_id' },
    ]);
    setData(data);
    await configure();
    await integration.sync();
    await expect(
      integration.resolveCandidate({
        customer_id: 'cus_0',
        expected_revision: integration.status().revision,
      }),
    ).rejects.toThrow('no unique');
    expect(memberLookup).not.toHaveBeenCalled();
  });
  it('rejects changed reviews, wrong member responses, stale data and active syncs when resolving suggestions', async () => {
    const { integration, configure, checkout, memberLookup, advance, read } = fixture();
    checkout.mockResolvedValue([
      { discord_user_id: member, source: 'checkout_metadata', field: 'discord_id' },
    ]);
    await configure();
    await integration.sync();
    const blocked = deferred<{ id: string; username: string }>();
    memberLookup.mockImplementationOnce(() => blocked.promise);
    const resolving = integration.resolveCandidate({
      customer_id: 'cus_0',
      expected_revision: integration.status().revision,
    });
    await configure({ api_key: '' });
    blocked.resolve({ id: member, username: 'jim' });
    await expect(resolving).rejects.toThrow('changed');
    memberLookup.mockResolvedValueOnce({ id: guild, username: 'wrong-member' });
    await expect(
      integration.resolveCandidate({
        customer_id: 'cus_0',
        expected_revision: integration.status().revision,
      }),
    ).rejects.toThrow('verified');
    const scan = deferred<StripeSnapshot>();
    read.mockImplementationOnce(() => scan.promise);
    const syncing = integration.sync();
    await expect(
      integration.resolveCandidate({
        customer_id: 'cus_0',
        expected_revision: integration.status().revision,
      }),
    ).rejects.toThrow('finish');
    scan.resolve(snapshot());
    await syncing;
    advance(25 * 60 * 60 * 1000);
    await expect(
      integration.resolveCandidate({
        customer_id: 'cus_0',
        expected_revision: integration.status().revision,
      }),
    ).rejects.toThrow('Refresh');
    expect(integration.status().linked_customer_count).toBe(0);
  });
});
