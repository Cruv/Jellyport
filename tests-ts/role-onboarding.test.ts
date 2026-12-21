import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DemoServers } from '../server/demo.js';
import { Service } from '../server/service.js';
import { Store, DEFAULT_SETTINGS } from '../server/store.js';
import { reconcileOnboarding, type OnboardingDelivery } from '../server/role-onboarding.js';

const owner = '100001',
  guild = '200001',
  tier = '300001',
  verified = '300002',
  tos = '300003',
  extra = '300004';
const roles = [verified, tos, tier];
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn();
  vi.restoreAllMocks();
});
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'jellyport-welcome-'));
  const media = new DemoServers();
  const created = new Map<string, string>();
  const delivered = new Map<string, string>();
  const live = { id: owner, username: 'new.member', roles: [...roles] };
  let store = new Store(dir);
  store.saveSettings({
    ...structuredClone(DEFAULT_SETTINGS),
    discord_enabled: true,
    discord_guild_id: guild,
    emby_url: 'http://emby.example.test',
    emby_api_key: 'synthetic-emby',
    jellyfin_url: 'http://jellyfin.example.test',
    jellyfin_api_key: 'synthetic-jellyfin',
    template_user_id: 'template',
    auto_provision: true,
    auto_create_new_subscribers: true,
    new_subscriber_source: 'mee6_roles',
    onboarding_roles: {
      guild_id: guild,
      verified_role_id: verified,
      tos_role_id: tos,
      tiers: [
        { tier_id: 'sloop', role_id: tier },
        { tier_id: 'galleon', role_id: extra },
      ],
    },
  });
  const bot = {
    status: () => ({ connected: true }),
    recipientIdentity: vi.fn(async (id: string) => ({ id, username: live.username })),
    validateRecipient: async () => {},
    membershipActive: vi.fn(async () => false),
    onboardingMember: vi.fn(async () => structuredClone(live)),
    sendCredentials: vi.fn(
      async (
        id: string,
        name: string,
        password: string,
        _url: string,
        _generic?: boolean,
        _copy?: string,
        delivery?: OnboardingDelivery,
      ) => {
        if (
          id !== owner ||
          delivery?.guild_id !== guild ||
          !delivery.role_ids.every((role) => live.roles.includes(role))
        )
          throw new Error('unqualified delivery');
        delivery.guard();
        delivered.set(name, password);
      },
    ),
  };
  function open() {
    const svc = new Service(store, {
      clientFactory: (...args) => {
        const client = media.factory(...args);
        const create = client.createUser.bind(client);
        client.createUser = async (name, password) => {
          created.set(name, password);
          return create(name, password);
        };
        return client;
      },
    });
    svc.bot = bot;
    return svc;
  }
  let service = open();
  cleanup.push(async () => {
    await service.stop();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  async function settle() {
    await Promise.allSettled([...service.jobTasks.values()]);
  }
  return {
    get store() {
      return store;
    },
    get service() {
      return service;
    },
    bot,
    media,
    live,
    created,
    delivered,
    settle,
    async restart() {
      await service.stop();
      store.close();
      store = new Store(dir);
      service = open();
    },
    async trigger(before: string[] = [], after = live.roles) {
      await service.onboardingRoleChange(owner, before, after, guild);
      await settle();
    },
  };
}

it('zero administrator actions for a new paid household, private delivery once for each of three covered accounts', async () => {
  const f = fixture();
  f.live.roles = [verified, tos, extra];
  await Promise.all([f.trigger(), f.trigger()]);
  await f.trigger();
  expect(f.store.subscriptions()[0]).toMatchObject({ status: 'applied', tier_id: 'galleon' });
  expect(f.store.jobCount()).toBe(1);
  expect([...f.created.keys()]).toEqual(['new.member', 'new.member_2', 'new.member_3']);
  expect(f.delivered.size).toBe(3);
  expect(f.bot.sendCredentials).toHaveBeenCalledTimes(3);
  for (const [name, password] of f.created) {
    expect(f.delivered.get(name) === password).toBe(true);
    expect(JSON.stringify([f.store.jobs(), f.store.subscriptions()]).includes(password)).toBe(
      false,
    );
  }
  expect(f.store.takeCredentials(f.store.jobs()[0]!.id)).toEqual([]);
  expect(f.bot.membershipActive).not.toHaveBeenCalled();
});
it('zero administrator actions after approved ownership, no password reset and additive independent history', async () => {
  const f = fixture();
  f.service.mediaOwnerships.save(
    [
      {
        kind: 'emby',
        server_id: 'demo-emby',
        account_id: 'e-alex',
        username: 'alex',
        discord_user_id: owner,
        slot: 1,
      },
    ],
    f.store.settings(),
  );
  await f.trigger();
  expect(f.store.subscriptions()[0]).toMatchObject({ status: 'applied' });
  const target = f.media.users.jellyfin.find((a) => a.Name === 'alex')!;
  expect(f.media.played[target.Id]).toEqual(new Set(['1', '2', '3']));
  expect(f.delivered.get('alex') === f.created.get('alex')).toBe(true);
  expect(f.delivered.size).toBe(1);
  await f.restart();
  await f.trigger();
  expect(f.store.jobCount()).toBe(1);
  expect(f.bot.sendCredentials).toHaveBeenCalledTimes(1);
});
it.each([verified, tos, tier])(
  'requires the missing role %s, tolerates any arrival order and recovers after restart',
  async (missing) => {
    const f = fixture();
    const first = roles.filter((role) => role !== missing);
    f.live.roles = first;
    await f.trigger();
    expect(f.store.jobCount()).toBe(0);
    await f.restart();
    f.live.roles = [...roles];
    if (missing === tier) await f.trigger(first);
    else await reconcileOnboarding(f.service);
    await f.settle();
    expect(f.store.jobCount()).toBe(1);
    expect(f.delivered.size).toBe(1);
  },
);
it('does not adopt the current roster, conflicting tiers, a different server or a substituted recipient', async () => {
  const f = fixture();
  await f.trigger(roles);
  await f.service.onboardingRoleChange(owner, [], roles, 'other');
  await f.trigger([], roles.concat(extra));
  expect(f.store.subscriptions()).toEqual([]);
  f.live.id = '100099';
  await f.trigger();
  expect(f.created.size).toBe(0);
  expect(f.store.jobCount()).toBe(0);
});
it('a matching name cannot transfer private history or provision over an existing account', async () => {
  const f = fixture();
  f.live.username = 'alex';
  await f.trigger();
  expect(f.store.subscriptions()[0]).toMatchObject({ status: 'failed' });
  expect(f.created.size).toBe(0);
  expect(f.store.jobCount()).toBe(0);
  expect(f.service.memberships.get(owner, f.store.settings())).toBeNull();
});
it('losing a role before the write prevents creation and retains the exact recovery event', async () => {
  const f = fixture();
  f.bot.onboardingMember
    .mockImplementationOnce(async () => structuredClone(f.live))
    .mockImplementationOnce(async () => structuredClone(f.live))
    .mockImplementation(async () => ({ ...f.live, roles: [tier, verified] }));
  await f.trigger();
  expect(f.created.size).toBe(0);
  expect(f.store.subscriptions()[0]).toMatchObject({
    status: 'failed',
    job_id: f.store.jobs()[0]!.id,
  });
  await f.trigger();
  expect(f.store.jobCount()).toBe(1);
});
it('role removal after creation withholds the DM and retains encrypted recovery for an administrator', async () => {
  const f = fixture();
  f.bot.onboardingMember.mockImplementation(async () => ({
    ...f.live,
    roles: f.created.size ? [tier, verified] : roles,
  }));
  await f.trigger();
  expect(f.created.size).toBe(1);
  expect(f.bot.sendCredentials).not.toHaveBeenCalled();
  expect(f.store.takeCredentials(f.store.jobs()[0]!.id)).toHaveLength(1);
  await f.trigger();
  expect(f.store.jobCount()).toBe(1);
});
it('holds uncertain sends through restart and never sends again', async () => {
  const f = fixture();
  f.bot.sendCredentials.mockRejectedValueOnce(new Error('synthetic timeout'));
  await f.trigger();
  await f.restart();
  await f.trigger();
  await reconcileOnboarding(f.service);
  expect(f.store.jobCount()).toBe(1);
  expect(f.bot.sendCredentials).toHaveBeenCalledTimes(1);
  expect(f.store.subscriptions()[0]).toMatchObject({ status: 'failed' });
});
it('a pending signup cannot inherit a new role policy after restart', async () => {
  const f = fixture();
  f.live.roles = [tier, verified];
  await f.trigger();
  const next = f.store.settings();
  next.onboarding_roles!.tos_role_id = '300009';
  f.store.saveSettings(next);
  f.live.roles.push('300009');
  await f.restart();
  await reconcileOnboarding(f.service);
  await f.settle();
  expect(f.store.jobCount()).toBe(0);
  expect(f.created.size).toBe(0);
});
it('a preapproved Emby link that changes owner before creation stops the job', async () => {
  const f = fixture();
  const assign = (id: string) =>
    f.service.mediaOwnerships.save(
      [
        {
          kind: 'emby',
          server_id: 'demo-emby',
          account_id: 'e-alex',
          username: 'alex',
          discord_user_id: id,
          slot: 1,
        },
      ],
      f.store.settings(),
    );
  assign(owner);
  f.bot.onboardingMember.mockImplementation(async () => {
    if (f.store.jobCount()) assign('999999');
    return structuredClone(f.live);
  });
  await f.trigger();
  expect(f.store.jobCount()).toBe(1);
  expect(f.store.subscriptions()[0]).toMatchObject({ status: 'failed' });
  expect(f.created.size).toBe(0);
  expect(f.delivered.size).toBe(0);
});
it('checks entitled numbered slots without Stripe or a shared subscriber role', async () => {
  const f = fixture();
  const { migrationAccess, eligibleSlot } = await import('../server/migration-entitlement.js');
  const billing = vi.fn(async () => {
    throw new Error('unexpected billing lookup');
  });
  f.service.reviewStripeMigrationMembership = billing;
  f.live.roles = [verified, tos, extra];
  const settings = f.store.settings();
  expect(eligibleSlot(f.service, settings, f.live, 3)).toBe(true);
  expect((await migrationAccess(f.service, owner, settings)).covers(3)).toBe(true);
  f.live.roles = [tier, verified];
  expect(eligibleSlot(f.service, settings, f.live, 1)).toBe(false);
  expect((await migrationAccess(f.service, owner, settings)).covers(1)).toBe(false);
  expect(billing).not.toHaveBeenCalled();
});
