import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DemoClient, DemoServers } from '../server/demo.js';
import { createApp, type JellyportApp } from '../server/main.js';

const owner = '222222222222222222';
const username = 'RiverGuest';
const selection = { username, discord_user_id: owner, expected_discord_username: 'new_member' };
const receipt = '20000000-1234-4abc-8123-000000000000';
const create = '/api/accounts',
  review = create + '/review';
let app: JellyportApp, directory: string, servers: DemoServers;
let headers: Record<string, string>;

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'jellyport-create-'));
  app = await createApp({ demo: true, dataDir: directory, secureCookie: false });
  servers = new DemoServers();
  app.jellyport.service.clientFactory = servers.factory;
  const session = await app.inject('/api/session');
  const login = await app.inject({
    url: '/api/login',
    method: 'POST',
    headers: {
      cookie: 'jellyport_session=' + session.cookies[0]!.value,
      'x-csrf-token': session.json().csrf_token,
    },
    payload: { username: 'admin', password: 'demo-jellyport' },
  });
  expect(login.statusCode).toBe(200);
  headers = {
    cookie: 'jellyport_session=' + login.cookies[0]!.value,
    'x-csrf-token': login.json().csrf_token,
    'x-jellyport-submission': receipt,
  };
});

afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
  rmSync(directory, { recursive: true, force: true });
});

const post = (url: string, payload: object = selection) =>
  app.inject({ method: 'POST', url, payload, headers });
async function run() {
  const queued = await post(create);
  expect(queued.statusCode, queued.body).toBe(202);
  const id = queued.json().id as string;
  const { service, store } = app.jellyport;
  await service.jobTasks.get(id);
  return store.job(id)!;
}

it('binds one fresh custom Jellyfin name to the selected Discord ID, with no history work and an exact receipt', async () => {
  const { service, store } = app.jellyport;
  const deliver = vi.spyOn(service.bot!, 'sendCredentials');
  const createUser = vi.spyOn(DemoClient.prototype, 'createUser');
  const history = vi.spyOn(DemoClient.prototype, 'items');
  const factory = vi.spyOn(service, 'clientFactory');
  const ready = await post(review);
  expect(ready.json()).toEqual({ ready: true, username, discord_user_id: owner });
  expect(createUser).not.toHaveBeenCalled();
  expect(store.jobCount()).toBe(0);
  const job = await run();
  expect(job).toMatchObject({
    status: 'completed',
    results: [{ username, created: true, discord_delivery: 'sent' }],
  });
  const target = servers.users.jellyfin.find((row) => row.Name === username)!;
  expect(store.link(owner)).toMatchObject({ username, membership_slot: 1, remote_id: target.Id });
  expect(store.account(username)).toMatchObject({ remote_id: target.Id, status: 'ready' });
  expect(deliver).toHaveBeenCalledTimes(1);
  expect(deliver.mock.calls[0]!.slice(0, 2)).toEqual([owner, username]);
  expect(JSON.stringify(job)).not.toContain(deliver.mock.calls[0]![2]);
  expect(history).not.toHaveBeenCalled();
  expect(factory.mock.calls.every((args) => args[2] === 'jellyfin')).toBe(true);
  expect((await post(create)).json().id).toBe(job.id);
  expect(
    (await post(create, { ...selection, expected_discord_username: 'alias' })).statusCode,
  ).toBe(409);
  expect(createUser).toHaveBeenCalledTimes(1);
  expect(store.jobCount()).toBe(1);
});

it('does not grant custom names to manual IDs, bot callers, display names, recovery, or partial identities', async () => {
  const { service, store } = app.jellyport;
  const createUser = vi.spyOn(DemoClient.prototype, 'createUser');
  await expect(service.createAccount(username, owner)).rejects.toThrow('Discord username');
  for (const url of [review, create]) {
    for (const payload of [
      { username, discord_user_id: owner },
      { username, expected_discord_username: 'new_member' },
      { ...selection, expected_discord_username: 'New member' },
      { ...selection, expected_discord_username: 'NEW_MEMBER' },
      { ...selection, discord_user_id: '444444444444444444' },
      { ...selection, username: 'river' },
      { ...selection, username: 'RIVER' },
    ])
      expect((await post(url, payload)).statusCode).toBe(400);
  }
  expect(
    (await post(create + '/recover', { ...selection, target_user_id: 'j-river' })).statusCode,
  ).toBe(422);
  const identity = vi.spyOn(service.bot!, 'recipientIdentity');
  identity.mockResolvedValueOnce({ username: 'new_member' });
  expect((await post(review)).statusCode).toBe(400);
  identity.mockResolvedValueOnce({ id: '333333333333333333', username: 'new_member' });
  expect((await post(create)).statusCode).toBe(400);
  expect(store.jobCount()).toBe(0);
  expect(store.link(owner)).toBeNull();
  expect(createUser).not.toHaveBeenCalled();
});

it('revalidates the exact Discord username after a ready review and before queue admission', async () => {
  const { service, store } = app.jellyport;
  expect((await post(review)).statusCode).toBe(200);
  vi.spyOn(service.bot!, 'recipientIdentity').mockResolvedValue({ id: owner, username: 'renamed' });
  expect((await post(create)).statusCode).toBe(400);
  expect(store.jobCount()).toBe(0);
});

