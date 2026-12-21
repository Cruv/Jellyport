import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { catchUp, catchUpProof, scheduleCatchUp } from '../server/catch-up.js';
import { DemoClient, DemoServers } from '../server/demo.js';
import {
  publicLifecycle,
  readLifecycle,
  saveLifecycle,
  type AccountLifecycle,
} from '../server/household-lifecycle.js';
import { Service } from '../server/service.js';
import { DEFAULT_SETTINGS, Store } from '../server/store.js';

const source = { server_id: 'demo-emby', user_id: 'e-river', username: 'river' };
const target = 'j-river';
const old = '2025-01-01T00:00:00.000Z';
const pair: AccountLifecycle = {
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
const pass = () => {};
let directory: string;
let store: Store;
let servers: DemoServers;
let service: Service;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'jellyport-catch-up-'));
  store = new Store(directory);
  store.saveSettings(
    {
      ...DEFAULT_SETTINGS,
      emby_url: 'http://emby.test',
      emby_api_key: 'test',
      jellyfin_url: 'http://jellyfin.test',
      jellyfin_api_key: 'test',
      template_user_id: 'template',
    },
    source.server_id,
  );
  servers = new DemoServers();
  service = new Service(store, { clientFactory: servers.factory });
  saveLifecycle(store, pair);
});
afterEach(async () => {
  await service.stop();
  vi.restoreAllMocks();
  store.close();
  rmSync(directory, { recursive: true, force: true });
});
function optIn(record = pair) {
  const scheduled = { ...record, catch_up: true, catch_up_owner: catchUpProof(service, record) };
  saveLifecycle(store, scheduled);
  return scheduled;
}
async function finish(id?: string) {
  expect(id).toBeTruthy();
  await service.jobTasks.get(id!);
  return service.getJob(id!);
}
it('defaults a verified migration to daily sync with exact owner proof and preserves an explicit disable', async () => {
  saveLifecycle(store, { source, state: 'discovered', last_synced_at: null, coverage: null });
  const first = await finish((await service.migrateUsers([source.user_id])).id);
  expect(first.status).toBe('completed');
  const record = readLifecycle(store, source);
  expect(record.catch_up).toBe(true);
  expect(record.catch_up_owner).toBe(catchUpProof(service, record));
  saveLifecycle(store, { ...record, catch_up: false, catch_up_owner: undefined });
  await finish((await service.migrateUsers([source.user_id])).id);
  expect(readLifecycle(store, source).catch_up).toBe(false);
});

it('keeps a verified one-time migration visible when daily ownership verification refuses it', async () => {
  const save = store.saveJob.bind(store);
  vi.spyOn(store, 'saveJob').mockImplementation((job, proof) => {
    if (job.status === 'completed') store.saveLink('900001', source.username, target);
    save(job, proof);
  });
  const first = await finish((await service.migrateUsers([source.user_id])).id);
  expect(first.status).toBe('completed');
  const record = readLifecycle(store, source);
  expect(record.catch_up_owner).toBeUndefined();
  expect(publicLifecycle(record, source.username)).toMatchObject({
    state: 'migrated',
    catch_up: false,
    catch_up_error: expect.stringMatching(/review.*river.*Migrate/i),
  });
});

function forbidProvisioning() {
  const spies = [
    vi.spyOn(DemoClient.prototype, 'createUser'),
    vi.spyOn(DemoClient.prototype, 'setPassword'),
    vi.spyOn(DemoClient.prototype, 'setConfiguration'),
    vi.spyOn(DemoClient.prototype, 'setPolicy'),
    vi.spyOn(store, 'saveAccount'),
    vi.spyOn(store, 'saveCredentials'),
    vi.spyOn(store, 'saveLink'),
    vi.spyOn(service.mappings, 'bindTarget'),
    vi.spyOn(service.roles, 'assign'),
  ];
  return () => spies.forEach((spy) => expect(spy).not.toHaveBeenCalled());
}

