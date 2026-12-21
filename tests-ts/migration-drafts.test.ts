import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { DemoServers } from '../server/demo.js';
import { createApp, type JellyportApp } from '../server/main.js';
import { PreviewTasks } from '../server/preview-tasks.js';
import { Store } from '../server/store.js';

const url = '/api/migrations/draft';
const ids = ['e-river', 'e-alex'];
const choices = {
  'e-river': { owner_id: '', slot: 1 },
  'e-alex': {
    owner_id: '123456789012345678',
    username: 'fixture_member',
    slot: 2,
    target_id: 'j-cabin',
    target_username: 'GuestCabin',
  },
};
let app: JellyportApp | undefined;
let directory: string;
afterEach(async () => {
  vi.useRealTimers();
  await app?.close();
  app = undefined;
  if (directory) rmSync(directory, { recursive: true, force: true });
});

async function fixture(demo = false) {
  directory = mkdtempSync(join(tmpdir(), 'jellyport-drafts-'));
  const servers = new DemoServers();
  const identity = (serverId: string, userId: string) => ({
    serverId,
    userId,
    username: userId,
    accessToken: 'synthetic-access-token',
  });
  const start = async () => {
    app = await createApp({
      dataDir: directory,
      demo,
      clientFactory: servers.factory,
      authClient: {
        authenticate: async (_url, id, _password, server) => identity(server!, id),
        validateSession: async (_url, _token, server, user) => identity(server, user),
        signOut: async () => {},
        validateApiKey: async () => ({ serverId: 'demo-jellyfin', apiKeyName: 'fixture' }),
      },
    });
    return app;
  };
  function pair(serverId: string) {
    const store = app!.jellyport.store;
    const pending = store.resetAuth();
    store.completeAuth(
      pending.generation,
      {
        kind: 'configured',
        serverUrl: 'http://jellyfin.example.test',
        serverId,
        apiKeyName: 'fixture',
      },
      (settings) => ({
        ...settings,
        jellyfin_url: 'http://jellyfin.example.test',
        jellyfin_api_key: 'synthetic-jellyfin',
        emby_url: 'http://emby.example.test',
        emby_api_key: 'synthetic-emby',
        template_user_id: 'template',
      }),
    );
  }
  await start();
  if (!demo) pair('demo-jellyfin');
  async function session(username = 'admin') {
    const first = await app!.inject('/api/session');
    const login = await app!.inject({
      url: '/api/login',
      method: 'POST',
      headers: {
        cookie: 'jellyport_session=' + first.cookies[0]!.value,
        'x-csrf-token': first.json().csrf_token,
      },
      payload: { username, password: demo ? 'demo-jellyport' : 'synthetic-login' },
    });
    expect(login.statusCode).toBe(200);
    const headers = {
      cookie: 'jellyport_session=' + login.cookies[0]!.value,
      'x-csrf-token': login.json().csrf_token as string,
    };
    return {
      headers,
      read: () => app!.inject({ url, headers }),
      save: (payload: object) => app!.inject({ method: 'PUT', url, headers, payload }),
      discard: (revision: string) =>
        app!.inject({ method: 'DELETE', url, headers, payload: { revision } }),
      async preview(source_user_ids = ids) {
        const start = await app!.inject({
          method: 'POST',
          url: '/api/migrations/preview',
          headers,
          payload: { source_user_ids, migration_scope: 'watched_only' },
        });
        expect(start.statusCode).toBe(202);
        const id = start.json().id as string;
        await vi.waitFor(async () => {
          const task = await app!.inject({ url: '/api/migrations/preview/' + id, headers });
          expect(task.json().status).toBe('ready');
        });
        return id;
      },
    };
  }
  return {
    servers,
    session,
    pair,
    restart: async () => {
      await app!.close();
      await start();
    },
  };
}

