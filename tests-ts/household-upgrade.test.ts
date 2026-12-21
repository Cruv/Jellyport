import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it, vi } from 'vitest';
import { SecretCipher } from '../server/crypto.js';
import { DemoServers } from '../server/demo.js';
import { readLifecycle } from '../server/household-lifecycle.js';
import { householdTimeline } from '../server/household-timeline.js';
import { createApp, type JellyportApp } from '../server/main.js';
import { Store } from '../server/store.js';

const owner = '111111111111111111';
const jobId = '0123456789abcdef0123456789abcdef';
const timestamp = '2026-11-01T00:00:00.000Z';
const roleId = '00000000-0000-4000-8000-000000000001';
const fixture = new URL('./fixtures/household-bdc7d6b.sql', import.meta.url);

// Build the audited database before opening any current Store. Only the
// envelope key, example keys, password and its remaining lifetime are fresh.
function restoreLegacyDatabase(directory: string) {
  const key = randomBytes(32).toString('base64url');
  const password = randomBytes(18).toString('hex');
  const mediaKey = randomBytes(16).toString('hex');
  const stripeKey = 'rk_test_' + randomBytes(16).toString('hex');
  writeFileSync(join(directory, 'secret.key'), key, { mode: 0o600 });
  const cipher = new SecretCipher(key);
  const db = new DatabaseSync(join(directory, 'jellyport.db'));
  try {
    db.function('seal', (input) =>
      cipher.encrypt(
        JSON.parse(
          String(input)
            .replaceAll('$ONE_TIME', password)
            .replaceAll('$MEDIA_KEY', mediaKey)
            .replaceAll('$STRIPE_KEY', stripeKey),
        ),
      ),
    );
    db.exec(readFileSync(fixture, 'utf8'));
    expect(db.prepare('PRAGMA integrity_check').get()?.integrity_check).toBe('ok');
    expect(
      db
        .prepare(
          "SELECT name FROM sqlite_schema WHERE name IN ('household_accounts','household_upgrades')",
        )
        .all(),
    ).toEqual([]);
    expect(
      db.prepare('SELECT COUNT(*) AS total FROM credentials WHERE expires > unixepoch()').get()
        ?.total,
    ).toBe(1);
  } finally {
    db.close();
  }
  return password;
}

async function openApp(dataDir: string) {
  const servers = new DemoServers();
  servers.users.jellyfin.find((user) => user.Id === 'j-river')!.Policy!.IsDisabled = true;
  servers.users.jellyfin.push({
    Id: 'j-sam',
    Name: 'sam',
    Policy: { IsAdministrator: false, IsDisabled: false },
  });
  const identity = {
    userId: 'fixture-admin',
    username: 'admin',
    serverId: 'demo-jellyfin',
    accessToken: randomBytes(12).toString('hex'),
  };
  return createApp({
    dataDir,
    demo: false,
    secureCookie: false,
    clientFactory: servers.factory,
    authClient: {
      authenticate: async () => identity,
      validateSession: async () => identity,
      validateApiKey: async () => ({ serverId: identity.serverId, apiKeyName: 'fixture' }),
      signOut: async () => {},
    },
    stripeClientFactory: () => {
      throw new Error('Reading a saved link should require no billing traffic.');
    },
  });
}

async function login(app: JellyportApp) {
  const session = await app.inject('/api/session');
  const signed = await app.inject({
    method: 'POST',
    url: '/api/login',
    headers: {
      cookie: 'jellyport_session=' + session.cookies[0]!.value,
      'x-csrf-token': session.json().csrf_token,
    },
    payload: { username: 'admin', password: randomBytes(16).toString('hex') },
  });
  expect(signed.statusCode).toBe(200);
  return {
    cookie: 'jellyport_session=' + signed.cookies[0]!.value,
    'x-csrf-token': signed.json().csrf_token as string,
  };
}