it.each([false, true])(
  'syncs exact existing accounts, preserving watched-only scope and newer history (protected %s)',
  async (protectedAccount) => {
    const record = { ...pair, history_only: protectedAccount };
    saveLifecycle(store, record);
    servers.users.jellyfin[1]!.Policy!.IsAdministrator = protectedAccount;
    servers.played[target]!.add('3');
    servers.userData[target] = {
      '2': {
        PlayCount: 9,
        PlaybackPositionTicks: 12000000,
        LastPlayedDate: '2026-10-02T00:00:00.000Z',
      },
    };
    servers.userData[source.user_id] = {
      '2': {
        IsFavorite: true,
        Played: true,
        PlayCount: 1,
        LastPlayedDate: '2026-10-01T00:00:00.000Z',
      },
    };
    const assertNoChanges = forbidProvisioning();
    const [queued] = await catchUp(service, [record], pass);
    expect(queued?.error).toBeUndefined();
    const job = await finish(queued!.job_id);
    expect(job.status, JSON.stringify(job.results)).toBe('completed');
    expect(job.migration_scope).toBe('watched_only');
    expect(servers.played[target]).toEqual(new Set(['1', '2', '3']));
    expect(servers.userData[target]!['2']).toEqual({
      Played: true,
      PlayCount: 9,
      PlaybackPositionTicks: 12000000,
      LastPlayedDate: '2026-10-02T00:00:00.000Z',
    });
    expect(readLifecycle(store, source)).toMatchObject({
      scope: 'watched_only',
      history_only: protectedAccount,
      last_job_id: job.id,
      state: 'migrated',
    });
    assertNoChanges();
  },
);

it.each([
  'source server',
  'destination server',
  'source username',
  'same-name replacement',
  'missing',
  'disabled',
  'protected',
  'recovery',
  'owner',
  'cutover pending',
  'migrating',
])('refuses %s before admission', async (problem) => {
  let record = pair;
  const account = servers.users.jellyfin[1]!;
  switch (problem) {
    case 'source server':
      record = { ...pair, source: { ...source, server_id: 'another-emby' } };
      break;
    case 'destination server':
      record = { ...pair, target_server_id: 'another-jellyfin' };
      break;
    case 'source username':
      servers.users.emby[1]!.Name = 'replacement';
      break;
    case 'same-name replacement':
      account.Id = 'another-id';
      break;
    case 'missing':
      servers.users.jellyfin.pop();
      break;
    case 'disabled':
      account.Policy!.IsDisabled = true;
      break;
    case 'protected':
      account.Policy!.IsAdministrator = true;
      break;
    case 'recovery':
      store.saveAccount('river', target, 'provisioning', 'synthetic');
      break;
    case 'owner':
      store.saveLink('900001', 'river', target);
      break;
    case 'cutover pending':
      record = {
        ...pair,
        pendingCutover: {
          job_id: 'other',
          requested_at: old,
          use_snapshots: false,
          proof: 'other-proof',
        },
      };
      break;
    case 'migrating':
      record = { ...pair, state: 'migrating' };
      break;
  }
  saveLifecycle(store, record);
  const assertNoChanges = forbidProvisioning();
  expect((await catchUp(service, [record], pass))[0]?.error).toBeTruthy();
  expect(store.jobCount()).toBe(0);
  expect(readLifecycle(store, record.source)).toEqual(record);
  assertNoChanges();
});

it('uses the original snapshot type without falling back to live, then binds a requested final live sync and its saved preference atomically', async () => {
  const record = { ...pair, use_snapshots: true, scope: 'played_favorites' as const };
  saveLifecycle(store, record);
  const select = vi
    .spyOn(service.sourceSnapshots, 'select')
    .mockRejectedValueOnce(new Error('private failure'));
  const [failure] = await catchUp(service, [record], pass);
  expect(select).toHaveBeenCalledOnce();
  expect(failure?.error).not.toContain('private failure');
  expect(store.jobCount()).toBe(0);
  store.db.exec(
    "CREATE TRIGGER fail_job BEFORE INSERT ON job_queue BEGIN SELECT RAISE(ABORT,'fixture'); END",
  );
  expect((await catchUp(service, [record], pass, true))[0]?.error).toBeTruthy();
  expect(readLifecycle(store, source)).toEqual(record);
  store.db.exec('DROP TRIGGER fail_job');
  servers.userData[source.user_id] = { '2': { IsFavorite: true, Played: true } };
  const [queued] = await catchUp(service, [record], pass, true);
  expect(select).toHaveBeenCalledOnce();
  expect(readLifecycle(store, source).pendingCutover).toMatchObject({
    proof: catchUpProof(service, record),
    job_id: queued!.job_id,
    use_snapshots: true,
  });
  const job = await finish(queued!.job_id);
  expect(job.status, JSON.stringify(job.results)).toBe('completed');
  expect(job.source_snapshot_ids).toBeUndefined();
  expect(servers.userData[target]!['2']!.IsFavorite).toBe(true);
});