it('retains just the encrypted choices and exact bindings across restart, isolated by paired server and administrator', async () => {
  const fixtureState = await fixture();
  const first = await fixtureState.session();
  const { store, service } = app!.jellyport;
  const original = await service.preview(ids, { migration_scope: 'watched_only' });
  vi.spyOn(service, 'preview').mockResolvedValueOnce({
    ...original,
    follow_up_job_id: 'prior-job',
    source_snapshot_ids: { 'e-alex': 'private-snapshot', 'e-river': 'private-snapshot' },
    users: original.users.map((user) => ({
      ...user,
      warnings: ['private diagnostic'],
      unmatched: [{ Id: 'private-history' }],
    })),
  });
  const preview_id = await first.preview();
  const input = { preview_id, revision: null, choices };
  const response = await first.save(input);
  expect(response.statusCode).toBe(200);
  expect(response.json().draft).toEqual({
    choices,
    revision: expect.any(String),
    migration_scope: 'watched_only',
    use_snapshots: true,
    follow_up_job_id: 'prior-job',
    source_server_id: 'demo-emby',
    destination_server_id: 'demo-jellyfin',
    users: [
      {
        source_user_id: ids[0],
        source_username: 'river',
        target_user_id: 'j-river',
        username: 'river',
        mapping_revision: null,
      },
      {
        source_user_id: ids[1],
        source_username: 'alex',
        target_user_id: null,
        username: 'alex',
        mapping_revision: null,
      },
    ],
  });
  const row = store.db.prepare('SELECT owner,encrypted FROM migration_drafts').get()!;
  expect(String(row.owner)).toMatch(/^[0-9a-f]{64}$/);
  expect(Buffer.from(row.encrypted as Uint8Array).toString()).not.toContain('fixture_member');
  const plaintext = JSON.stringify(store.decrypt(row.encrypted as Uint8Array));
  expect(plaintext).toContain('fixture_member');
  for (const secret of [
    preview_id,
    'private-history',
    'private diagnostic',
    'private-snapshot',
    'synthetic-access-token',
    'synthetic-emby',
    first.headers['x-csrf-token'],
    first.headers.cookie.split('=')[1]!,
  ])
    expect(plaintext).not.toContain(secret);

  await fixtureState.restart();
  const resumed = await fixtureState.session();
  expect((await resumed.read()).json()).toEqual(response.json());
  expect((await resumed.save(input)).statusCode).toBe(404);
  expect((await (await fixtureState.session('other')).read()).json()).toEqual({ draft: null });
  fixtureState.pair('another-server');
  expect((await (await fixtureState.session()).read()).json()).toEqual({ draft: null });
});

it('requires fresh session-owned evidence and rejects writes against changed bindings, including same-name replacements', async () => {
  const { session, servers } = await fixture();
  const first = await session();
  const other = await session();
  const preview_id = await first.preview();
  const input = { preview_id, revision: null, choices };
  expect((await other.save(input)).statusCode).toBe(404);
  const original = (await first.save(input)).json();
  servers.users.jellyfin.find((user) => user.Id === 'j-river')!.Id = 'replacement-id';
  const changed = await other.save({
    ...input,
    preview_id: await other.preview(),
    revision: original.draft.revision,
    replace_selection: true,
  });
  expect(changed.statusCode).toBe(409);
  expect((await first.read()).json()).toEqual(original);
  expect(app!.jellyport.store.db.prepare('SELECT id FROM jobs').all()).toHaveLength(0);
});