function inspect(app: JellyportApp) {
  const { store, service, stripe } = app.jellyport;
  const settings = store.settings();
  expect(store.authState()).toMatchObject({ kind: 'configured', serverId: 'demo-jellyfin' });
  expect(settings.default_role_id).toBe(roleId);
  const role = service.roles.get(roleId, settings);
  expect(role).toMatchObject({
    name: 'Household preset',
    parameters: { policy: { EnableMediaPlayback: true } },
  });
  expect(service.roles.getAssignment('j-sam', settings)).toMatchObject({
    user_id: 'j-sam',
    role_id: roleId,
    applied_revision: role!.revision,
  });
  expect(service.profiles.get('emby', 'e-sam', settings)).toMatchObject({
    family: true,
    notes: 'Synthetic Family note',
  });
  expect(service.memberships.get(owner, settings)).toMatchObject({
    access_mode: 'subscription',
    active: true,
    tier_id: 'brigantine',
    account_limit: 2,
  });
  expect(store.account('sam')).toMatchObject({ status: 'ready', remote_id: 'j-sam' });
  expect(store.linksForMember(owner)).toHaveLength(2);
  expect(service.mediaOwnerships.forOwner(owner, settings)).toHaveLength(4);
  for (const [index, username] of ['sam', 'river'].entries()) {
    const slot = index + 1;
    expect(store.link(owner, slot)).toMatchObject({
      username,
      remote_id: 'j-' + username,
      membership_slot: slot,
      disabled_by_jellyport: slot === 2 ? 1 : 0,
    });
    expect(service.mappings.getForSource('e-' + username, settings)).toMatchObject({
      source_username: username,
      target_user_id: 'j-' + username,
      target_username: username,
      discord_user_id: owner,
      membership_slot: slot,
    });
    for (const kind of ['emby', 'jellyfin'] as const)
      expect(
        service.mediaOwnerships.get(kind, 'demo-' + kind, kind[0] + '-' + username, settings),
      ).toMatchObject({
        username,
        discord_user_id: owner,
        slot,
      });
  }
  expect(stripe.approvedCustomerOwners()).toEqual([{ discord_user_id: owner, username: 'crew' }]);
  expect(store.migrationSources(jobId)).toMatchObject({
    ids: ['e-sam'],
    migration_scope: 'played_favorites',
    bindings: { 'e-sam': { server_id: 'demo-emby', user_id: 'e-sam', username: 'sam' } },
  });
  expect(store.job(jobId)).toMatchObject({
    status: 'completed',
    finished_at: timestamp,
    results: [
      { source_user_id: 'e-sam', target_user_id: 'j-sam', data: { verification: { verified: 1 } } },
    ],
  });
  const source = { server_id: 'demo-emby', user_id: 'e-sam', username: 'sam' };
  expect(readLifecycle(store, source)).toMatchObject({
    source,
    state: 'migrated',
    last_synced_at: timestamp,
    target_id: 'j-sam',
    target_server_id: 'demo-jellyfin',
    scope: 'played_favorites',
    coverage: 1,
  });
  expect(readLifecycle(store, { ...source, server_id: 'replacement' }).last_synced_at).toBeNull();
  const household = householdTimeline(service, stripe, owner);
  expect(household).toMatchObject({
    pairs: [
      {
        slot: 1,
        emby: { account_id: 'e-sam', username: 'sam' },
        jellyfin: {
          account_id: 'j-sam',
          username: 'sam',
          identity: 'confirmed',
          access: 'owner_managed',
        },
        role_id: roleId,
        role_name: 'Household preset',
        family: true,
        state: 'migrated',
        last_synced_at: timestamp,
        coverage: 1,
      },
      {
        slot: 2,
        emby: { account_id: 'e-river', username: 'river' },
        jellyfin: {
          account_id: 'j-river',
          username: 'river',
          identity: 'confirmed',
          access: 'disabled_by_jellyport',
        },
        role_id: null,
        family: false,
        state: 'provisioned',
        last_synced_at: null,
        coverage: null,
      },
    ],
    authority: 'current',
    membership: { account_limit: 2, tier: 'Brigantine' },
    stripe: { customer_count: 1, subscriptions: [{ id: 'sub_Crew' }] },
  });
  expect(household.milestones).toContainEqual(
    expect.objectContaining({ type: 'access', username: 'river', disabled: true }),
  );
  expect(JSON.stringify(household)).not.toContain('Synthetic Family note');
  return household;
}

