import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { DemoServers } from '../server/demo.js';
import { createApp, type JellyportApp } from '../server/main.js';
import type { MigrationPlan } from '../server/migration-plan.js';
import { ServiceError } from '../server/errors.js';

const url = '/api/migrations/plan';
let app: JellyportApp | undefined;
let directory: string;
afterEach(async () => {
  vi.restoreAllMocks();
  await app?.close();
  app = undefined;
  if (directory) rmSync(directory, { recursive: true, force: true });
});

async function fixture() {
  directory = mkdtempSync(join(tmpdir(), 'jellyport-plan-http-'));
  const servers = new DemoServers();
  const start = async () => {
    const site = (app = await createApp({ dataDir: directory, demo: true }));
    const { service, store } = site.jellyport;
    service.clientFactory = servers.factory;
    const first = await site.inject('/api/session');
    const login = await site.inject({
      url: '/api/login',
      method: 'POST',
      headers: {
        cookie: 'jellyport_session=' + first.cookies[0]!.value,
        'x-csrf-token': first.json().csrf_token,
      },
      payload: { username: 'admin', password: 'demo-jellyport' },
    });
    expect(login.statusCode).toBe(200);
    const headers = {
      cookie: 'jellyport_session=' + login.cookies[0]!.value,
      'x-csrf-token': login.json().csrf_token as string,
    };
    return {
      site,
      servers,
      service,
      store,
      headers,
      async read() {
        const result = await site.inject({ url, headers });
        expect(result.statusCode, result.body).toBe(200);
        return result.json<MigrationPlan>();
      },
      submit: (payload: object) => site.inject({ url, method: 'POST', headers, payload }),
    };
  };
  return { ...(await start()), start };
}

it('binds a unique case-only Jellyfin name to the exact reviewed ID through bulk execution', async () => {
  const { service, servers, read, submit, store } = await fixture();
  const Name = 'storm',
    owner = '111111111111111111';
  const Policy = { IsAdministrator: false, IsDisabled: false };
  servers.users.emby = [{ Name, Id: 'e-storm', Policy }];
  servers.users.jellyfin.push({ Name: 'Storm', Id: 'j-storm', Policy });
  servers.played['e-storm'] = new Set(['1']);
  servers.played['j-storm'] = new Set(['2']);
  const member = { id: owner, username: Name, roles: [store.settings().discord_member_role_id] };
  service.bot!.listIdentityMembers = async () => ({
    complete: true,
    members: [member],
    fetched_at: new Date().toISOString(),
  });
  service.bot!.recipientIdentity = async () => member;
  const plan = await read();
  expect(plan.rows).toMatchObject([
    {
      confidence: 'high',
      target_user_id: 'j-storm',
      username: 'Storm',
      owner: { id: owner, username: Name, slot: 1 },
    },
  ]);
  const approved = await submit({ revision: plan.revision, action: 'bulk' });
  expect(approved.statusCode, approved.body).toBe(202);
  await vi.waitFor(() => expect(store.activeJobCount()).toBe(0), { timeout: 10000 });
  expect(store.jobs()[0]?.results[0]).toMatchObject({
    created: false,
    username: 'Storm',
    target_user_id: 'j-storm',
    discord_delivery: 'skipped_existing_account',
  });
  expect(servers.played['j-storm']).toEqual(new Set(['1', '2']));
  expect(service.mappings.list(store.settings())).toEqual([]);
  expect(store.link(owner)?.remote_id).toBe('j-storm');
  expect((await read()).rows[0]?.decision).toBe('accepted');
});

