import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { DemoServers } from '../server/demo.js';
import { discordAuthority } from '../server/discord-authority.js';
import { saveLifecycle } from '../server/household-lifecycle.js';
import type { IdentityDiscordMember } from '../server/identity-review-types.js';
import {
  discoverMigrationPlan,
  saveMigrationDecisions,
  type MigrationPlan,
} from '../server/migration-plan.js';
import { Service } from '../server/service.js';
import { Store } from '../server/store.js';
import { DEMO_COMMUNITY_SETTINGS as defaults } from '../server/types.js';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});
const account = (Name: string, Id = 'e-' + Name) => ({
  Id,
  Name,
  Policy: { IsAdministrator: false, IsDisabled: false },
});
const discord = (username: string, id: string): IdentityDiscordMember => ({
  id,
  username,
  roles: [defaults.discord_member_role_id],
});
const skip = (plan: MigrationPlan, id: string) => ({
  source_user_id: id,
  decision: 'skipped' as const,
  revision: plan.rows.find((r) => r.source_user_id === id)!.revision,
});
function fixture(names: string[], members: IdentityDiscordMember[] = []) {
  const directory = mkdtempSync(join(tmpdir(), 'jellyport-plan-discovery-'));
  const servers = new DemoServers();
  servers.users.emby = names.map((name) => account(name));
  let store = new Store(directory);
  store.saveSettings(structuredClone(defaults));
  const pending = store.ensureAuthState();
  if (pending.kind !== 'pending') throw new Error('Expected synthetic setup.');
  store.completeAuth(
    pending.generation,
    {
      kind: 'configured',
      serverId: 'demo-jellyfin',
      serverUrl: defaults.jellyfin_url,
      apiKeyName: 'synthetic',
    },
    (settings) => settings,
  );
  const calls: string[] = [];
  const bot = {
    status: () => ({ connected: true }),
    authority: () => discordAuthority(defaults),
    recipientIdentity: vi.fn(async (id: string) => ({ id, username: 'unused' })),
    validateRecipient: vi.fn(async () => {}),
    sendCredentials: vi.fn(async () => {}),
    membershipActive: vi.fn(async () => true),
    listIdentityMembers: vi.fn(async () => ({
      members,
      complete: true,
      fetched_at: new Date().toISOString(),
    })),
  };
  const billing = vi.fn(async () => {
    throw new Error('Billing must not run in discovery.');
  });
  function open() {
    const service = new Service(store, {
      clientFactory: (...args) => {
        const api = servers.factory(...args);
        return new Proxy(api, {
          get(target, property, receiver) {
            const value = Reflect.get(target, property, receiver);
            if (typeof value !== 'function') return value;
            return (...params: unknown[]) => {
              calls.push(args[2] + '.' + String(property));
              return Reflect.apply(value, target, params);
            };
          },
        });
      },
    });
    service.bot = bot;
    service.reviewStripeMigrationMembership = billing;
    return service;
  }
  let service = open();
  cleanup.push(async () => {
    await service.stop();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    get service() {
      return service;
    },
    get store() {
      return store;
    },
    calls,
    bot,
    servers,
    billing,
    async restart() {
      await service.stop();
      store.close();
      store = new Store(directory);
      service = open();
    },
    discover: () => discoverMigrationPlan(service),
  };
}

it('builds the entire plan in one roster pass, isolating bad rows without reading private media', async () => {
  const names = Array.from({ length: 215 }, (_, i) => 'member-' + i);
  const f = fixture([...names, 'invalid/name', 'disabled', 'Member template']);
  for (const name of names) f.servers.users.jellyfin.push(account(name, 'j-' + name));
  f.servers.users.jellyfin.push({
    ...account('disabled', 'j-off'),
    Policy: { IsAdministrator: false, IsDisabled: true },
  });
  f.servers.users.emby[0]!.ConnectUserName = 'private@example.invalid';
  const plan = await f.discover();
  expect(plan.rows).toHaveLength(218);
  expect(plan.rows.filter((row) => row.confidence === 'high')).toHaveLength(215);
  expect(plan.rows.find((row) => row.source_username === 'member-0')).toMatchObject({
    basis: 'jellyfin',
    owner: null,
    target_user_id: 'j-member-0',
  });
  expect(
    plan.rows.filter((row) => row.confidence === 'blocked').map((row) => row.source_username),
  ).toEqual(['disabled', 'invalid/name']);
  expect(plan.rows.find((row) => row.history_only)).toMatchObject({
    username: 'Member template',
    confidence: 'exception',
    owner: null,
  });
  expect(f.calls.sort()).toEqual(
    ['emby', 'jellyfin'].flatMap((provider) =>
      ['close', 'systemInfo', 'systemInfo', 'users'].map((method) => provider + '.' + method),
    ),
  );
  expect(f.bot.listIdentityMembers).toHaveBeenCalledTimes(1);
  expect(f.bot.recipientIdentity).not.toHaveBeenCalled();
  expect(f.billing).not.toHaveBeenCalled();
  const encoded = JSON.stringify(plan);
  expect(encoded).not.toContain('private@example.invalid');
  expect(encoded.length).toBeLessThan(400 * plan.rows.length);
  const row = f.store.db.prepare('SELECT * FROM migration_plans').get()!;
  expect(Buffer.from(row.encrypted as Uint8Array).includes('member-0')).toBe(false);
  expect(f.store.decrypt(row.encrypted as Uint8Array)).toMatchObject({
    plan: { revision: plan.revision },
  });
  f.servers.users.emby.reverse();
  expect(await f.discover()).toEqual(plan);
});

it('keeps a newcomer found after first discovery out of bulk approval across restarts', async () => {
  const members = [discord('established', '110001')];
  const f = fixture(['guest03', 'established'], members);
  const first = await f.discover();
  expect(first.rows.find((row) => row.source_username === 'guest03')?.owner).toBeNull();
  const joined_at = new Date(Date.now() - 24 * 60 * 60_000).toISOString();
  members.push({ ...discord('guest03', '110002'), joined_at });
  const second = await f.discover();
  expect(second.rows.find((row) => row.source_username === 'established')?.confidence).toBe('high');
  expect(second.rows.find((row) => row.source_username === 'guest03')).toMatchObject({
    confidence: 'exception',
    owner: { id: '110002', joined_at },
  });
  await f.restart();
  expect(await f.discover()).toEqual(second);
});

it('never promotes duplicate or Unicode-expanded name conflicts as case-only matches', async () => {
  const f = fixture(['storm', 'strasse']);
  f.servers.users.jellyfin.push(
    account('Storm', 'j-one'),
    account('STORM', 'j-two'),
    account('Straße', 'j-three'),
  );
  expect((await f.discover()).rows.every((r) => r.confidence === 'blocked')).toBe(true);
});

it('distinguishes actual usernames and entitled slots from variants, nicknames, display names and collisions', async () => {
  const members = [
    discord('crew', '110001'),
    discord('crew_3', '110002'),
    discord('other.name', '110003'),
    { ...discord('newbie', '110004'), nickname: 'Captain' },
    { ...discord('helper', '110005'), display_name: 'Sailor' },
    { ...discord('one', '110006'), nickname: 'Shared' },
    { ...discord('two', '110007'), display_name: 'Shared' },
  ];
  const f = fixture(
    ['crew', 'crew_2', 'crew_3', 'other_name', 'Captain', 'Sailor', 'Shared', 'newbie_2', 'river'],
    members,
  );
  f.service.memberships.save(
    { discord_user_id: '110001', base_username: 'crew', tier_id: 'brigantine', account_limit: 2 },
    f.store.settings(),
  );
  const byName = async () =>
    Object.fromEntries((await f.discover()).rows.map((r) => [r.source_username, r]));
  const rows = await byName();
  expect(rows.crew).toMatchObject({
    confidence: 'high',
    basis: 'discord',
    owner: { id: '110001', slot: 1 },
  });
  expect(rows.crew_2).toMatchObject({
    confidence: 'high',
    basis: 'numbered',
    owner: { id: '110001', slot: 2 },
  });
  expect(rows.crew_3).toMatchObject({
    confidence: 'high',
    basis: 'discord',
    owner: { id: '110002', slot: 1 },
  });
  expect(rows.other_name).toMatchObject({
    confidence: 'exception',
    basis: 'normalized',
    owner: { id: '110003' },
  });
  expect(rows.Captain).toMatchObject({
    confidence: 'exception',
    basis: 'nickname',
    owner: { id: '110004' },
  });
  expect(rows.Sailor).toMatchObject({
    confidence: 'exception',
    basis: 'display',
    owner: { id: '110005' },
  });
  for (const name of ['Shared', 'newbie_2'])
    expect(rows[name]).toMatchObject({ confidence: 'exception', owner: null, basis: 'none' });
  expect(rows.newbie_2?.reason).toEqual(
    '@newbie has 1 covered account. Edit to choose another owner.',
  );
  expect(rows.river).toMatchObject({ confidence: 'high', basis: 'jellyfin', owner: null });
  members[0]!.roles = [];
  expect((await byName()).crew_2).toMatchObject({ confidence: 'exception', owner: null });
  f.bot.listIdentityMembers.mockResolvedValue({ members, complete: false, fetched_at: '' });
  expect((await byName()).crew).toMatchObject({ confidence: 'exception', owner: null });
  expect(f.billing).not.toHaveBeenCalled();
  expect(f.bot.membershipActive).not.toHaveBeenCalled();
  expect(f.service.mediaOwnerships.list(f.store.settings())).toEqual([]);
});

it('honors exact saved mappings and owners, blocks conflicting assignments, and does not silently redirect replacements', async () => {
  const f = fixture(
    ['alias', 'river', 'crew', 'taken'],
    [discord('crew', '110001'), discord('taken', '110002')],
  );
  const settings = f.store.settings();
  f.service.mappings.save(
    {
      source_user_id: 'e-alias',
      source_username: 'alias',
      target_user_id: 'j-river',
      target_username: 'river',
      discord_user_id: null,
      discord_username: null,
    },
    settings,
  );
  f.service.mediaOwnerships.save(
    [
      {
        kind: 'emby',
        account_id: 'e-crew',
        server_id: 'demo-emby',
        username: 'crew',
        discord_user_id: '110002',
        slot: 1,
      },
    ],
    settings,
  );
  const plan = await f.discover();
  expect(plan.rows.find((r) => r.source_username === 'alias')).toMatchObject({
    basis: 'confirmed',
    confidence: 'high',
    owner: null,
    target_user_id: 'j-river',
  });
  expect(plan.rows.find((r) => r.source_username === 'river')).toMatchObject({
    confidence: 'blocked',
  });
  expect(plan.rows.find((r) => r.source_username === 'crew')).toMatchObject({
    basis: 'confirmed',
    confidence: 'high',
    owner: { id: '110002', slot: 1 },
  });
  expect(plan.rows.find((r) => r.source_username === 'taken')).toMatchObject({
    confidence: 'exception',
    owner: null,
  });
  f.servers.users.jellyfin.find((u) => u.Name === 'river')!.Id = 'replaced';
  const refreshed = await f.discover();
  expect(refreshed.rows.find((r) => r.source_username === 'alias')).toMatchObject({
    confidence: 'blocked',
    target_user_id: 'j-river',
  });
  expect(() => saveMigrationDecisions(f.service, plan, [skip(plan, 'e-alias')])).toThrow(/changed/);
});

it('keeps independent decisions, rejects stale edits and rolls back with the enclosing queue transaction', async () => {
  const f = fixture(['river', 'sam', 'alex']);
  const initial = await f.discover();
  const saved = saveMigrationDecisions(f.service, initial, [skip(initial, 'e-sam')]);
  expect(() => saveMigrationDecisions(f.service, initial, [skip(initial, 'e-sam')])).toThrow(
    /changed/,
  );
  const both = saveMigrationDecisions(f.service, initial, [skip(initial, 'e-river')]);
  expect(both.rows.filter((r) => r.decision === 'skipped')).toHaveLength(2);
  expect(() =>
    f.store.transaction(() => {
      saveMigrationDecisions(f.service, saved, [
        { ...skip(saved, 'e-alex'), decision: 'accepted', job_id: 'synthetic-job' },
      ]);
      throw new Error('Simulated queue failure');
    }),
  ).toThrow(/Simulated queue/);
  await f.restart();
  expect(await f.discover()).toEqual(both);
  const current = f.store.settings();
  f.store.saveSettings({ ...current, discord_guild_id: '111111' });
  expect((await f.discover()).rows.every((row) => row.decision === 'pending')).toBe(true);
  f.store.saveSettings(current);
  expect(await f.discover()).toEqual(both);
  f.servers.users.jellyfin.find((u) => u.Name === 'river')!.Id = 'j-replacement';
  f.servers.users.emby.find((u) => u.Name === 'sam')!.Name = 'renamed';
  const changed = await f.discover();
  expect(changed.rows.filter((row) => row.decision === 'skipped')).toEqual([]);
  expect(changed.rows.find((r) => r.source_user_id === 'e-river')).toMatchObject({
    confidence: 'exception',
    target_user_id: 'j-replacement',
  });
  expect(() =>
    saveMigrationDecisions(f.service, both, [{ ...skip(both, 'e-river'), decision: 'pending' }]),
  ).toThrow(/changed/);
});

it('recognizes the exact synced creation after restart without approving a replacement target', async () => {
  const f = fixture(['sam']);
  const plan = await f.discover();
  saveMigrationDecisions(f.service, plan, [
    { ...skip(plan, 'e-sam'), decision: 'accepted', job_id: 'same-job' },
  ]);
  f.servers.users.jellyfin.push(account('sam', 'j-sam'));
  saveLifecycle(f.store, {
    source: { server_id: 'demo-emby', user_id: 'e-sam', username: 'sam' },
    state: 'migrated',
    last_synced_at: '2026-11-01T00:00:00.000Z',
    target_server_id: 'demo-jellyfin',
    target_username: 'sam',
    target_id: 'j-sam',
    last_job_id: 'same-job',
    last_outcome: 'completed',
    scope: 'played_favorites',
    coverage: 1,
  });
  await f.restart();
  expect((await f.discover()).rows[0]).toMatchObject({
    target_user_id: 'j-sam',
    decision: 'accepted',
  });
  f.servers.users.jellyfin.find((u) => u.Name === 'sam')!.Id = 'replacement';
  expect((await f.discover()).rows[0]).toMatchObject({
    target_user_id: 'replacement',
    decision: 'pending',
    confidence: 'exception',
  });
});

it('rejects an identity switch during roster collection without publishing a replacement plan', async () => {
  const f = fixture(['sam']);
  const first = await f.discover();
  const client = f.service.clientFactory;
  const changed = vi
    .fn()
    .mockResolvedValueOnce({ Id: 'demo-emby' })
    .mockResolvedValue({ Id: 'replacement' });
  f.service.clientFactory = (...args) => {
    const api = client(...args);
    if (args[2] === 'emby') api.systemInfo = changed;
    return api;
  };
  await expect(f.discover()).rejects.toThrow(/Emby/);
  f.service.clientFactory = client;
  expect(await f.discover()).toEqual(first);
});

it('requires current paid or complimentary slot evidence for a numbered Stripe proposal', async () => {
  const f = fixture(['crew', 'crew_2', 'crew_3'], [discord('crew', '110001')]);
  f.store.saveSettings({ ...f.store.settings(), new_subscriber_source: 'stripe' });
  const limit = async () =>
    (await f.discover()).rows
      .filter((row) => row.confidence === 'high')
      .map((row) => row.owner?.slot);
  expect(await limit()).toEqual([]);
  const proof = {
    provider: 'stripe' as const,
    event_id: 'synthetic',
    action: 'subscribe' as const,
    discord_user_id: '110001',
    customer_id: 'cus_local',
    subscription_id: 'sub_local',
    invoice_id: 'in_local',
    tier_id: 'brigantine',
    price_id: 'price_local',
    created_at: '',
    paid_through: new Date(Date.now() + 3600000).toISOString(),
    observed_at: '',
    activation_revision: 'a',
    generation: 'g',
    authority_revision: 'r',
    is_new: false,
  };
  f.service.currentStripeAccountEntitlement = () => proof;
  expect(await limit()).toEqual([1, 2]);
  proof.tier_id = 'galleon';
  expect(await limit()).toEqual([1, 2, 3]);
  proof.paid_through = new Date(Date.now() - 60000).toISOString();
  expect(await limit()).toEqual([]);
  f.service.memberships.save(
    {
      discord_user_id: '110001',
      base_username: 'crew',
      tier_id: 'galleon',
      account_limit: 3,
      access_mode: 'complimentary',
    },
    f.store.settings(),
  );
  expect(await limit()).toEqual([1, 2, 3]);
  expect(f.billing).not.toHaveBeenCalled();
});

it('does not extend an accepted Discord owner decision to a different confirmed owner', async () => {
  const f = fixture(['river'], [discord('river', '110001'), discord('other', '110002')]);
  const first = await f.discover();
  expect(first.rows[0]).toMatchObject({ basis: 'discord', owner: { id: '110001', slot: 1 } });
  const own = (id: string) =>
    f.service.mediaOwnerships.save(
      (['emby', 'jellyfin'] as const).map((kind) => ({
        kind,
        account_id: kind[0] + '-river',
        server_id: 'demo-' + kind,
        username: 'river',
        discord_user_id: id,
        slot: 1,
      })),
      f.store.settings(),
    );
  f.store.transaction(() => {
    own('110001');
    saveMigrationDecisions(f.service, first, [
      { ...skip(first, 'e-river'), decision: 'accepted', job_id: 'approved' },
    ]);
  });
  saveLifecycle(f.store, {
    source: { server_id: 'demo-emby', user_id: 'e-river', username: 'river' },
    state: 'migrated',
    last_synced_at: '2026-11-01T00:00:00.000Z',
    target_server_id: 'demo-jellyfin',
    target_username: 'river',
    target_id: 'j-river',
    last_job_id: 'approved',
    last_outcome: 'completed',
    scope: 'played_favorites',
    coverage: 1,
  });
  await f.restart();
  const second = await f.discover();
  expect(second.rows[0]).toMatchObject({
    decision: 'accepted',
    basis: 'confirmed',
    owner: { id: '110001' },
  });
  own('110002');
  const third = await f.discover();
  expect(third.rows[0]).toMatchObject({
    decision: 'pending',
    confidence: 'exception',
    owner: { id: '110002' },
  });
  expect(third.revision).not.toBe(second.revision);
});

it('isolates uncertain account work and incomplete operations from new bulk proposals', async () => {
  const f = fixture(
    ['sam', 'river', 'alex'],
    [discord('sam', '110001'), discord('alex', '110002')],
  );
  f.store.saveAccount('sam', null, 'uncertain');
  saveLifecycle(f.store, {
    source: { server_id: 'demo-emby', user_id: 'e-river', username: 'river' },
    state: 'discovered',
    last_synced_at: null,
    last_job_id: 'expired-report',
    last_outcome: 'failed',
    coverage: null,
  });
  const plan = await f.discover();
  expect(plan.rows.find((r) => r.source_username === 'sam')).toMatchObject({
    confidence: 'blocked',
    reason: expect.stringContaining('recovery'),
  });
  expect(plan.rows.find((r) => r.source_username === 'river')).toMatchObject({
    confidence: 'exception',
    decision: 'pending',
  });
  expect(plan.rows.filter((r) => r.confidence === 'high').map((r) => r.source_username)).toEqual([
    'alex',
  ]);
  expect(() =>
    saveMigrationDecisions(f.service, plan, [
      { ...skip(plan, 'e-sam'), decision: 'accepted', job_id: 'unsafe' },
    ]),
  ).toThrow(/changed/);
});

it('does not forget a deliberate skip when a source is temporarily absent, even after restart', async () => {
  const f = fixture(['sam', 'river']);
  const first = await f.discover();
  const saved = saveMigrationDecisions(f.service, first, [skip(first, 'e-sam')]);
  const source = f.servers.users.emby.shift()!;
  expect((await f.discover()).rows).toHaveLength(1);
  await f.restart();
  f.servers.users.emby.push(source);
  expect(await f.discover()).toEqual(saved);
  const reset = saveMigrationDecisions(f.service, saved, [
    { ...skip(saved, 'e-sam'), decision: 'pending' },
  ]);
  expect(reset.revision).not.toBe(first.revision);
  expect(await f.discover()).toEqual(reset);
  expect(() => saveMigrationDecisions(f.service, first, [skip(first, 'e-sam')])).toThrow(/changed/);
});

it('does not label watched-only or missing scope evidence as a played-and-favorites approval', async () => {
  const f = fixture(['river']);
  const migrated = {
    source: { server_id: 'demo-emby', user_id: 'e-river', username: 'river' },
    state: 'migrated' as const,
    last_synced_at: '2026-11-01T00:00:00.000Z',
    target_server_id: 'demo-jellyfin',
    target_username: 'river',
    target_id: 'j-river',
    last_job_id: 'earlier-job',
    last_outcome: 'completed',
    coverage: 1,
  };
  saveLifecycle(f.store, { ...migrated, scope: 'watched_only' });
  expect((await f.discover()).rows[0]).toMatchObject({
    decision: 'pending',
    confidence: 'exception',
    reason: expect.stringContaining('favorites'),
  });
  saveLifecycle(f.store, migrated);
  expect((await f.discover()).rows[0]).toMatchObject({
    decision: 'pending',
    confidence: 'exception',
    reason: expect.stringContaining('verified'),
  });
  saveLifecycle(f.store, { ...migrated, scope: 'played_favorites' });
  expect((await f.discover()).rows[0]).toMatchObject({ decision: 'accepted' });
});

it('never attaches newly available Discord suggestions to a queued or verified ownerless migration', async () => {
  const members: IdentityDiscordMember[] = [];
  const f = fixture(['river'], members);
  const initial = await f.discover();
  saveMigrationDecisions(f.service, initial, [
    { ...skip(initial, 'e-river'), decision: 'accepted', job_id: 'already-queued' },
  ]);
  const source = { server_id: 'demo-emby', user_id: 'e-river', username: 'river' };
  saveLifecycle(f.store, { source, state: 'migrating', last_synced_at: null, coverage: null });
  members.push(discord('river', '110001'));
  expect((await f.discover()).rows[0]).toMatchObject({
    decision: 'accepted',
    owner: null,
    without_owner: true,
  });
  saveLifecycle(f.store, {
    source,
    state: 'migrated',
    last_synced_at: '2026-11-01T00:00:00.000Z',
    target_server_id: 'demo-jellyfin',
    target_username: 'river',
    target_id: 'j-river',
    last_job_id: 'already-queued',
    last_outcome: 'completed',
    coverage: 1,
    scope: 'played_favorites',
  });
  await f.restart();
  expect((await f.discover()).rows[0]).toMatchObject({
    decision: 'accepted',
    owner: null,
    without_owner: true,
  });
});

it('prevents ownerless admission when the destination has an approved owner', async () => {
  const f = fixture(['river'], [discord('river', '110001')]);
  f.store.saveLink('110001', 'river', 'j-river', false, 1);
  const plan = await f.discover();
  expect(plan.rows[0]).toMatchObject({
    basis: 'discord',
    owner_required: true,
    owner: { id: '110001', slot: 1 },
  });
  expect(() =>
    saveMigrationDecisions(f.service, plan, [
      { ...skip(plan, 'e-river'), decision: 'accepted', job_id: 'unapproved', without_owner: true },
    ]),
  ).toThrow(/changed/);
  expect(await f.discover()).toEqual(plan);
});

it('keeps inactive, pending and missing-role owner proposals out of new account bulk provisioning', async () => {
  const members = ['inactive', 'waiting', 'missing', 'river', 'eligible'].map((name, i) =>
    discord(name, '11000' + i),
  );
  members[2]!.roles = [];
  members[3]!.roles = [];
  const f = fixture(
    members.map((m) => m.username),
    members,
  );
  f.service.memberships.save(
    {
      discord_user_id: '110000',
      base_username: 'inactive',
      tier_id: 'sloop',
      account_limit: 1,
      active: false,
      inactive_reason: 'cancel',
    },
    f.store.settings(),
  );
  f.service.memberships.save(
    {
      discord_user_id: '110001',
      base_username: 'waiting',
      tier_id: 'sloop',
      account_limit: 1,
      new_subscriber_pending: true,
    },
    f.store.settings(),
  );
  const plan = await f.discover();
  expect(plan.rows.filter((r) => r.confidence === 'high').map((r) => r.source_username)).toEqual([
    'eligible',
    'river',
  ]);
  expect(
    plan.rows.filter((r) => r.confidence === 'exception').map((r) => r.source_username),
  ).toEqual(['inactive', 'missing', 'waiting']);
});

it('does not silently approve again when an earlier accepted job has no lifecycle evidence', async () => {
  const f = fixture(['river']);
  const plan = await f.discover();
  saveMigrationDecisions(f.service, plan, [
    { ...skip(plan, 'e-river'), decision: 'accepted', job_id: 'missing' },
  ]);
  await f.restart();
  expect((await f.discover()).rows[0]).toMatchObject({
    decision: 'pending',
    confidence: 'exception',
    reason: expect.stringContaining('verified'),
  });
});

it('cancels stalled roster reads, closes both clients and leaves the last durable plan untouched', async () => {
  const f = fixture(['river']);
  const ciphertext = () =>
    f.store.db.prepare('SELECT encrypted FROM migration_plans').get()!.encrypted;
  await f.discover();
  const before = ciphertext();
  f.calls.length = 0;
  const initial = f.service.clientFactory;
  let notify!: () => void;
  const start = new Promise<void>((resolve) => {
    notify = resolve;
  });
  f.service.clientFactory = (...args) => {
    const api = initial(...args);
    if (args[2] === 'jellyfin')
      api.users = () => {
        notify();
        return new Promise(() => {});
      };
    return api;
  };
  const controller = new AbortController();
  const pending = discoverMigrationPlan(f.service, controller.signal);
  await start;
  controller.abort(new Error('synthetic disconnect'));
  await expect(pending).rejects.toThrow('synthetic disconnect');
  expect(f.calls.filter((call) => call.endsWith('.close')).sort()).toEqual([
    'emby.close',
    'jellyfin.close',
  ]);
  expect(ciphertext()).toEqual(before);
});