it('gives one concurrent submission the account, preserves independent failures and rejects stale new admissions', async () => {
  const absent = { ...pair, source: { ...source, user_id: 'unknown' } };
  const results = (
    await Promise.all([catchUp(service, [pair], pass), catchUp(service, [absent, pair], pass)])
  ).flat();
  expect(results.filter((row) => row.job_id)).toHaveLength(1);
  expect(results.filter((row) => row.error)).toHaveLength(2);
  expect((await finish(results.find((row) => row.job_id)?.job_id)).status).toBe('completed');
  expect((await catchUp(service, [pair], pass))[0]?.error).toBeTruthy();
  expect(store.jobCount()).toBe(1);
});

it('checks authorization until the last local commit without keeping the session in queued work', async () => {
  const preview = service.preview.bind(service);
  let valid = true;
  vi.spyOn(service, 'preview').mockImplementationOnce(async (...args) => {
    const result = await preview(...args);
    valid = false;
    return result;
  });
  await expect(
    catchUp(service, [pair], () => {
      if (!valid) throw new Error('ended');
    }),
  ).rejects.toThrow('ended');
  expect(store.jobCount()).toBe(0);
});

it('rechecks approved owner and slot even when both change together after queueing', async () => {
  const owner = (id: string) =>
    service.mediaOwnerships.save(
      [
        {
          kind: 'emby',
          server_id: source.server_id,
          account_id: source.user_id,
          username: source.username,
          discord_user_id: id,
          slot: 1,
        },
        {
          kind: 'jellyfin',
          server_id: 'demo-jellyfin',
          account_id: target,
          username: 'river',
          discord_user_id: id,
          slot: 1,
        },
      ],
      store.settings(),
    );
  const submit = store.saveQueuedJob.bind(store);
  vi.spyOn(store, 'saveQueuedJob').mockImplementationOnce((...args) => {
    submit(...args);
    owner('900001');
  });
  const [queued] = await catchUp(service, [pair], pass);
  const job = await finish(queued?.job_id);
  expect(job.status).toBe('failed');
  expect(servers.played[target]).toEqual(new Set(['1']));
  expect(store.links()).toEqual([]);
});

it('does not rewrite ownership or refresh Discord suggestions for an exact approved pair', async () => {
  service.mediaOwnerships.save(
    [
      {
        kind: 'emby',
        server_id: source.server_id,
        account_id: source.user_id,
        username: source.username,
        discord_user_id: '900001',
        slot: 2,
      },
      {
        kind: 'jellyfin',
        server_id: 'demo-jellyfin',
        account_id: target,
        username: 'river',
        discord_user_id: '900001',
        slot: 2,
      },
    ],
    store.settings(),
  );
  store.saveLink('900001', 'river', target, false, 2);
  const preview = vi.spyOn(service, 'preview');
  const assertNoChanges = forbidProvisioning();
  const before = service.mediaOwnerships.list(store.settings());
  const [queued] = await catchUp(service, [pair], pass);
  expect(preview).toHaveBeenCalledWith(
    [source.user_id],
    expect.objectContaining({ skip_owner_suggestions: true }),
  );
  const job = await finish(queued?.job_id);
  expect(job.status, JSON.stringify(job.results)).toBe('completed');
  expect(service.mediaOwnerships.list(store.settings())).toEqual(before);
  assertNoChanges();
});

