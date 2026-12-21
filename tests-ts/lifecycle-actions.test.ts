import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { DemoServers } from '../server/demo.js';
import { createApp, type JellyportApp } from '../server/main.js';
import {
  saveLifecycle,
  readLifecycle,
  lifecycleRevision,
  type AccountLifecycle,
} from '../server/household-lifecycle.js';
import { catchUpProof } from '../server/catch-up.js';
import { reconcileLifecycle } from '../server/lifecycle-actions.js';

const source = { server_id: 'demo-emby', user_id: 'e-river', username: 'river' };
const target = 'j-river';
const old = '2025-01-01T00:00:00.000Z';
const record: AccountLifecycle = {
  source,
  state: 'migrated',
  last_outcome: 'completed',
  last_synced_at: old,
  last_job_id: 'original',
  updated_at: old,
  coverage: 1,
  target_id: target,
  target_server_id: 'demo-jellyfin',
  target_username: 'river',
  scope: 'watched_only',
  history_only: false,
  use_snapshots: false,
};

const url = '/api/migrations/lifecycle';
let app: JellyportApp | undefined;
let directory: string;
afterEach(async () => {
  vi.restoreAllMocks();
  await app?.close();
  app = undefined;
  if (directory) rmSync(directory, { recursive: true, force: true });
});

async function fixture() {
  directory = mkdtempSync(join(tmpdir(), 'jellyport-lifecycle-'));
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
      post: (payload: object) => site.inject({ url, method: 'POST', headers, payload }),
    };
  };
  const current = await start();
  const { store } = current;
  store.saveSettings(store.settings(), source.server_id);
  saveLifecycle(store, record);
  const user = () => ({
    id: source.user_id,
    revision: lifecycleRevision(readLifecycle(store, source)),
  });
  const send = (action: string) => current.post({ action, users: [user()] });
  const access = () => servers.users.emby.find((u) => u.Id === source.user_id)!.Policy!.IsDisabled;
  return { ...current, access, user, send, start };
}
it('requires authentication, CSRF and the exact roster revision for each action', async () => {
  const { site, headers, user, post, send, store } = await fixture();
  const command = { action: 'enable', users: [user()] };
  expect(
    (await site.inject({ url, method: 'POST', payload: command })).statusCode,
  ).toBeGreaterThanOrEqual(400);
  expect(
    (
      await site.inject({
        url,
        method: 'POST',
        headers: { cookie: headers.cookie },
        payload: command,
      })
    ).statusCode,
  ).toBe(403);
  const result = await post(command);
  expect(result.statusCode, result.body).toBe(200);
  expect(readLifecycle(store, source).catch_up).toBe(true);
  expect((await post({ ...command, action: 'pause' })).json().results[0].error).toMatch(/changed/);
  expect((await send('pause')).json().results[0]).toMatchObject({ message: 'Daily sync paused.' });
  expect(readLifecycle(store, source).catch_up).toBe(false);
  expect(
    (await post({ action: 'cutover', users: [user(), user()] })).statusCode,
  ).toBeGreaterThanOrEqual(400);
  expect(store.jobCount()).toBe(0);
});

it('runs a live verification once, preserves the usual snapshot preference and reverses only the exact account', async () => {
  const { store, service, user, access, post, site, headers, servers } = await fixture();
  saveLifecycle(store, { ...record, use_snapshots: true });
  const payload = { action: 'cutover', users: [user()] };
  const [a, b] = await Promise.all([post(payload), post(payload)]);
  const results = [a.json(), b.json()].flatMap((row) => row.results);
  expect(
    results.filter((r) => r.job_id),
    JSON.stringify(results),
  ).toHaveLength(1);
  await Promise.allSettled([...service.jobTasks.values()]);
  const synced = readLifecycle(store, source);
  expect(synced, synced.cutover_error).toMatchObject({
    state: 'cut_over',
    use_snapshots: true,
    scope: 'watched_only',
    verified_job_id: results.find((r) => r.job_id).job_id,
  });
  expect(synced.pendingCutover).toBeUndefined();
  expect(access()).toBe(true);
  expect(servers.played[target]).toEqual(new Set(['1', '2']));
  expect(servers.users.emby.find((u) => u.Id === 'e-alex')?.Policy?.IsDisabled).toBe(false);
  const status = (await site.inject({ url: '/api/jobs/live', headers })).json();
  expect(status.cutover).toEqual({ pending: false, revision: 1 });
  const plan = (await site.inject({ url: '/api/migrations/plan', headers })).json();
  expect(
    plan.rows.find((row: { source_user_id: string }) => row.source_user_id === source.user_id),
  ).toMatchObject({ decision: 'accepted', cut_over: true });
  const refreshed = (await site.inject({ url: '/api/users', headers }))
    .json()
    .emby.find((row: { Id: string }) => row.Id === source.user_id);
  expect(refreshed.migration).toMatchObject({
    state: 'cut_over',
    revision: user().revision,
    last_job_id: synced.last_job_id,
  });
  expect(
    (
      await post({
        action: 'undo',
        users: [{ id: source.user_id, revision: refreshed.migration.revision }],
      })
    ).json().results[0],
  ).toMatchObject({
    message: 'Emby access restored.',
  });
  expect(access()).toBe(false);
  expect(readLifecycle(store, source).state).toBe('migrated');
});

it.each(['failed', 'canceled', 'interrupted', 'completed'])(
  'never substitutes earlier readback for a %s or unverifiable final sync',
  async (outcome) => {
    const { store, service, access } = await fixture();
    const requested_at = new Date().toISOString();
    saveLifecycle(store, {
      ...record,
      verified_job_id: 'earlier',
      last_synced_at: requested_at,
      last_job_id: 'new',
      last_outcome: outcome,
      pendingCutover: {
        job_id: 'new',
        requested_at,
        use_snapshots: false,
        proof: catchUpProof(service, record),
      },
    });
    await reconcileLifecycle(service, () => true);
    const current = readLifecycle(store, source);
    expect(current.pendingCutover).toBeUndefined();
    expect(current.cutover_error).toMatch(/Final sync/);
    expect(access()).toBe(false);
  },
);

it('picks up verified pending cutover after restart but never touches Emby twice', async () => {
  const { store, service, site, access, start } = await fixture();
  const at = new Date().toISOString();
  saveLifecycle(store, {
    ...record,
    verified_job_id: 'done',
    last_synced_at: at,
    last_job_id: 'done',
    pendingCutover: {
      job_id: 'done',
      requested_at: at,
      use_snapshots: false,
      proof: catchUpProof(service, record),
    },
  });
  await site.close();
  const restarted = await start();
  await reconcileLifecycle(restarted.service, () => true);
  const current = readLifecycle(restarted.store, source);
  expect(current, current.cutover_error).toMatchObject({ state: 'cut_over' });
  expect(access()).toBe(true);
  await reconcileLifecycle(restarted.service, () => true);
  expect(readLifecycle(restarted.store, source)).toEqual(current);
});