it('holds a newly joined exact name outside bulk approval until its own dated row is accepted', async () => {
  const { service, servers, store, read, submit } = await fixture();
  const owner = '111111111111111111';
  const guest = {
    id: owner,
    username: 'guest03',
    roles: [store.settings().discord_member_role_id],
    joined_at: new Date(Date.now() - 90_000).toISOString(),
  };
  const Policy = { IsAdministrator: false, IsDisabled: false };
  servers.users.emby = [
    { Name: guest.username, Id: 'e-guest', Policy },
    { Name: 'regular', Id: 'e-regular', Policy },
  ];
  servers.users.jellyfin.push({ Name: 'regular', Id: 'j-regular', Policy });
  servers.played['e-guest'] = new Set(['1']);
  servers.played['e-regular'] = new Set(['2']);
  service.bot!.listIdentityMembers = async () => ({
    complete: true,
    members: [guest],
    fetched_at: new Date().toISOString(),
  });
  service.bot!.recipientIdentity = async () => guest;
  const plan = await read();
  const row = plan.rows.find((r) => r.source_user_id === 'e-guest')!;
  expect(row).toMatchObject({
    confidence: 'exception',
    owner: { id: owner, joined_at: guest.joined_at },
  });
  expect((await service.preview(['e-guest'])).users[0]!.suggested_owner).toBeUndefined();
  expect((await submit({ revision: plan.revision, action: 'bulk' })).statusCode).toBe(202);
  await vi.waitFor(() => expect(store.activeJobCount()).toBe(0), { timeout: 10000 });
  expect(store.link(owner)).toBeNull();
  expect(servers.users.jellyfin.some((account) => account.Name === guest.username)).toBe(false);
  const decision = {
    revision: plan.revision,
    action: 'accept',
    source_user_id: row.source_user_id,
    row_revision: row.revision,
  };
  guest.joined_at = new Date().toISOString();
  expect((await submit(decision)).statusCode).toBe(400);
  const next = (await read()).rows.find((r) => r.source_user_id === 'e-guest')!;
  const accepted = await submit({ ...decision, row_revision: next.revision });
  expect(accepted.statusCode, accepted.body).toBe(202);
  await vi.waitFor(() => expect(store.activeJobCount()).toBe(0), { timeout: 10000 });
  const target = store.link(owner)?.remote_id;
  expect(target).toBeTruthy();
  expect(servers.played[target!]).toEqual(new Set(['1']));
});

it('requires administrator authentication and CSRF, rejects a replaced target and stale single choices', async () => {
  const { site, servers, headers, read, submit, store } = await fixture();
  expect((await site.inject(url)).statusCode).toBe(401);
  const { revision, rows } = await read();
  const payload = { revision, action: 'bulk' };
  expect(
    (await site.inject({ method: 'POST', url, headers: { cookie: headers.cookie }, payload }))
      .statusCode,
  ).toBe(403);
  servers.users.jellyfin.find((u) => u.Name === 'river')!.Id = 'different';
  const rejected = await submit(payload);
  expect(rejected.statusCode).toBe(400);
  expect(rejected.body).toContain('plan changed');
  const river = rows.find((row) => row.source_username === 'river')!;
  expect(
    (
      await submit({
        revision,
        action: 'accept',
        source_user_id: river.source_user_id,
        row_revision: river.revision,
      })
    ).statusCode,
  ).toBe(400);
  expect(store.jobCount()).toBe(0);
});

it('saves an exception across a restart, admits an independent sibling and refuses a stale reset', async () => {
  const { site, read, start, submit } = await fixture();
  const { revision, rows } = await read();
  const skip = (id: string) => ({
    revision,
    action: 'skip',
    source_user_id: id,
    row_revision: rows.find((row) => row.source_user_id === id)!.revision,
  });
  expect((await submit(skip('e-alex'))).statusCode).toBe(200);
  expect((await submit(skip('e-river'))).statusCode).toBe(200);
  await site.close();
  const next = await start();
  const plan = await next.read();
  expect(plan.rows.filter((r) => r.decision === 'skipped').map((r) => r.source_user_id)).toEqual([
    'e-alex',
    'e-river',
  ]);
  expect((await next.submit({ ...skip('e-alex'), action: 'reset' })).statusCode).toBe(400);
  expect(next.store.jobCount()).toBe(0);
});

it('keeps decisions, ownership, receipt and queue atomic if the plan cannot be saved', async () => {
  const { read, submit, store } = await fixture();
  const { revision } = await read();
  store.db.exec(
    "CREATE TRIGGER fail_plan BEFORE UPDATE ON migration_plans BEGIN SELECT RAISE(ABORT, 'synthetic rollback'); END",
  );
  const failed = await submit({ revision, action: 'bulk' });
  expect(failed.statusCode).toBeGreaterThanOrEqual(400);
  expect(failed.body).not.toContain('synthetic rollback');
  expect(store.jobCount()).toBe(0);
  expect(store.db.prepare('SELECT * FROM migration_submissions').all()).toHaveLength(0);
  expect(store.db.prepare('SELECT * FROM job_queue').all()).toHaveLength(0);
  store.db.exec('DROP TRIGGER fail_plan');
  expect((await read()).revision).toBe(revision);
});