it('allows exact retries and rejects concurrent saves and stale discards in the isolated demo', async () => {
  const { session } = await fixture(true);
  const first = await session();
  const other = await session();
  const input = { preview_id: await first.preview(), revision: null, choices };
  const saved = (await first.save(input)).json();
  expect((await first.save(input)).json()).toEqual(saved);
  expect((await other.read()).json()).toEqual(saved);
  const revision = saved.draft.revision;
  const peer = { preview_id: await other.preview(), revision, choices: { 'e-river': { slot: 2 } } };
  const writes = await Promise.all([
    first.save({ ...input, revision, choices: { 'e-river': { slot: 3 } } }),
    other.save(peer),
  ]);
  expect(writes.map((response) => response.statusCode).sort()).toEqual([200, 409]);
  const current = writes.find((response) => response.statusCode === 200)!.json();
  expect((await first.discard(revision)).statusCode).toBe(409);
  expect((await first.read()).json()).toEqual(current);
  expect((await other.discard(current.draft.revision)).json()).toEqual({ draft: null });
  expect((await first.read()).json()).toEqual({ draft: null });
  expect((await other.save(peer)).statusCode).toBe(409);
});

it('refreshes declined suggestions and pins confirmed links independently of editable choices', async () => {
  const { session } = await fixture();
  const admin = await session();
  const { service } = app!.jellyport;
  const source = await service.preview(ids, { migration_scope: 'watched_only' });
  const suggested = { id: '111111111111111111', username: 'river', slot: 1 };
  const confirmed = {
    owner_basis: 'approved' as const,
    discord_user_id: '222222222222222222',
    discord_username: 'crew',
    membership_slot: 2,
  };
  source.users[0]!.suggested_owner = suggested;
  Object.assign(source.users[1]!, confirmed);
  vi.spyOn(service, 'preview').mockImplementation(async () => structuredClone(source));
  const input = {
    preview_id: await admin.preview(),
    revision: null,
    choices: {
      'e-river': { owner_id: suggested.id, username: suggested.username, slot: suggested.slot },
    },
  };
  const saved = (await admin.save(input)).json();
  expect(saved.draft.users).toMatchObject([{ suggested_owner: suggested }, confirmed]);
  const refresh = async (revision: string) =>
    admin.save({
      choices: { 'e-river': { owner_id: '', slot: 1 } },
      preview_id: await admin.preview(),
      revision,
    });
  const updated = { ...suggested, id: '333333333333333333' };
  source.users[0]!.suggested_owner = updated;
  const refreshed = (await refresh(saved.draft.revision)).json();
  expect(refreshed.draft.users).toMatchObject([{ suggested_owner: updated }, confirmed]);
  expect(refreshed.draft.choices['e-river'].owner_id).toBe('');
  source.users[1]!.membership_slot = 1;
  expect((await refresh(refreshed.draft.revision)).statusCode).toBe(409);
  expect((await admin.read()).json()).toEqual(refreshed);
});

it('clears only the draft for the accepted review and leaves a newer tab’s draft intact', async () => {
  const { session } = await fixture();
  const first = await session();
  const second = await session();
  const earlier = await first.preview(['e-river']);
  const current = await second.preview(['e-alex']);
  const draft = (await second.save({ preview_id: current, revision: null, choices: {} })).json();
  expect(draft.draft.users).toHaveLength(1);
  const { service } = app!.jellyport;
  vi.spyOn(service as unknown as { schedule: () => void }, 'schedule').mockImplementation(() => {});
  const submit = (headers: typeof first.headers, preview_id: string, account: string) =>
    app!.inject({
      url: '/api/migrations',
      method: 'POST',
      headers,
      payload: {
        source_user_ids: [account],
        preview_id,
        submission_receipt: preview_id,
        migration_scope: 'watched_only',
      },
    });
  expect((await submit(first.headers, earlier, 'e-river')).statusCode).toBe(202);
  expect((await second.read()).json()).toEqual(draft);
  // Fail at the cleanup boundary. The queue and receipt must roll back together.
  const { store } = app!.jellyport;
  store.db.exec(`CREATE TRIGGER interrupt_draft_cleanup BEFORE DELETE ON migration_drafts
    BEGIN SELECT RAISE(ABORT, 'synthetic interruption'); END`);
  expect((await submit(second.headers, current, 'e-alex')).statusCode).toBe(500);
  expect(store.jobs()).toHaveLength(1);
  expect((await second.read()).json()).toEqual(draft);
  store.db.exec('DROP TRIGGER interrupt_draft_cleanup');
  expect((await submit(second.headers, current, 'e-alex')).statusCode).toBe(202);
  expect(store.jobs()).toHaveLength(2);
  expect((await second.read()).json()).toEqual({ draft: null });
});