it('runs only opted-in due accounts with current owner proof and no pending work', async () => {
  await scheduleCatchUp(service);
  expect(store.jobCount()).toBe(0);
  const recent = { ...pair, last_synced_at: new Date().toISOString() };
  optIn(recent);
  await scheduleCatchUp(service);
  const changed = optIn();
  saveLifecycle(store, { ...changed, scope: 'played_favorites' });
  await scheduleCatchUp(service);
  expect(store.jobCount()).toBe(0);
  const blocked = readLifecycle(store, source);
  expect(blocked.catch_up_owner).toBe(changed.catch_up_owner);
  expect(publicLifecycle(blocked, source.username)).toMatchObject({
    catch_up: false,
    catch_up_error: expect.stringMatching(/review.*river.*Migrate/i),
  });
  optIn();
  await Promise.all([scheduleCatchUp(service), scheduleCatchUp(service)]);
  expect(store.jobCount()).toBe(1);
  const job = await finish(store.jobs()[0]?.id);
  expect(job.status).toBe('completed');
  await scheduleCatchUp(service);
  expect(store.jobCount()).toBe(1);
});

it('rotates bounded admission despite unreachable users and retains failed attempt times across a restart', async () => {
  for (let i = 0; i < 7; i++) optIn({ ...pair, source: { ...source, user_id: 'missing-' + i } });
  const preview = vi.spyOn(service, 'preview');
  await scheduleCatchUp(service);
  expect(preview).toHaveBeenCalledTimes(3);
  await scheduleCatchUp(service);
  expect(preview).toHaveBeenCalledTimes(6);
  await service.stop();
  store.close();
  store = new Store(directory);
  service = new Service(store, { clientFactory: servers.factory });
  const next = vi.spyOn(service, 'preview');
  await scheduleCatchUp(service);
  expect(next).toHaveBeenCalledOnce();
  await scheduleCatchUp(service);
  expect(next).toHaveBeenCalledOnce();
  expect(store.jobCount()).toBe(0);
});

it('pins a fresh saved generation for an opted-in user instead of reading live history', async () => {
  const record = optIn({ ...pair, use_snapshots: true });
  const id = '5a6668be-2ec4-4e58-8057-9398aee45ec6';
  const at = new Date().toISOString();
  const select = vi.spyOn(service.sourceSnapshots, 'select').mockResolvedValue({
    id,
    metadata: {
      id,
      source_server_url: 'http://emby.test',
      source_server_id: source.server_id,
      source_server_version: 'demo',
      source_user_id: source.user_id,
      source_username: source.username,
      scope: 'complete',
      started_at: at,
      finished_at: at,
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      items: 1,
      playlists: 0,
      playlist_entries: 0,
      bytes: 4096,
      avatar: false,
      source_type: 'sqlite_online_backup',
      schema: 'emby-4.10.1.0',
    },
    result: {
      id,
      requested_at: at,
      binding: { url: 'http://emby.test', server_id: source.server_id, version: 'demo' },
      ok: true,
      started_at: at,
      finished_at: at,
      identities: { [source.user_id]: 1 },
      schema: 'emby-4.10.1.0',
      bytes: 4096,
    },
  });
  vi.spyOn(service.sourceSnapshots, 'items').mockResolvedValue([
    { ...servers.media[2]!, UserData: { Played: true } },
  ]);
  const live = vi.spyOn(DemoClient.prototype, 'migrationState');
  await scheduleCatchUp(service);
  const job = await finish(store.jobs()[0]?.id);
  expect(job.status, JSON.stringify(job.results)).toBe('completed');
  expect(job.source_snapshot_ids).toEqual({ [source.user_id]: id });
  expect(select.mock.calls.at(-1)?.[3]).toBe(id);
  expect(live).not.toHaveBeenCalled();
  expect(servers.played[target]).toEqual(new Set(['1', '3']));
  expect(readLifecycle(store, source).catch_up_owner).toBe(record.catch_up_owner);
});

it('rechecks the owner just before history writes after asynchronous capability discovery', async () => {
  const capabilities = vi
    .spyOn(DemoClient.prototype, 'migrationCapabilities')
    .mockImplementationOnce(async () => {
      store.saveLink('900001', 'river', target);
      return { userData: true, privatePlaylists: true, playlistDuplicates: true };
    });
  const mutation = vi.spyOn(DemoClient.prototype, 'updateUserData');
  const [queued] = await catchUp(service, [pair], pass);
  const job = await finish(queued?.job_id);
  expect(capabilities).toHaveBeenCalledOnce();
  expect(job.status).toBe('failed');
  expect(mutation).not.toHaveBeenCalled();
  expect(servers.played[target]).toEqual(new Set(['1']));
});