it.each([false, true])(
  'recovers retained chunks before probing an offline server after a lost response (partial %s)',
  async (partial) => {
    const { servers, read, submit, store, service } = await fixture();
    const policy = { IsAdministrator: false, IsDisabled: false };
    const names = Array.from({ length: 101 }, (_, i) => 'member' + String(i).padStart(3, '0'));
    servers.users.emby = names.map((Name) => ({ Name, Id: 'e-' + Name, Policy: policy }));
    servers.users.jellyfin.push(
      ...names.map((Name) => ({ Name, Id: 'j-' + Name, Policy: policy })),
    );
    const { revision } = await read();
    const payload = { revision, action: 'bulk' };
    const preview = service.preview.bind(service);
    vi.spyOn(service, 'preview').mockImplementation(async (ids, opts) => {
      if (partial && ids.length === 1) throw new ServiceError('synthetic second chunk failure');
      return preview(ids, opts);
    });
    const response = await submit(payload);
    expect(response.statusCode, response.body).toBe(partial ? 200 : 202);
    const jobs = response.json().jobs as string[];
    expect(jobs.map((id) => store.migrationSources(id)!.ids.length)).toEqual(
      partial ? [100] : [100, 1],
    );
    const outage = vi.fn(() => {
      throw new Error('synthetic outage');
    });
    service.clientFactory = outage;
    const recovered = await submit(payload);
    expect(recovered.statusCode).toBe(200);
    expect(recovered.json().jobs).toEqual(jobs);
    expect(recovered.json().message).toContain(partial ? 'remain' : 'Already started');
    expect(store.jobCount()).toBe(jobs.length);
    expect(JSON.stringify(recovered.json())).not.toContain('password');
  },
);

it('rejects a second operation when another workflow admits this source during the plan preview', async () => {
  const { read, submit, store, service } = await fixture();
  const plan = await read();
  const row = plan.rows.find((r) => r.source_user_id === 'e-river')!;
  const preview = service.preview.bind(service);
  vi.spyOn(service as unknown as { schedule: () => void }, 'schedule').mockImplementation(() => {});
  vi.spyOn(service, 'preview').mockImplementationOnce(async (ids, opts) => {
    const result = await preview(ids, opts);
    await service.migrateUsers(['e-river'], {}, undefined, 'played_favorites');
    return result;
  });
  const response = await submit({
    revision: plan.revision,
    action: 'accept',
    source_user_id: row.source_user_id,
    row_revision: row.revision,
  });
  expect(response.statusCode, response.body).toBe(400);
  expect(response.body).toContain('plan changed');
  expect(store.jobCount()).toBe(1);
  expect(
    store.db.prepare('SELECT * FROM migration_submissions WHERE receipt_key IS NOT NULL').all(),
  ).toHaveLength(0);
});

it('bulk approval provisions the exact Discord household and numbered slots, never the display name', async () => {
  const { service, servers, read, submit, store } = await fixture();
  const owner = '111111111111111111';
  service.memberships.save(
    {
      discord_user_id: owner,
      base_username: 'crew_owner',
      tier_id: 'galleon',
      account_limit: 3,
      access_mode: 'complimentary',
    },
    store.settings(),
  );
  const names = ['crew_owner', 'crew_owner_2', 'crew_owner_3', 'AlexSam'];
  servers.users.emby = names.map((Name) => ({
    Name,
    Id: 'e-' + Name,
    Policy: { IsAdministrator: false, IsDisabled: false },
  }));
  for (const name of names) servers.played['e-' + name] = new Set(['1']);
  const plan = await read();
  expect(plan.rows.filter((row) => row.confidence === 'high').map((r) => r.owner?.slot)).toEqual([
    1, 2, 3,
  ]);
  expect(plan.rows.find((r) => r.source_username === 'AlexSam')).toMatchObject({
    basis: 'display',
    confidence: 'exception',
  });
  expect(service.mediaOwnerships.list(store.settings())).toHaveLength(0);
  const result = await submit({ revision: plan.revision, action: 'bulk' });
  expect(result.statusCode, result.body).toBe(202);
  await vi.waitFor(() => expect(store.activeJobCount()).toBe(0), { timeout: 10000 });
  expect(store.jobs()[0]?.status).toBe('completed');
  const links = service.mediaOwnerships.forOwner(owner, store.settings());
  for (const [index, name] of names.slice(0, 3).entries()) {
    const account = servers.users.jellyfin.find((u) => u.Name === name)!;
    expect(servers.played[account.Id]).toEqual(new Set(['1']));
    expect(links).toContainEqual(
      expect.objectContaining({ kind: 'emby', slot: index + 1, account_id: 'e-' + name }),
    );
    expect(links).toContainEqual(
      expect.objectContaining({ kind: 'jellyfin', slot: index + 1, account_id: account.Id }),
    );
  }
  expect(servers.users.jellyfin.some((u) => u.Name === 'AlexSam')).toBe(false);
  expect((await read()).rows.filter((r) => r.decision === 'accepted')).toHaveLength(3);
}, 15000);