afterEach(() => vi.unstubAllEnvs());

it('keeps legacy reports and links without attributing a sync from names alone', () => {
  const directory = mkdtempSync(join(tmpdir(), 'jellyport-upgrade-unbound-'));
  let store: Store | undefined;
  try {
    restoreLegacyDatabase(directory);
    const legacy = new DatabaseSync(join(directory, 'jellyport.db'));
    try {
      legacy.exec('DELETE FROM migration_source_bindings');
    } finally {
      legacy.close();
    }
    store = new Store(directory);
    expect(store.job(jobId)?.status).toBe('completed');
    expect(store.link(owner, 1)?.remote_id).toBe('j-sam');
    expect(
      readLifecycle(store, { server_id: 'demo-emby', user_id: 'e-sam', username: 'sam' }),
    ).toMatchObject({ last_synced_at: null, state: 'discovered' });
  } finally {
    store?.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it('upgrades the bdc7d6b household in place, survives restart and preserves one-time delivery', async () => {
  for (const name of Object.keys(process.env))
    if (name.startsWith('JELLYPORT_')) vi.stubEnv(name, undefined);
  const directory = mkdtempSync(join(tmpdir(), 'jellyport-upgrade-'));
  let app: JellyportApp | undefined;
  try {
    const password = restoreLegacyDatabase(directory);
    app = await openApp(directory);
    const first = inspect(app);
    await app.close();
    app = await openApp(directory);
    expect(inspect(app)).toEqual(first);
    expect(app.jellyport.service.clearJobHistory([jobId])).toEqual({
      removed_ids: [],
      skipped: [{ id: jobId, reason: 'pending_credentials' }],
    });
    const url = '/api/jobs/' + jobId + '/credentials';
    const headers = await login(app);
    const report = await app.inject({ url: '/api/jobs/' + jobId, headers });
    expect(report.statusCode).toBe(200);
    expect(report.body.includes(password)).toBe(false);
    const reveal = (browser: typeof headers) =>
      app!.inject({ method: 'POST', url, headers: browser, payload: { recoverable: true } });
    const opened = await reveal(headers);
    expect(opened.statusCode).toBe(200);
    const { credentials } = opened.json();
    expect(credentials).toHaveLength(1);
    expect(credentials[0].username).toBe('sam');
    expect(credentials[0].password === password).toBe(true);
    expect((await reveal(await login(app))).json()).toEqual({ credentials: [] });
    expect((await app.inject({ method: 'DELETE', url: url + '/receipt', headers })).json()).toEqual(
      { consumed: true },
    );
    expect((await reveal(headers)).json()).toEqual({ credentials: [] });
    const { service, store, stripe } = app.jellyport;
    expect(service.clearJobHistory([jobId]).removed_ids).toEqual([jobId]);
    expect(store.migrationSources(jobId)).toBeNull();
    expect(householdTimeline(service, stripe, owner).pairs).toEqual(first.pairs);

    // Revision-checked changes still affect the upgraded household without re-linking.
    const settings = store.settings();
    const role = service.roles.get(roleId, settings)!;
    service.roles.save({ ...role, name: 'Updated preset' }, settings);
    const membership = service.memberships.get(owner, settings)!;
    service.memberships.save(
      { ...membership, tier_id: 'galleon', account_limit: 3 },
      settings,
      membership.revision,
    );
    await app.close();
    app = await openApp(directory);
    expect(app.jellyport.store.job(jobId)).toBeNull();
    const after = householdTimeline(app.jellyport.service, app.jellyport.stripe, owner);
    expect(after.membership).toMatchObject({ tier: 'Galleon', account_limit: 3 });
    expect(after.pairs).toEqual([
      { ...first.pairs[0], role_name: 'Updated preset' },
      first.pairs[1],
    ]);
  } finally {
    await app?.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