it.each([
  'renamed',
  'role',
  'server',
  'guild',
  'hold',
  'occupied',
  'existing',
  'uncertain',
  'emby',
])(
  'rejects %s at the last creation boundary without linking, delivering or writing',
  async (problem) => {
    const { service, store } = app.jellyport;
    const deliver = vi.spyOn(service.bot!, 'sendCredentials');
    const createUser = vi.spyOn(DemoClient.prototype, 'createUser');
    const reset = vi.spyOn(DemoClient.prototype, 'setPassword');
    const configure = vi.spyOn(DemoClient.prototype, 'setPolicy');
    const initial = DemoClient.prototype.users;
    let changed = false;
    const identity = vi.spyOn(service.bot!, 'recipientIdentity');
    vi.spyOn(DemoClient.prototype, 'users').mockImplementation(async function (this: DemoClient) {
      if (store.jobCount() && identity.mock.calls.length >= 2 && !changed) {
        changed = true;
        if (problem === 'renamed') identity.mockResolvedValue({ id: owner, username: 'renamed' });
        if (problem === 'role') identity.mockRejectedValue(new Error('synthetic role loss'));
        if (problem === 'server')
          vi.spyOn(DemoClient.prototype, 'systemInfo').mockResolvedValue({ Id: 'replacement' });
        if (problem === 'guild')
          store.saveSettings({ ...store.settings(), discord_guild_id: '999999999999999999' });
        if (problem === 'hold')
          service.memberships.save(
            {
              discord_user_id: owner,
              base_username: 'new_member',
              tier_id: 'sloop',
              account_limit: 1,
              access_mode: 'subscription',
              provision_jellyfin: true,
              new_subscriber_pending: true,
            },
            store.settings(),
          );
        if (problem === 'occupied') store.saveLink(owner, 'river', 'j-river');
        if (problem === 'existing')
          servers.users.jellyfin.push({
            Id: 'j-existing',
            Name: username,
            Policy: { IsAdministrator: false, IsDisabled: false },
          });
        if (problem === 'uncertain') store.saveAccount(username, null, 'uncertain');
        if (problem === 'emby')
          service.mediaOwnerships.save(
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
            store.settings(),
          );
      }
      return initial.call(this);
    });
    const job = await run();
    expect(changed).toBe(true);
    expect(job.status).toBe('failed');
    expect(createUser).not.toHaveBeenCalled();
    expect(reset).not.toHaveBeenCalled();
    expect(configure).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
    expect(store.takeCredentials(job.id)).toEqual([]);
    expect(store.link(owner)?.remote_id).toBe(problem === 'occupied' ? 'j-river' : undefined);
  },
);

it.each(['lost response', 'existing ID', 'recipient changed'])(
  'retains recovery and withholds the link and credentials after creation with %s',
  async (problem) => {
    const { service, store } = app.jellyport;
    const deliver = vi.spyOn(service.bot!, 'sendCredentials');
    const policy = vi.spyOn(DemoClient.prototype, 'setPolicy');
    const reset = vi.spyOn(DemoClient.prototype, 'setPassword');
    const initial = DemoClient.prototype.createUser;
    const createUser = vi
      .spyOn(DemoClient.prototype, 'createUser')
      .mockImplementation(async function (this: DemoClient, name, password) {
        if (problem === 'existing ID') return { Id: 'j-river', Name: name };
        const result = await initial.call(this, name, password);
        if (problem === 'lost response') throw new Error('synthetic response loss');
        vi.spyOn(service.bot!, 'recipientIdentity').mockResolvedValue({
          id: owner,
          username: 'renamed',
        });
        return result;
      });
    const job = await run();
    expect(job.status).toBe('failed');
    expect(store.account(username)?.status).toBe(
      problem === 'recipient changed' ? 'provisioning' : 'uncertain',
    );
    expect(store.link(owner)).toBeNull();
    expect(store.takeCredentials(job.id)).toEqual([]);
    expect(deliver).not.toHaveBeenCalled();
    expect(reset).not.toHaveBeenCalled();
    if (problem !== 'recipient changed') expect(policy).not.toHaveBeenCalled();
    expect((await post(review)).statusCode).toBe(400);
    expect((await post(create)).json().id).toBe(job.id);
    expect(createUser).toHaveBeenCalledTimes(1);
  },
);

it('restores the encrypted selection and current slot-one membership without promoting stale Discord identity on queue restart', async () => {
  const { service, store } = app.jellyport;
  const paid = service.memberships.save(
    {
      discord_user_id: owner,
      base_username: 'new_member',
      tier_id: 'sloop',
      account_limit: 1,
      access_mode: 'subscription',
      provision_jellyfin: true,
    },
    store.settings(),
  );
  const block = vi
    .spyOn(service as unknown as { schedule: (...args: unknown[]) => void }, 'schedule')
    .mockImplementation(() => {});
  const submit = await post(create);
  expect(submit.statusCode, submit.body).toBe(202);
  const { job, requests } = store.queuedJobs()[0]!;
  expect(requests).toMatchObject([
    {
      username,
      discord_user_id: owner,
      selected_owner: { username: 'new_member', server_id: 'demo-jellyfin' },
      membership_slot: 1,
      membership_revision: paid.revision,
    },
  ]);
  block.mockRestore();
  vi.spyOn(service.bot!, 'recipientIdentity').mockResolvedValue({ id: owner, username: 'changed' });
  const deliver = vi.spyOn(service.bot!, 'sendCredentials');
  const createUser = vi.spyOn(DemoClient.prototype, 'createUser');
  await service.start();
  await service.jobTasks.get(job.id);
  expect(store.job(job.id)?.status).toBe('failed');
  expect(createUser).not.toHaveBeenCalled();
  expect(deliver).not.toHaveBeenCalled();
  expect(store.link(owner)).toBeNull();
  expect((await post(create)).json().id).toBe(job.id);
});