it('requires authentication and CSRF and rejects malformed choices and unrelated private payloads', async () => {
  const { session } = await fixture();
  const first = await session();
  const input = { preview_id: await first.preview(), revision: null, choices };
  expect((await app!.inject(url)).statusCode).toBe(401);
  for (const method of ['PUT', 'DELETE'] as const)
    expect(
      (
        await app!.inject({
          method,
          url,
          headers: { cookie: first.headers.cookie },
          payload: input,
        })
      ).statusCode,
    ).toBe(403);
  for (const extra of [
    { revision: 'stale' },
    { choices: { stranger: { slot: 1 } } },
    { choices: { 'e-alex': { slot: 4 } } },
    { choices: { 'e-alex': { slot: '2' } } },
    { choices: { 'e-alex': { slot: 1, owner_id: 'invalid' } } },
    { choices: { 'e-alex': { slot: 1, review_token: 'private' } } },
    { password: 'private' },
    { source_server_id: 'untrusted' },
    { migration_scope: 'played_favorites' },
  ])
    expect((await first.save({ ...input, ...extra })).statusCode).toBe(422);
  expect((await first.read()).json()).toEqual({ draft: null });
});

it('adds draft storage on upgrade and refuses to load a draft-only production directory in demo mode', () => {
  directory = mkdtempSync(join(tmpdir(), 'jellyport-draft-upgrade-'));
  let store = new Store(directory);
  store.db.exec('DROP TABLE migration_drafts');
  store.close();
  store = new Store(directory);
  store.db
    .prepare('INSERT INTO migration_drafts VALUES (?,?)')
    .run('owner', store.encrypt({ choices }));
  store.close();
  expect(() => new Store(directory, { demo: true })).toThrow('separate empty data directory');
});

it('keeps ready decisions beyond ten minutes until the administrator leaves or configuration changes', async () => {
  vi.useFakeTimers();
  const tasks = new PreviewTasks(async () => 'fixture');
  const preview = tasks.start('session', 'context', ['user']);
  await vi.advanceTimersByTimeAsync(60 * 60_000);
  expect(tasks.get('session', 'context', preview.id)?.status).toBe('ready');
  tasks.cancelOwner('session');
  expect(tasks.get('session', 'context', preview.id)).toBeUndefined();
  tasks.close();
});

it('atomically replaces a different selection without transferring its choices or overwriting another tab', async () => {
  const { session } = await fixture();
  const first = await session();
  const peer = await session();
  const input = { preview_id: await first.preview(), revision: null, choices };
  const original = (await first.save(input)).json().draft;
  const replacement = {
    preview_id: await first.preview(['e-alex']),
    replace_selection: true,
    revision: original.revision,
    choices: { 'e-alex': { slot: 1 } },
  };
  const changed = (
    await peer.save({
      ...input,
      preview_id: await peer.preview(),
      revision: original.revision,
      choices: { 'e-alex': { slot: 3 } },
    })
  ).json().draft;
  expect((await first.save(replacement)).statusCode).toBe(409);
  expect((await first.read()).json().draft).toEqual(changed);
  const fresh = { ...replacement, revision: changed.revision };
  const response = await first.save(fresh);
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json().draft.users).toHaveLength(1);
  expect(response.json().draft.choices).toEqual({ 'e-alex': { slot: 1 } });
  expect((await first.save(fresh)).json()).toEqual(response.json());
  expect((await peer.discard(changed.revision)).statusCode).toBe(409);
  expect(app!.jellyport.store.jobCount()).toBe(0);
});
