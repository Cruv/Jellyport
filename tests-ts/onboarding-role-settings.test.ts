import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { DemoServers } from '../server/demo.js';
import { discordAuthority } from '../server/discord-authority.js';
import { createApp } from '../server/main.js';
import { NewSubscriberPolicy } from '../server/new-subscriber-policy.js';
import { validateSettings } from '../server/settings.js';
import { Store } from '../server/store.js';
import { DEFAULT_SETTINGS, type OnboardingRoles, type Settings } from '../server/types.js';

const guild = '123456';
const mapping: OnboardingRoles = {
  guild_id: guild,
  verified_role_id: '122001',
  tos_role_id: '122002',
  tiers: [
    { tier_id: 'sloop', role_id: '122003' },
    { tier_id: 'brigantine', role_id: '122004' },
  ],
};
const configured: Settings = {
  ...structuredClone(DEFAULT_SETTINGS),
  discord_enabled: true,
  discord_bot_token: 'synthetic-only',
  discord_guild_id: guild,
  discord_admin_role_id: '122005',
  discord_emby_role_id: '122006',
  discord_jellyfin_role_id: '122007',
  discord_member_role_id: '122008',
};
const active: Settings = {
  ...configured,
  new_subscriber_source: 'mee6_roles',
  auto_provision: true,
  auto_create_new_subscribers: true,
  onboarding_roles: mapping,
};
const options = {
  guild_id: guild,
  roles: [
    { id: '122001', name: '✓ Verified Crewmember' },
    { id: '122002', name: '☠ Blackbeard ToS' },
    { id: '122003', name: '⚓ Paid' },
    { id: '122004', name: '⚓ Paid' },
  ],
};
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0)) await close();
});
const temp = () => mkdtempSync(join(tmpdir(), 'jellyport-roles-test-'));

it('requires the current guild and exact, distinct roles for each selected tier only', () => {
  expect(() => validateSettings(active)).not.toThrow();
  const paused = { ...configured, new_subscriber_source: 'mee6_roles' };
  expect(() => validateSettings(paused)).not.toThrow();
  for (const key of ['auto_provision', 'auto_create_new_subscribers', 'auto_disable'])
    expect(() => validateSettings({ ...paused, [key]: true })).toThrow(/MEE6/);
  for (const patch of [
    { guild_id: '999999' },
    { tiers: [] },
    { another_role_id: '122009' },
    { verified_role_id: 122001 },
    ...[
      '0122001',
      '1',
      guild,
      '18446744073709551616',
      '122005',
      '122006',
      '122007',
      '122002',
      '122003',
    ].map((verified_role_id) => ({ verified_role_id })),
    ...[
      { tier_id: 'bad', role_id: '122009' },
      { tier_id: 'sloop', role_id: '122009' },
      { tier_id: 'galleon', role_id: '122003' },
      { tier_id: 'galleon', role_id: '122009', extra: true },
      { tier_id: 'galleon', role_id: '122005' },
    ].map((extra) => ({ tiers: [...mapping.tiers, extra] })),
  ])
    expect(() =>
      validateSettings({ ...active, onboarding_roles: { ...mapping, ...patch } }),
    ).toThrow();
  const overlap = { ...active, discord_member_role_id: '122003' };
  expect(() => validateSettings(overlap)).not.toThrow();
  expect(() => validateSettings({ ...overlap, discord_role_events: true })).toThrow(/distinct/);
});