it('records the live Galleon tier atomically with approval, preserving history-only access and opt-outs', async () => {
  const { service, servers, store, read, submit } = await fixture();
  const owner = '111111111111111111';
  const settings = store.settings();
  const roles = ['310001', '310002', '310003'];
  store.saveSettings({
    ...settings,
    new_subscriber_source: 'mee6_roles',
    onboarding_roles: {
      guild_id: settings.discord_guild_id,
      verified_role_id: '310001',
      tos_role_id: '310002',
      tiers: [{ tier_id: 'galleon', role_id: '310003' }],
    },
  });
  const member = { id: owner, username: 'crew_owner', roles };
  service.bot!.onboardingMember = async () => member;
  service.bot!.listIdentityMembers = async () => ({
    complete: true,
    members: [member],
    fetched_at: new Date().toISOString(),
  });
  const billing = vi.fn().mockRejectedValue(new Error('Stripe is offline'));
  service.reviewStripeMigrationMembership = billing;
  const names = ['crew_owner', 'crew_owner_2', 'crew_owner_3'];
  const Policy = { IsAdministrator: false, IsDisabled: false };
  servers.users.emby = names.map((Name) => ({ Name, Id: 'e-' + Name, Policy }));
  for (const name of names) servers.played['e-' + name] = new Set(['1']);
  servers.users.jellyfin.push({ Name: names[0]!, Id: 'j-primary', Policy });
  const plan = await read();
  expect(plan.rows.filter((r) => r.confidence === 'high')).toHaveLength(3);
  expect(service.memberships.get(owner, store.settings())).toBeNull();
  store.db.exec(
    "CREATE TRIGGER fail_plan BEFORE UPDATE ON migration_plans BEGIN SELECT RAISE(ABORT, 'synthetic rollback'); END",
  );
  const action = { revision: plan.revision, action: 'bulk' };
  expect((await submit(action)).statusCode).toBeGreaterThanOrEqual(400);
  expect(service.memberships.get(owner, store.settings())).toBeNull();
  store.db.exec('DROP TRIGGER fail_plan');
  const result = await submit(action);
  expect(result.statusCode, result.body).toBe(202);
  await vi.waitFor(() => expect(store.activeJobCount()).toBe(0), { timeout: 10000 });
  expect(store.jobs()[0]?.status).toBe('completed');
  expect(service.memberships.get(owner, store.settings())).toMatchObject({
    tier_id: 'galleon',
    account_limit: 3,
    provision_jellyfin: false,
    base_username: 'crew_owner',
  });
  expect(store.linksForMember(owner)).toHaveLength(3);
  expect(servers.played['j-primary']).toEqual(new Set(['1']));
  expect(billing).not.toHaveBeenCalled();
}, 15000);

it('uses local entitlement for suggestions and can merge an existing numbered account without an invoice request', async () => {
  const { service, store, servers, read, submit } = await fixture();
  const owner = '111111111111111111';
  const name = 'crew_owner_2';
  const Policy = { IsAdministrator: false, IsDisabled: false };
  servers.users.emby = [{ Name: name, Id: 'e-extra', Policy }];
  servers.users.jellyfin.push({ Name: name, Id: 'j-extra', Policy });
  servers.played['e-extra'] = new Set(['2']);
  store.saveSettings({ ...store.settings(), new_subscriber_source: 'stripe' });
  service.memberships.save(
    {
      discord_user_id: owner,
      base_username: 'crew_owner',
      tier_id: 'brigantine',
      account_limit: 2,
    },
    store.settings(),
  );
  service.currentStripeAccountEntitlement = () => ({
    provider: 'stripe',
    event_id: 'synthetic',
    action: 'subscribe',
    discord_user_id: owner,
    customer_id: 'cus_crew',
    subscription_id: 'sub_crew',
    invoice_id: 'in_crew',
    tier_id: 'brigantine',
    price_id: 'price_crew',
    created_at: '',
    paid_through: new Date(Date.now() + 3600000).toISOString(),
    observed_at: '',
    activation_revision: 'a',
    generation: 'g',
    authority_revision: 'r',
    is_new: false,
  });
  const lookup = vi.fn(async () => {
    throw new Error('synthetic invoice outage');
  });
  service.reviewStripeMigrationMembership = lookup;
  const plan = await read();
  expect(plan.rows[0]).toMatchObject({
    confidence: 'high',
    basis: 'numbered',
    owner: { id: owner, slot: 2 },
  });
  const response = await submit({ revision: plan.revision, action: 'bulk' });
  expect(response.statusCode, response.body).toBe(202);
  await vi.waitFor(() => expect(store.activeJobCount()).toBe(0), { timeout: 8000 });
  expect(servers.played['j-extra']).toEqual(new Set(['2']));
  expect(store.jobs()[0]?.status).toBe('completed');
  expect(lookup).not.toHaveBeenCalled();
});