it('binds activation only to active onboarding roles, exact tiers and their slot limits across restarts', () => {
  const directory = temp();
  let store = new Store(directory);
  try {
    const activation = () => new NewSubscriberPolicy(store).activation(store.settings())!;
    store.saveSettings(active);
    const first = activation();
    const reordered = { ...mapping, tiers: [...mapping.tiers].reverse() };
    store.saveSettings({ ...active, onboarding_roles: reordered, password_length: 16 });
    store.close();
    store = new Store(directory);
    expect(activation()).toEqual(first);
    const changes = [
      { ...mapping, verified_role_id: '122009' },
      { ...mapping, tos_role_id: '122010' },
      { ...mapping, tiers: [{ tier_id: 'brigantine', role_id: '122003' }] },
      { ...mapping, tiers: [{ tier_id: 'sloop', role_id: '122003' }] },
    ];
    for (const roles of changes) {
      const previous = activation();
      store.saveSettings({ ...active, onboarding_roles: roles });
      expect(activation().revision).not.toBe(previous.revision);
    }
    const previous = activation();
    store.saveSettings({
      ...store.settings(),
      membership_tiers: active.membership_tiers!.map((tier) => ({
        ...tier,
        account_limit: tier.id === 'sloop' ? 2 : tier.account_limit,
      })),
    });
    expect(activation().revision).not.toBe(previous.revision);
    expect(() => new NewSubscriberPolicy(store).assertActive(active, first.revision)).toThrow(
      /policy changed/,
    );
    for (const source of ['trusted_messages', 'stripe'] as const) {
      const legacy = {
        ...configured,
        new_subscriber_source: source,
        auto_provision: true,
        auto_create_new_subscribers: true,
      };
      store.saveSettings(legacy);
      const original = activation();
      store.saveSettings({ ...legacy, onboarding_roles: mapping });
      expect(activation()).toEqual(original);
    }
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

const rolePath = '/api/discord/onboarding-roles';
async function fixture() {
  const directory = temp();
  const servers = new DemoServers();
  const identity = {
    serverId: 'demo-jellyfin',
    userId: 'test-admin',
    username: 'admin',
    accessToken: 'synthetic-session',
  };
  const app = await createApp({
    dataDir: directory,
    demo: false,
    secureCookie: false,
    clientFactory: servers.factory,
    authClient: {
      authenticate: async () => identity,
      validateSession: async () => identity,
      signOut: async () => {},
      validateApiKey: async () => ({ serverId: 'demo-jellyfin', apiKeyName: 'test' }),
    },
  });
  cleanup.push(async () => {
    await app.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const { store, service, bot, stripe } = app.jellyport;
  const pending = store.ensureAuthState();
  if (pending.kind !== 'pending') throw new Error('Expected isolated pairing');
  store.completeAuth(
    pending.generation,
    {
      kind: 'configured',
      serverId: 'demo-jellyfin',
      serverUrl: 'http://jellyfin.example',
      apiKeyName: 'test',
    },
    () => ({
      ...structuredClone(configured),
      jellyfin_url: 'http://jellyfin.example',
      jellyfin_api_key: 'synthetic-service',
    }),
  );
  vi.spyOn(bot, 'applySettings').mockResolvedValue(undefined);
  const roles = vi.fn(async () => structuredClone(options));
  const authority = vi.fn(() => discordAuthority(configured));
  service.bot = {
    authority,
    onboardingRoles: roles,
    status: () => ({ connected: true }),
    recipientIdentity: async (id) => ({ id, username: 'test' }),
    validateRecipient: async () => {},
    sendCredentials: async () => {},
    membershipActive: async () => true,
  };
  const session = await app.inject('/api/session');
  const login = await app.inject({
    method: 'POST',
    url: '/api/login',
    headers: {
      cookie: 'jellyport_session=' + session.cookies[0]!.value,
      'x-csrf-token': session.json().csrf_token,
    },
    payload: { username: 'admin', password: 'synthetic' },
  });
  expect(login.statusCode).toBe(200);
  const headers = {
    cookie: 'jellyport_session=' + login.cookies[0]!.value,
    'x-csrf-token': login.json().csrf_token,
  };
  const save = (changes: Record<string, unknown>, authority_review_token?: string) => {
    const revisions = store.settingRevisions();
    return app.inject({
      method: 'PUT',
      url: '/api/settings',
      headers,
      payload: {
        changes,
        authority_review_token,
        expected_revisions: Object.fromEntries(
          Object.keys(changes).map((key) => [key, revisions[key] ?? '0']),
        ),
      },
    });
  };
  return {
    app,
    store,
    service,
    stripe,
    authority,
    roles,
    headers,
    save,
    read: () => app.inject({ url: rolePath, headers }),
  };
}
const enable = {
  new_subscriber_source: 'mee6_roles',
  auto_provision: true,
  auto_create_new_subscribers: true,
  onboarding_roles: mapping,
};

it('requires an authenticated administrator and discards changed bot, guild or role-list authority', async () => {
  const { app, store, read, roles, authority } = await fixture();
  expect((await app.inject(rolePath)).statusCode).toBe(401);
  expect(roles).not.toHaveBeenCalled();
  roles.mockResolvedValueOnce({
    ...options,
    roles: [
      ...options.roles,
      { id: guild, name: 'everyone' },
      { id: '122005', name: 'admin' },
      { id: '122006', name: 'tag' },
      { id: '122007', name: 'other tag' },
    ],
  });
  const list = await read();
  expect(list.statusCode, list.body).toBe(200);
  expect(list.json()).toEqual(options);
  expect(list.headers['cache-control']).toBe('no-store');
  roles.mockResolvedValueOnce({ ...options, guild_id: '999999' });
  expect((await read()).statusCode).toBe(400);
  roles.mockResolvedValueOnce({ ...options, roles: [...options.roles, options.roles[0]!] });
  expect((await read()).statusCode).toBe(400);
  roles.mockImplementationOnce(async () => {
    authority.mockReturnValue('other-bot-authority');
    return options;
  });
  expect((await read()).statusCode).toBe(400);
  expect(store.settings().onboarding_roles).toBeUndefined();
});

it('reviews the authority change, verifies selected IDs and stores only the chosen settings', async () => {
  const { app, store, save, roles, headers } = await fixture();
  store.saveLink('400001', 'existing', 'j-existing');
  const review = await app.inject({
    method: 'POST',
    url: '/api/discord/authority/review',
    headers,
    payload: { new_subscriber_source: 'mee6_roles' },
  });
  expect(review.statusCode, review.body).toBe(200);
  expect(review.json().affected).toHaveLength(1);
  expect((await save(enable)).statusCode).toBe(400);
  const saved = await save(enable, review.json().review_token);
  expect(saved.statusCode, saved.body).toBe(200);
  expect(saved.json().onboarding_roles).toEqual(mapping);
  expect(saved.body).not.toContain('synthetic-only');
  expect(saved.body).not.toContain('synthetic-service');
  expect(saved.json().field_revisions.onboarding_roles).toBeTruthy();
  expect(store.jobCount()).toBe(0);
  expect(store.link('400001')?.remote_id).toBe('j-existing');
  roles.mockClear();
  expect((await save({ password_length: 14 })).statusCode).toBe(200);
  expect(roles).not.toHaveBeenCalled();
  roles.mockResolvedValueOnce({ ...options, roles: [] });
  expect((await save({ auto_disable: true })).statusCode).toBe(400);
  expect(store.settings().auto_disable).toBe(false);
  expect((await save({ onboarding_roles: null })).statusCode).toBe(400);
  expect(
    (
      await save({
        auto_provision: false,
        auto_create_new_subscribers: false,
        onboarding_roles: null,
      })
    ).statusCode,
  ).toBe(200);
  expect(store.settings().onboarding_roles).toBeUndefined();
});

it('rejects removed or replaced same-name roles and Stripe cleanup selections', async () => {
  const { save, roles, store, stripe } = await fixture();
  roles.mockResolvedValueOnce({
    ...options,
    roles: options.roles.map((role) => (role.id === '122001' ? { ...role, id: '122011' } : role)),
  });
  expect((await save(enable)).statusCode).toBe(400);
  const status = stripe.status();
  vi.spyOn(stripe, 'status').mockReturnValue({
    ...status,
    role_cleanup: { ...status.role_cleanup, enabled: true, role_ids: ['122002'] },
  });
  const rejected = await save(enable);
  expect(rejected.statusCode).toBe(400);
  expect(rejected.body).toContain('Stripe cleanup');
  expect(store.settings().new_subscriber_source).toBe('trusted_messages');
  expect(store.settings().onboarding_roles).toBeUndefined();
});

it('retains unrelated concurrent changes and rejects stale role revisions after a deferred read', async () => {
  const { save, roles, store } = await fixture();
  roles.mockImplementationOnce(async () => {
    store.saveSettings({ ...store.settings(), password_length: 18 });
    return options;
  });
  const result = await save(enable);
  expect(result.statusCode, result.body).toBe(200);
  expect(store.settings().password_length).toBe(18);
  const winner = { ...mapping, tiers: [mapping.tiers[0]!] };
  roles.mockImplementationOnce(async () => {
    store.saveSettings({ ...store.settings(), onboarding_roles: winner });
    return options;
  });
  const loser = await save({ onboarding_roles: { ...mapping, tiers: [mapping.tiers[1]!] } });
  expect(loser.statusCode, loser.body).toBe(409);
  expect(loser.json().conflicts).toContain('onboarding_roles');
  expect(store.settings().onboarding_roles).toEqual(winner);
});
