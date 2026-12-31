import * as dgramNames from 'node:dgram';
import dgram from 'node:dgram';
import * as dnsNames from 'node:dns';
import dns, { lookup as lookUpByName } from 'node:dns';
import * as dnsPromiseNames from 'node:dns/promises';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import * as httpNames from 'node:http';
import http from 'node:http';
import https from 'node:https';
import * as netNames from 'node:net';
import net from 'node:net';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, Events, GatewayIntentBits } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readSnapshotHistory } from '../server/emby-snapshot-reader.js';
import { importJellyfinBackupCatalog } from '../server/jellyfin-backup-reader.js';
import {
  buildJellyfinCatalogIndex,
  readJellyfinCatalogCandidates,
} from '../server/jellyfin-catalog-index.js';
import type { JsonObject, MediaAPI, MediaItem } from '../server/media.js';
import { statePlan } from '../server/migration.js';
import { importPluginBackup } from '../server/plugin-backup.js';
import {
  repeatedRoutine,
  repeatedWrites,
  startWorld,
  type World,
  type Fault,
  type WorldCallName,
  type WorldOptions,
} from './fixtures/world.js';

/**
 * Lies under the guard in every test of this file: what the guard calls when it lets something
 * through. It passes on what is for 127.0.0.1 and writes down everything else without doing it. So
 * when somebody weakens the guard, the tests fail and still nothing leaves this machine. It shares no
 * code with the guard, or one mistake could open both.
 */
function layStub() {
  const record: string[] = [];
  const undo: (() => void)[] = [];
  const put = (target: object, name: string, make: (real: Function) => Function) => {
    const old = Object.getOwnPropertyDescriptor(target, name)!;
    Object.defineProperty(target, name, { ...old, value: make(old.value as Function) });
    undo.push(() => Object.defineProperty(target, name, old));
  };
  const stopped = (what: string) => {
    record.push(what);
    return new Error('Only the stub under the guard stopped this.');
  };
  put(
    net.Socket.prototype,
    'connect',
    (real) =>
      function (this: net.Socket, ...args: unknown[]) {
        const [first, second] = (Array.isArray(args[0]) ? args[0] : args) as unknown[];
        const { host, path } =
          typeof first === 'object' && first !== null
            ? (first as { host?: unknown; path?: unknown })
            : { host: second, path: Number.isNaN(Number(first)) ? first : undefined };
        // A pipe is on this machine: the tools that run the tests may use one.
        if (path || host === '127.0.0.1') return real.apply(this, args);
        const error = stopped(`connection ${String(host)}`);
        setImmediate(() => this.destroy(error));
        return this;
      },
  );
  for (const name of ['send', 'connect'])
    put(dgram.Socket.prototype, name, () => (...args: unknown[]) => {
      throw stopped(`datagram ${String(args.find((arg, n) => n > 0 && typeof arg === 'string'))}`);
    });
  for (const target of [
    dns,
    dns.promises,
    dns.Resolver.prototype,
    dns.promises.Resolver.prototype,
  ]) {
    const promised = target === dns.promises || target === dns.promises.Resolver.prototype;
    for (const name of Object.getOwnPropertyNames(target)) {
      if (!/^(?:lookup|resolve|reverse)/.test(name)) continue;
      put(
        target,
        name,
        (real) =>
          function (this: unknown, ...args: unknown[]) {
            // Every server that listens hands its address over here. It is no name.
            if (name === 'lookup' && args[0] === '127.0.0.1') return real.apply(this, args);
            const error = stopped(`name ${String(args[0])}`);
            if (promised) return Promise.reject(error);
            process.nextTick(args.at(-1) as () => void, error);
            return undefined;
          },
      );
    }
  }
  syncBuiltinESMExports();
  return {
    record,
    remove() {
      for (const step of undo.reverse()) step();
      syncBuiltinESMExports();
    },
  };
}
let stub: ReturnType<typeof layStub>;
beforeEach(() => {
  stub = layStub();
});

let world: World | undefined;
const clients: MediaAPI[] = [];
async function start(options: WorldOptions = {}) {
  return (world = await startWorld({ people: 5, movies: 130, ...options }));
}
function connect(to: World, kind: 'emby' | 'jellyfin' = 'jellyfin') {
  const client = to.clientFactory(to[kind].url, to[kind].key, kind);
  clients.push(client);
  return client;
}
/** Each test closes its world itself, so that what `close` checks is checked. This is for the rest. */
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  const left = world;
  world = undefined;
  left?.takeWrites();
  left?.takeOutside();
  await left?.close().catch(() => {}); // The test itself has seen this result.
  stub.remove();
  expect(stub.record, 'What the guard let through').toEqual([]);
});
/** Everything of these modules that a world could change, reached as a property and by name. */
const network = () =>
  Object.entries<object>({
    ...{ net, dns, dgram, http, https, promises: dns.promises, global: { fetch } },
    ...{ netNames, dnsNames, dnsPromiseNames, dgramNames, httpNames },
    socket: net.Socket.prototype,
    datagrams: dgram.Socket.prototype,
    resolver: dns.Resolver.prototype,
    promised: dns.promises.Resolver.prototype,
    agent: http.globalAgent,
  }).flatMap(([module, from]) =>
    Object.entries<PropertyDescriptor>(Object.getOwnPropertyDescriptors(from)).map(
      // What a getter gives is asked for, except on a prototype, where it needs a real object.
      ([name, { value, get }]) =>
        [
          `${module}.${name}`,
          get && !module.match(/^(?:socket|datagrams)$/) ? get.call(from) : value,
        ] as const,
    ),
  );
function expectSame(now: ReturnType<typeof network>, before: ReturnType<typeof network>) {
  const old = new Map<string, unknown>(before);
  expect(
    now.filter(([name, value]) => !Object.is(value, old.get(name))).map(([name]) => name),
  ).toEqual([]);
  expect(now.length).toBe(before.length);
}
const portIsOpen = (url: string) =>
  new Promise<boolean>((resolve) => {
    const { hostname, port } = new URL(url);
    const socket = net.connect(Number(port), hostname);
    socket.on('connect', () => (socket.destroy(), resolve(true)));
    socket.on('error', () => resolve(false));
  });

async function bot(w: World) {
  const joined = await w.join(async () => {
    const client = new Client({
      intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers],
      rest: { retries: 0, timeout: 2_000 },
    });
    client.on(Events.Error, () => {});
    const ready = new Promise((resolve) => client.once(Events.ClientReady, resolve));
    await client.login(w.discord.token);
    await ready;
    return { client, close: () => client.destroy() };
  });
  return joined;
}

describe('the pretend media servers', () => {
  it('answer the real clients: accounts, permissions, layout, sign-in and folders', async () => {
    const w = await start();
    const jellyfin = connect(w);
    const emby = connect(w, 'emby');
    expect(await emby.systemInfo()).toMatchObject({ Id: w.emby.state.id });
    expect((await emby.users()).map((user) => user.Name)).toContain('Cobalt');
    expect(await jellyfin.libraryFolders!(AbortSignal.timeout(1000))).toHaveLength(2);

    const made = await jellyfin.createUser('pepper_moth', 'a first password');
    expect(made.Policy).toMatchObject({ IsAdministrator: false, IsDisabled: false });
    const template = await jellyfin.user(w.jellyfin.template_id);
    await jellyfin.setPolicy(made.Id, template.Policy!);
    await jellyfin.setConfiguration(made.Id, template.Configuration!);
    await jellyfin.setDisplayPreferences!(
      made.Id,
      await jellyfin.displayPreferences!(w.jellyfin.template_id),
    );
    expect(await jellyfin.user(made.Id)).toMatchObject({
      Policy: template.Policy,
      Configuration: template.Configuration,
    });
    expect(await jellyfin.displayPreferences!(made.Id)).toMatchObject({
      CustomPrefs: { homesection1: 'resume' },
    });
    const server = w.jellyfin.state.id;
    const proof = (password: string) =>
      jellyfin.verifyCreatedAccount!(server, made.Id, 'pepper_moth', password);
    expect(await proof('a first password')).toBe(true);
    await expect(proof('another password')).rejects.toMatchObject({ statusCode: 401 });

    const { username, password } = w.jellyfin.admin;
    const identity = await w.authClient.authenticate(w.jellyfin.url, username, password, server);
    expect(identity).toMatchObject({ serverId: server, username });
    await w.authClient.signOut(w.jellyfin.url, identity.accessToken);
    await expect(
      w.authClient.validateSession(w.jellyfin.url, identity.accessToken, server, identity.userId),
    ).rejects.toMatchObject({ statusCode: 401 });
    expect(await w.authClient.validateApiKey(w.jellyfin.url, w.jellyfin.key)).toMatchObject({
      serverId: server,
    });
    w.takeWrites();
    await w.close();
  });

  it('refuse what the real ones refuse', async () => {
    const w = await start();
    const jellyfin = connect(w);
    const status = (statusCode: number) => ({ statusCode });
    await expect(jellyfin.createUser('JUNIPER', 'x')).rejects.toMatchObject(status(400));
    await expect(jellyfin.createUser('no/slash', 'x')).rejects.toMatchObject(status(400));
    await expect(jellyfin.user('0'.repeat(32))).rejects.toMatchObject(status(404));
    const admin = w.jellyfin.state.get('admin');
    await expect(
      jellyfin.setPolicy(admin.id, { ...admin.policy, IsDisabled: true }),
    ).rejects.toMatchObject(status(403));
    const wrong = w.clientFactory(w.emby.url, 'not the key', 'emby');
    clients.push(wrong);
    await expect(wrong.users()).rejects.toMatchObject(status(401));
    // An account that is off answers 403, which proves nothing about the password.
    const off = w.jellyfin.state.get('driftwood');
    await expect(
      jellyfin.verifyCreatedAccount!(w.jellyfin.state.id, off.id, off.name, 'x'),
    ).rejects.toMatchObject(status(403));
    expect(w.takeWrites().map(({ call, applied }) => [call, applied])).toEqual([
      ['make_account', false],
      ['make_account', false],
      ['set_policy', false],
      ['sign_in', false],
    ]);
    await w.close();
  });

  it('count failed sign-ins by themselves, whatever is written', async () => {
    const w = await start();
    const jellyfin = connect(w);
    const account = w.jellyfin.state.add({ name: 'counted' }, 'right');
    const before = (await jellyfin.user(account.id)).Policy!;
    await jellyfin.verifyCreatedAccount!(w.jellyfin.state.id, account.id, 'counted', 'wrong').catch(
      () => {},
    );
    await jellyfin.setPolicy(account.id, { ...before, IsDisabled: true });
    expect((await jellyfin.user(account.id)).Policy).toEqual({
      ...before,
      IsDisabled: true,
      InvalidLoginAttemptCount: 1,
    });
    w.takeWrites();
    await w.close();
  });

  it('refuse half a permission set, and to lose the last administrator', async () => {
    const w = await start();
    const jellyfin = connect(w);
    const { id, policy } = w.jellyfin.state.get('juniper');
    const admin = w.jellyfin.state.get('admin');
    const set = (account: string, value: JsonObject) =>
      jellyfin.setPolicy(account, value).then(
        () => 204,
        (error: { statusCode: number }) => error.statusCode,
      );
    for (const field of ['AuthenticationProviderId', 'PasswordResetProviderId']) {
      const { [field]: _left, ...half } = policy;
      expect(await set(id, { ...half, IsDisabled: true })).toBe(400);
      expect(await set(id, { ...half, [field]: '' })).toBe(400);
    }
    expect(w.jellyfin.state.get('juniper').policy).toEqual(policy);
    const plain = { ...admin.policy, IsAdministrator: false };
    expect(await set(admin.id, plain)).toBe(403);
    expect(await set(admin.id, { ...plain, IsDisabled: true })).toBe(403);
    // Another one that is off does not count.
    const second = w.jellyfin.state.add({ name: 'second', administrator: true, off: true });
    expect(await set(admin.id, plain)).toBe(403);
    second.policy.IsDisabled = false;
    expect(await set(admin.id, plain)).toBe(204);
    expect(await set(second.id, { ...second.policy, IsAdministrator: false })).toBe(403);
    w.takeWrites();
    await w.close();
  });

  it('end the sessions of an account that is turned off', async () => {
    const w = await start();
    const jellyfin = connect(w);
    const state = w.jellyfin.state;
    const account = state.add({ name: 'member' }, 'right');
    // The carried client lets administrators in only, so these two ask by themselves.
    const signIn = async () => {
      const answer = await fetch(`${w.jellyfin.url}/Users/AuthenticateByName`, {
        method: 'POST',
        body: JSON.stringify({ Username: 'member', Pw: 'right' }),
      });
      return ((await answer.json()) as { AccessToken: string }).AccessToken;
    };
    const valid = async (token: string) =>
      (
        await fetch(`${w.jellyfin.url}/Users/Me`, {
          headers: { Authorization: `MediaBrowser Token="${token}"` },
        })
      ).status;
    const [first, second] = [await signIn(), await signIn()];
    expect([await valid(first), await valid(second)]).toEqual([200, 200]);
    await jellyfin.setPolicy(account.id, { ...account.policy, IsDisabled: true });
    await jellyfin.setPolicy(account.id, { ...account.policy, IsDisabled: false });
    expect([await valid(first), await valid(second)]).toEqual([401, 401]);
    // Also when somebody else did it.
    const third = await signIn();
    account.policy.IsDisabled = true;
    expect(await valid(third)).toBe(401);
    w.takeWrites();
    await w.close();
  });

  it.each(['emby', 'jellyfin'] as const)(
    'leave a deleted account out of a whole list, and answer 404 for it (%s)',
    async (kind) => {
      const w = await start();
      const client = connect(w, kind);
      const { id } = w[kind].state.get('juniper');
      const names = async () => (await client.users()).map((user) => user.Name);
      const all = await names();
      expect(all).toContain('juniper');
      w[kind].state.accounts.delete(id);
      expect(await names()).toEqual(all.filter((name) => name !== 'juniper'));
      expect(w.calls.at(-1)).toMatchObject({ call: 'accounts', status: 200, state: 'answered' });
      await expect(client.user(id)).rejects.toMatchObject({ statusCode: 404 });
      await w.close();
    },
  );

  it('change only the marks that are sent, and only for who may see the title', async () => {
    const w = await start();
    const jellyfin = connect(w);
    const { id, marks } = w.jellyfin.state.get('juniper');
    const titles = w.jellyfin.state.titles;
    const [first, second] = titles as [MediaItem, MediaItem];
    marks.set(second.Id, { PlayCount: 4, PlaybackPositionTicks: 9 });
    expect(await jellyfin.migrationCapabilities!()).toMatchObject({ userData: true });
    await jellyfin.updateUserData!(id, second.Id, { Played: true });
    expect(marks.get(second.Id)).toEqual({ PlayCount: 4, PlaybackPositionTicks: 9, Played: true });
    expect((await jellyfin.destinationItems!(id, titles.slice(0, 9))).length).toBe(9);

    // Nothing but the folder of series is allowed any more.
    const tv = w.jellyfin.state.folders()[1]!.ItemId;
    Object.assign(w.jellyfin.state.get('juniper').policy, {
      EnableAllFolders: false,
      EnabledFolders: [tv],
    });
    const seen = await jellyfin.destinationItems!(id, titles.slice(0, 9));
    expect(new Set(seen.map((title) => title.Type))).toEqual(new Set(['Series', 'Episode']));
    await expect(jellyfin.updateUserData!(id, first.Id, { Played: true })).rejects.toMatchObject({
      statusCode: 404,
    });

    w.jellyfin.state.safe_marks = false;
    expect(await connect(w).migrationCapabilities!()).toMatchObject({ userData: false });
    w.takeWrites();
    await w.close();
  });
});

describe('a fault', () => {
  it('loses the answer to a make that succeeded', async () => {
    const w = await start();
    const jellyfin = connect(w);
    const lost = w.inject({
      service: 'jellyfin',
      call: 'make_account',
      when: (call) => call.target === 'pepper_moth',
      fault: { kind: 'lost' },
    });
    await jellyfin.createUser('somebody_else', 'x');
    expect(lost.hits).toBe(0);
    await expect(jellyfin.createUser('pepper_moth', 'x')).rejects.toThrow('may have been applied');
    expect((await jellyfin.users()).map((user) => user.Name)).toContain('pepper_moth');
    expect(w.takeWrites()).toMatchObject([
      { target: 'somebody_else', applied: true, state: 'answered', status: 200 },
      { target: 'pepper_moth', applied: true, state: 'lost', status: null },
    ]);
    await w.close();
  });

  it('loses a request before it did anything', async () => {
    const w = await start();
    w.inject({
      service: 'jellyfin',
      call: 'make_account',
      fault: { kind: 'lost', applied: false },
    });
    await expect(connect(w).createUser('pepper_moth', 'x')).rejects.toThrow();
    expect(w.jellyfin.state.find('pepper_moth')).toBeUndefined();
    expect(w.takeWrites()).toMatchObject([{ call: 'make_account', applied: false, state: 'lost' }]);
    await w.close();
  });

  it('refuses, or fails with a 5xx that was applied all the same', async () => {
    const w = await start();
    const jellyfin = connect(w);
    const { id, policy } = w.jellyfin.state.get('juniper');
    const off = { ...policy, IsDisabled: true };
    const set = { service: 'jellyfin', call: 'set_policy' } as const;
    w.inject({ ...set, fault: { kind: 'status', status: 403 } });
    w.inject({ ...set, fault: { kind: 'status', status: 500, applied: true } });
    await expect(jellyfin.setPolicy(id, off)).rejects.toMatchObject({ statusCode: 403 });
    expect(w.jellyfin.state.get('juniper').policy.IsDisabled).toBe(false);
    await expect(jellyfin.setPolicy(id, off)).rejects.toMatchObject({ statusCode: 500 });
    expect(w.jellyfin.state.get('juniper').policy.IsDisabled).toBe(true);
    expect(w.takeWrites().map((write) => [write.status, write.applied])).toEqual([
      [403, false],
      [500, true],
    ]);
    await w.close();
  });

  it('answers too late, and a request can still land after nobody waits for it', async () => {
    const w = await start({ timeoutMs: 150 });
    const jellyfin = connect(w);
    w.inject({ service: 'jellyfin', call: 'accounts', fault: { kind: 'slow', ms: 20 } });
    expect((await jellyfin.users()).length).toBeGreaterThan(5);
    const held = w.inject({
      service: 'jellyfin',
      call: 'make_account',
      fault: { kind: 'hold', late: true },
    });
    await expect(jellyfin.createUser('pepper_moth', 'x')).rejects.toThrow('timed out');
    await expect.poll(() => w.writes[0]!.state).toBe('lost');
    expect(w.jellyfin.state.find('pepper_moth')).toBeUndefined();
    held.release();
    await expect.poll(() => w.jellyfin.state.find('pepper_moth')?.name).toBe('pepper_moth');
    expect(w.takeWrites()).toMatchObject([{ applied: true, state: 'lost' }]);
    await w.close();
  });

  it('holds an answer while a module is stopped half-way, and the module finds the result', async () => {
    const w = await start();
    const module = await w.join(() => connect(w));
    const held = w.inject({
      service: 'jellyfin',
      call: 'make_account',
      fault: { kind: 'hold' },
    });
    const making = module.now.createUser('pepper_moth', 'x').catch((error: Error) => error);
    await held.met;
    await module.stop();
    expect(await making).toBeInstanceOf(Error);
    expect(() => module.now).toThrow();
    const again = await module.start();
    expect((await again.users()).some((user) => user.Name === 'pepper_moth')).toBe(true);
    expect(w.takeWrites()).toHaveLength(1);
    await w.close();
  });

  it('breaks an answer off, and leaves an account out of a list', async () => {
    const w = await start();
    const jellyfin = connect(w);
    const all = (await jellyfin.users()).length;
    const list = { service: 'jellyfin', call: 'accounts' } as const;
    // The client reads such a list three times before it gives up.
    w.inject({ ...list, fault: { kind: 'cut' } });
    await expect(jellyfin.users()).rejects.toThrow();
    w.inject({
      ...list,
      fault: { kind: 'alter', answer: (users) => (users as unknown[]).slice(1) },
    });
    expect(await jellyfin.users()).toHaveLength(all - 1);
    expect(await jellyfin.users()).toHaveLength(all);
    await w.close();
  });

  it('lets somebody else change a permission between a read and a write', async () => {
    const w = await start();
    const jellyfin = connect(w);
    const { id } = w.jellyfin.state.get('juniper');
    w.inject({
      service: 'jellyfin',
      call: 'account',
      skip: 1,
      fault: {
        kind: 'meanwhile',
        when: 'after',
        do: () => (w.jellyfin.state.get('juniper').policy.EnableRemoteAccess = false),
      },
    });
    const allowed = async () => (await jellyfin.user(id)).Policy!.EnableRemoteAccess;
    expect(await allowed()).toBe(true); // Goes through.
    expect(await allowed()).toBe(true); // Answered with what it was; changed right after.
    expect(await allowed()).toBe(false);
    expect(w.takeWrites()).toEqual([]); // Not a write of the app.
    await w.close();
  });

  it('gives a template back with a field added', async () => {
    const w = await start();
    const jellyfin = connect(w);
    w.jellyfin.state.stored = (part, value) =>
      part === 'policy' ? { ...value, AddedByTheServer: true } : value;
    const { Id: id } = await jellyfin.createUser('pepper_moth', 'x');
    const { Policy } = await jellyfin.user(w.jellyfin.template_id);
    expect(Policy).not.toHaveProperty('AddedByTheServer');
    await jellyfin.setPolicy(id, Policy!);
    expect((await jellyfin.user(id)).Policy).toEqual({ ...Policy, AddedByTheServer: true });
    w.takeWrites();
    await w.close();
  });

  it('can make it another server, or take the key away', async () => {
    const w = await start();
    const jellyfin = connect(w);
    w.jellyfin.state.id = 'f'.repeat(32);
    expect((await jellyfin.systemInfo()).Id).toBe('f'.repeat(32));
    w.jellyfin.state.keys.clear();
    await expect(jellyfin.users()).rejects.toMatchObject({ statusCode: 401 });
    await w.close();
  });

  it('that was never met fails the test, unless it was taken back', async () => {
    const w = await start();
    const fault = { kind: 'lost' } as const;
    w.inject({ service: 'emby', call: 'accounts', fault }).remove();
    w.inject({ service: 'emby', call: 'account', fault });
    await expect(w.close()).rejects.toThrow('did nothing: emby account');
  });
});

/** Changes that a fault makes beside another one, and how often. */
const count = (
  w: World,
  call: WorldCallName,
  service: 'jellyfin' | 'discord',
  kind: 'before' | 'after',
) => {
  const seen = { times: 0 };
  const active = w.inject({
    service,
    call,
    fault: { kind: 'meanwhile', when: kind, do: () => void seen.times++ },
  });
  return { seen, active };
};

describe('a fault does what it says, or was not met', () => {
  it.each<[string, Fault, boolean]>([
    ['a status', { kind: 'status', status: 503 }, false],
    ['a status after it was done', { kind: 'status', status: 503, applied: true }, true],
    ['a lost request', { kind: 'lost', applied: false }, false],
    ['a lost answer', { kind: 'lost' }, true],
    ['half an answer', { kind: 'cut' }, true],
  ])(
    'beside %s: something else happens, and an unused change is not met',
    async (_, fault, applied) => {
      const w = await start();
      const jellyfin = connect(w);
      const { id, policy } = w.jellyfin.state.get('juniper');
      const decides = w.inject({ service: 'jellyfin', call: 'set_policy', fault });
      const order: unknown[] = [];
      const off = () => order.push(w.jellyfin.state.get('juniper').policy.IsDisabled);
      for (const when of ['before', 'after'] as const)
        w.inject({
          service: 'jellyfin',
          call: 'set_policy',
          fault: { kind: 'meanwhile', when, do: off },
        });
      const change = w.inject({
        service: 'jellyfin',
        call: 'set_policy',
        fault: { kind: 'alter', answer: () => ({ changed: true }) },
      });
      await expect(jellyfin.setPolicy(id, { ...policy, IsDisabled: true })).rejects.toThrow();
      expect(order).toEqual([false, applied]);
      expect([decides.hits, change.hits]).toEqual([1, 0]);
      expect(w.takeWrites()).toMatchObject([{ applied }]);
      await expect(w.close()).rejects.toThrow('did nothing: jellyfin set_policy');
    },
  );

  it('changes an answer that is only late', async () => {
    const w = await start();
    const slow = w.inject({
      service: 'jellyfin',
      call: 'accounts',
      fault: { kind: 'slow', ms: 30 },
    });
    const change = w.inject({
      service: 'jellyfin',
      call: 'accounts',
      fault: { kind: 'alter', answer: () => [] },
    });
    const began = performance.now();
    expect(await connect(w).users()).toEqual([]);
    expect(performance.now() - began).toBeGreaterThan(25);
    expect([slow.hits, change.hits]).toEqual([1, 1]);
    await w.close();
  });

  it('is not met by a change that changes nothing', async () => {
    const w = await start();
    const jellyfin = connect(w);
    const same = w.inject({
      service: 'jellyfin',
      call: 'accounts',
      fault: { kind: 'alter', answer: (list) => (list as unknown[]).filter(() => true) },
    });
    await jellyfin.users();
    expect(same.hits).toBe(0);
    await expect(w.close()).rejects.toThrow('did nothing: jellyfin accounts');
  });

  it('says when the function of the test itself fails', async () => {
    const w = await start();
    const broken = () => {
      throw new Error('a mistake in the test');
    };
    w.inject({
      service: 'jellyfin',
      call: 'set_policy',
      fault: { kind: 'meanwhile', when: 'before', do: broken },
    });
    const { id, policy } = w.jellyfin.state.get('juniper');
    await expect(connect(w).setPolicy(id, policy)).rejects.toThrow();
    w.takeWrites();
    await expect(w.close()).rejects.toThrow('a mistake in the test');
    world = undefined;
    const again = await start();
    again.inject({
      service: 'jellyfin',
      call: 'set_policy',
      fault: { kind: 'meanwhile', when: 'before', do: async () => {} },
    });
    await expect(connect(again).setPolicy(id, policy)).rejects.toThrow();
    again.takeWrites();
    await expect(again.close()).rejects.toThrow('must happen at once');
  });

  it('is refused where a call cannot have it', async () => {
    const w = await start();
    const refuses = (call: WorldCallName, fault: Fault) =>
      expect(() => w.inject({ service: 'discord', call, fault })).toThrow('cannot have');
    for (const call of ['identify', 'ask_members', 'gateway_message'] as const) {
      refuses(call, { kind: 'status', status: 500 });
      refuses(call, { kind: 'cut' });
    }
    refuses('gateway_message', { kind: 'hold' });
    refuses('gateway_message', { kind: 'slow', ms: 5 });
    refuses('gateway_message', { kind: 'alter', answer: () => null });
    expect(() => w.inject({ service: 'emby', fault: { kind: 'slow', ms: 0 } })).toThrow();
    expect(() => w.inject({ service: 'emby', fault: { kind: 'status', status: 99 } })).toThrow();
    // For any call: it waits for one that can have it.
    const status = w.inject({
      service: 'discord',
      fault: { kind: 'status', status: 500 },
      skip: 1,
    });
    const { now } = await bot(w); // `gateway` goes through, then `identify` is passed over.
    expect(status.hits).toBe(0);
    await expect(
      now.client.guilds.fetch({ guild: w.discord.server_id, force: true }),
    ).rejects.toThrow();
    expect(status.hits).toBe(1);
    await w.close();
  });
});

describe('a fault on the live connection of Discord', () => {
  async function asking() {
    const w = await start();
    const { now } = await bot(w);
    const guild = await now.client.guilds.fetch(w.discord.server_id);
    const inject = (fault: Fault) => w.inject({ service: 'discord', call: 'ask_members', fault });
    return { w, client: now.client, guild, inject, all: w.discord.gateway.members.size };
  }

  it('changes the member list', async () => {
    const { w, guild, inject, all } = await asking();
    const change = inject({
      kind: 'alter',
      answer: (body) => {
        const list = body as { members: unknown[] };
        return { ...list, members: list.members.slice(3) };
      },
    });
    expect((await guild.members.fetch()).size).toBe(all - 3);
    expect(change.hits).toBe(1);
    expect((await guild.members.fetch()).size).toBe(all);
    await w.close();
  });

  it('lets something happen just before the list is read, or just after', async () => {
    const { w, guild, inject } = await asking();
    const id = w.discord.id('juniper');
    const { sloop } = w.discord.roles;
    const had = [...w.discord.gateway.members.get(id)!.roles];
    // Silent: only the list itself can tell the client.
    const take = () => w.discord.gateway.update(id, [], true);
    const listed = async () => (await guild.members.fetch()).get(id)!.roles.cache.has(sloop);
    const after = inject({ kind: 'meanwhile', when: 'after', do: take });
    expect(await listed()).toBe(true); // As it was when the list was read.
    expect(after.hits).toBe(1);
    expect(await listed()).toBe(false);
    w.discord.gateway.update(id, had, true);
    const before = inject({ kind: 'meanwhile', when: 'before', do: take });
    expect(await listed()).toBe(false);
    expect(before.hits).toBe(1);
    await w.close();
  });

  it('answers late, and events still arrive while a list is held', async () => {
    const { w, client, guild, inject, all } = await asking();
    const slow = inject({ kind: 'slow', ms: 40 });
    const began = performance.now();
    expect((await guild.members.fetch()).size).toBe(all);
    expect(performance.now() - began).toBeGreaterThan(35);
    expect(slow.hits).toBe(1);

    const held = inject({ kind: 'hold' });
    const list = guild.members.fetch();
    await held.met;
    const event = new Promise((resolve) => client.once(Events.GuildMemberUpdate, resolve));
    w.discord.gateway.update(w.discord.id('juniper'), []);
    await event;
    let done = false;
    void list.then(() => (done = true));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(done).toBe(false);
    held.release();
    expect((await list).size).toBe(all);

    // Only read at the end of the wait: what happened meanwhile is in it.
    const late = inject({ kind: 'hold', late: true });
    const second = guild.members.fetch();
    await late.met;
    w.discord.gateway.join('late_arrival', [], { silent: true });
    late.release();
    expect((await second).size).toBe(all + 1);
    await w.close();
  });

  it.each([true, false])('breaks the connection (request arrived: %s)', async (applied) => {
    const { w, client, guild, inject } = await asking();
    const { traffic } = w.discord.gateway;
    const back = new Promise((resolve) => client.once(Events.ShardReady, resolve));
    const lists = traffic.lists;
    const lost = inject({ kind: 'lost', applied });
    await expect(guild.members.fetch({ time: 200 })).rejects.toThrow();
    expect(lost.hits).toBe(1);
    expect(traffic.lists - lists).toBe(applied ? 1 : 0);
    expect(w.calls.filter((call) => call.call === 'ask_members')).toMatchObject([
      { applied, state: 'lost' },
    ]);
    await back; // Before it, discord.js cannot be stopped.
    expect(traffic.connections).toBe(2);
    await w.close();
  });

  it('is not met when the gateway never answers', async () => {
    const { w, guild, inject } = await asking();
    w.discord.gateway.faults.failedRoster = true;
    const held = inject({ kind: 'hold' });
    await expect(guild.members.fetch({ time: 100 })).rejects.toThrow();
    expect(held.hits).toBe(0);
    await expect(w.close()).rejects.toThrow('did nothing: discord ask_members');
  });

  it('works on signing in, and what follows waits behind it', async () => {
    const w = await start();
    const held = w.inject({ service: 'discord', call: 'identify', fault: { kind: 'hold' } });
    const change = w.inject({
      service: 'discord',
      call: 'identify',
      fault: {
        kind: 'alter',
        answer: (body) => {
          const ready = body as { application: object };
          return { ...ready, application: { ...ready.application, flags: 4096 } };
        },
      },
    });
    const joining = bot(w);
    await held.met;
    let done = false;
    void joining.then(() => (done = true));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(done).toBe(false);
    held.release();
    const { now } = await joining;
    expect(now.client.application!.flags.bitfield).toBe(4096);
    expect(now.client.guilds.cache.get(w.discord.server_id)?.available).toBe(true);
    expect([held.hits, change.hits]).toEqual([1, 1]);
    await w.close();
  });

  it('works on a message that has no answer', async () => {
    const { w, client } = await asking();
    const { seen, active } = count(w, 'gateway_message', 'discord', 'after');
    client.user!.setPresence({ status: 'idle' });
    await expect.poll(() => seen.times).toBe(1);
    expect(active.hits).toBe(1);
    const lost = w.inject({
      service: 'discord',
      call: 'gateway_message',
      fault: { kind: 'lost', applied: false },
    });
    client.user!.setPresence({ status: 'dnd' });
    await lost.met;
    expect(w.takeWrites()).toMatchObject([
      { applied: true, state: 'answered' },
      { applied: false, state: 'lost' },
    ]);
    await w.close();
  });
});

describe('the list of writes', () => {
  it('has every write of both servers, and no password', async () => {
    const w = await start();
    const jellyfin = connect(w);
    const emby = connect(w, 'emby');
    const juniper = w.jellyfin.state.get('juniper');
    const title = w.jellyfin.state.titles[0]!;
    const { policy } = w.emby.state.get('juniper');
    const { Id: id } = await jellyfin.createUser('pepper_moth', 'the secret words');
    await jellyfin.setPassword(id, 'other secret words');
    await jellyfin.setPolicy(id, juniper.policy);
    await jellyfin.setConfiguration(id, juniper.configuration);
    await jellyfin.setDisplayPreferences!(id, juniper.layout);
    await jellyfin.updateUserData!(juniper.id, title.Id, { Played: true });
    await jellyfin.createJellyfinBackup!();
    await emby.setPolicy(w.emby.state.get('juniper').id, { ...policy, IsDisabled: true });
    await w.authClient
      .authenticate(w.jellyfin.url, 'admin', 'a wrong password')
      .catch(() => undefined);
    const writes = w.takeWrites();
    expect(writes.map(({ service, call, session }) => [service, call, session])).toEqual([
      ['jellyfin', 'make_account', false],
      ['jellyfin', 'set_password', false],
      ['jellyfin', 'set_policy', false],
      ['jellyfin', 'set_configuration', false],
      ['jellyfin', 'set_layout', false],
      ['jellyfin', 'set_marks', false],
      ['jellyfin', 'make_backup', false],
      ['emby', 'set_policy', false],
      ['jellyfin', 'sign_in', true],
    ]);
    expect(writes[5]).toMatchObject({
      target: juniper.id,
      item: title.Id,
      body: { Played: true },
    });
    expect(JSON.stringify(w.calls)).not.toMatch(/secret words|wrong password/);
    // Reads are on the list of calls only.
    expect(w.calls.filter((call) => call.call === 'contract')).toHaveLength(1);
    expect(w.writes).toHaveLength(writes.length);
    await w.close();
  });

  it('has a write to an address that nobody knows, and the test fails for it', async () => {
    const w = await start();
    for (const [url, method] of [
      [`${w.jellyfin.url}/Users/${'a'.repeat(32)}`, 'DELETE'],
      [`${w.emby.url}/Users/New`, 'POST'],
      [`${w.discord.url}/api/v10/guilds/1/members/2/roles/3`, 'PUT'],
    ] as const)
      expect((await fetch(url, { method })).ok).toBe(false);
    expect(w.takeWrites().map(({ service, method, call }) => [service, method, call])).toEqual([
      ['jellyfin', 'DELETE', 'unknown'],
      ['emby', 'POST', 'unknown'],
      ['discord', 'PUT', 'unknown'],
    ]);
    // What somebody watched is never read from the live Emby, so it has no such address.
    await fetch(`${w.emby.url}/Users/${w.emby.state.get('juniper').id}/Items`);
    await expect(w.close()).rejects.toThrow(/does not have: jellyfin DELETE .*emby GET .*Items/);
  });

  it('has a write whose sender left before the end of it', async () => {
    const w = await start();
    const { port } = new URL(w.jellyfin.url);
    const socket = net.connect(Number(port), '127.0.0.1');
    socket.on('error', () => {});
    socket.write('POST /Users/New HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\n{"Name"');
    await expect.poll(() => w.writes.length).toBe(1);
    socket.destroy();
    await expect.poll(() => w.writes[0]!.state).toBe('lost');
    expect(w.takeWrites()).toMatchObject([{ method: 'POST', path: '/Users/New', applied: false }]);
    // Nobody could say what it was, so `close` names it.
    await expect(w.close()).rejects.toThrow('jellyfin POST /Users/New');
  });

  it('must be looked at by every test', async () => {
    const w = await start();
    await connect(w).createUser('pepper_moth', 'x');
    await expect(w.close()).rejects.toThrow('did not look at: jellyfin make_account');
  });

  it('shows an account that was made twice, whatever its password', async () => {
    const w = await start();
    const jellyfin = connect(w);
    w.inject({ service: 'jellyfin', call: 'make_account', fault: { kind: 'lost' } });
    await expect(jellyfin.createUser('pepper_moth', 'one password')).rejects.toThrow();
    await jellyfin.createUser('somebody_else', 'one password');
    expect(repeatedWrites(w.writes)).toEqual([]);
    await expect(jellyfin.createUser('Pepper_Moth', 'another one')).rejects.toThrow();
    const { id, policy } = w.jellyfin.state.get('pepper_moth');
    await jellyfin.setPassword(id, 'a third');
    await jellyfin.setPassword(id, 'a fourth');
    const off = { ...policy, IsDisabled: true };
    await jellyfin.setPolicy(id, off);
    const { InvalidLoginAttemptCount: _count, ...rest } = off as JsonObject;
    await jellyfin.setPolicy(id, { InvalidLoginAttemptCount: 3, ...rest });
    expect(repeatedWrites(w.takeWrites()).map(({ n, call }) => [n, call])).toEqual([
      [3, 'make_account'],
      [5, 'set_password'],
      [7, 'set_policy'],
    ]);
    await w.close();
  });

  it('does not take a clear no for the first of two', async () => {
    const w = await start();
    const jellyfin = connect(w);
    const make = (name: string) =>
      jellyfin.createUser(name, 'x').then(
        () => true,
        () => false,
      );
    const answer = (status: number, applied = false) =>
      w.inject({
        service: 'jellyfin',
        call: 'make_account',
        fault: { kind: 'status', status, applied },
      });
    answer(403);
    expect([await make('allowed_later'), await make('allowed_later')]).toEqual([false, true]);
    expect(repeatedWrites(w.takeWrites())).toEqual([]);
    // Nobody can know here whether it was done, or it was done although the answer is a no.
    for (const [status, applied] of [
      [500, false],
      [408, false],
      [403, true],
    ] as const) {
      answer(status, applied);
      expect(await make(`unclear_${status}_${applied}`)).toBe(false);
      await make(`unclear_${status}_${applied}`);
      expect(repeatedWrites(w.takeWrites())).toMatchObject([{ call: 'make_account' }]);
    }
    // Made, and then made again and refused, is still twice.
    expect([await make('twice'), await make('twice')]).toEqual([true, false]);
    expect(repeatedWrites(w.takeWrites())).toMatchObject([{ target: 'twice', status: 400 }]);
    await w.close();
  });

  it('does not take normal use for a repeat, and shows it apart', async () => {
    const w = await start();
    const joined = await bot(w);
    const send = async (text: string) => {
      const { client } = joined.now;
      await client.application!.commands.set([], w.discord.server_id);
      const guild = await client.guilds.fetch(w.discord.server_id);
      await (await guild.members.fetch(w.discord.id('juniper'))).send(text);
    };
    await send('the first message');
    await joined.restart();
    await send('another message');
    expect(repeatedWrites(w.writes)).toEqual([]);
    expect(repeatedRoutine(w.writes).map((write) => write.call)).toEqual([
      'set_commands',
      'open_chat',
    ]);
    await joined.restart();
    await send('the first message');
    expect(repeatedWrites(w.takeWrites())).toMatchObject([
      { call: 'send_message', target: w.discord.id('juniper') },
    ]);
    await w.close();
  });

  it('shows what was sent twice', async () => {
    const w = await start();
    const jellyfin = connect(w);
    const { id, policy } = w.jellyfin.state.get('juniper');
    const other = w.jellyfin.state.get('fenwick');
    await jellyfin.setPolicy(id, { ...policy, IsDisabled: true });
    await jellyfin.setPolicy(id, { ...policy, IsDisabled: false });
    await jellyfin.setPolicy(other.id, { ...policy, IsDisabled: true });
    expect(repeatedWrites(w.writes)).toEqual([]);
    await jellyfin.setPolicy(id, { ...policy, IsDisabled: true });
    expect(repeatedWrites(w.takeWrites())).toMatchObject([{ n: 4, target: id }]);
    await w.close();
  });
});

describe('the pretend Discord', () => {
  it('serves the real discord.js: members, one member, commands and private messages', async () => {
    const w = await start();
    const { now } = await bot(w);
    const guild = await now.client.guilds.fetch(w.discord.server_id);
    const members = await guild.members.fetch();
    const named = (name: string) => members.get(w.discord.id(name))!;
    // Random but for its beginning: discord.js would cut off a "Bot" or "Bearer".
    expect(w.discord.token).toMatch(/^pretend[\w-]{56}$/);
    // Everybody in the server, and the bot.
    expect(members.size).toBe(w.people.filter((one) => one.in_server).length + 1);
    expect(named('q_harrow').nickname).toBe('Quill Harrow');
    expect(named('nightjar77').user.globalName).toBe('Sable Finch');
    expect(Date.now() - named('lantern').joinedTimestamp!).toBeLessThan(24 * 3600_000);
    expect(named('juniper').roles.cache.has(w.discord.roles.sloop)).toBe(true);

    await now.client.application!.commands.set([], w.discord.server_id);
    const { password } = w.jellyfin.admin;
    await named('juniper').send(`Username: admin\nPassword: ${password}`);
    await expect(named('shut_door').send('hello')).rejects.toMatchObject({ code: 50007 });
    now.client.user!.setPresence({ status: 'idle' }); // Goes over the live connection.
    await expect.poll(() => w.writes.length).toBe(6);
    const writes = w.takeWrites();
    expect(writes).toMatchObject([
      { call: 'set_commands', applied: true },
      { call: 'open_chat', target: w.discord.id('juniper') },
      { call: 'send_message', target: w.discord.id('juniper'), applied: true, status: 200 },
      { call: 'open_chat', target: w.discord.id('shut_door') },
      { call: 'send_message', target: w.discord.id('shut_door'), applied: false, status: 403 },
      { call: 'gateway_message', method: 'op 3' },
    ]);
    expect(JSON.stringify(writes)).not.toContain(password);
    expect(w.discord.gateway.messages.map((message) => w.signInWith(message))).toEqual([
      'admin',
      null,
    ]);
    await w.close();
  });

  it('loses the answer to a message that arrived, and gives a partial list', async () => {
    const w = await start();
    const { now } = await bot(w);
    const guild = await now.client.guilds.fetch(w.discord.server_id);
    const member = await guild.members.fetch(w.discord.id('juniper'));
    w.inject({ service: 'discord', call: 'send_message', fault: { kind: 'lost' } });
    await expect(member.send('hello')).rejects.toThrow();
    expect(w.discord.gateway.messages).toHaveLength(1);
    expect(w.takeWrites().at(-1)).toMatchObject({ applied: true, state: 'lost' });

    // The same with the switch of the gateway itself: it has the message.
    w.discord.gateway.faults.dropMessageResponse = true;
    await expect(member.send('hello again')).rejects.toThrow();
    expect(w.discord.gateway.messages.at(-1)).toMatchObject({ outcome: 'lost-response' });
    expect(w.takeWrites()).toMatchObject([{ call: 'send_message', applied: true, state: 'lost' }]);

    const count = w.discord.gateway.members.size;
    w.discord.gateway.faults.incompleteRoster = true;
    expect((await guild.members.fetch()).size).toBeLessThanOrEqual(count);
    w.inject({
      service: 'discord',
      call: 'members',
      fault: { kind: 'alter', answer: (list) => (list as unknown[]).slice(2) },
    });
    expect((await guild.members.list({ limit: 1000 })).size).toBe(count - 3);
    w.inject({ service: 'discord', call: 'ask_members', fault: { kind: 'lost' } });
    await expect(guild.members.fetch({ time: 100 })).rejects.toThrow();
    await w.close();
  });

  it('loses a member and a role, and tells the bot', async () => {
    const w = await start();
    const { now } = await bot(w);
    const guild = await now.client.guilds.fetch(w.discord.server_id);
    await guild.members.fetch();
    const id = w.discord.id('juniper');
    const left = new Promise((resolve) => now.client.once(Events.GuildMemberRemove, resolve));
    w.discord.leave('juniper');
    await left;
    await expect(guild.members.fetch({ user: id, force: true })).rejects.toMatchObject({
      code: 10007,
    });
    const deleted = new Promise((resolve) => now.client.once(Events.GuildRoleDelete, resolve));
    w.discord.deleteRole('sloop');
    await deleted;
    expect((await guild.roles.fetch()).has(w.discord.roles.sloop)).toBe(false);
    const bramble = await guild.members.fetch({ user: w.discord.id('bramble'), force: true });
    expect(bramble.roles.cache.has(w.discord.roles.verified)).toBe(true);
    expect(bramble.roles.cache.has(w.discord.roles.sloop)).toBe(false);
    await w.close();
  });

  it('goes down and comes back, and the bot finds it again', async () => {
    const w = await start();
    const { now } = await bot(w);
    const { url } = w.discord;
    const connections = () => w.discord.gateway.traffic.connections;
    expect(connections()).toBe(1);
    const back = new Promise((resolve) => now.client.once(Events.ShardReady, resolve));
    await w.discord.stop();
    expect(await portIsOpen(url)).toBe(false);
    w.discord.gateway.update(w.discord.id('juniper'), []); // Nobody hears it.
    await w.discord.start();
    expect(w.discord.url).toBe(url);
    await back;
    expect(connections()).toBe(2);
    const guild = await now.client.guilds.fetch(w.discord.server_id);
    const member = await guild.members.fetch({ user: w.discord.id('juniper'), force: true });
    expect(member.roles.cache.has(w.discord.roles.sloop)).toBe(false);
    await w.close();
  });
});

describe('the nightly files', () => {
  /** Reads both files the way the helper does, and matches one person's history. */
  async function read(w: World, name: string) {
    const output = (file: string) => join(w.folders.snapshots, file);
    const captured = await importPluginBackup(
      w.files.emby_folder,
      output('history.db'),
      w.emby.state.id,
    );
    const { id } = w.emby.state.get(name);
    const history = readSnapshotHistory(
      output('history.db'),
      id,
      captured.identities,
      'played_favorites',
    );
    const [archive] = readdirSync(w.files.jellyfin_folder);
    await importJellyfinBackupCatalog(join(w.files.jellyfin_folder, archive!), output('items.db'), {
      requireFreshBackup: true,
    });
    await buildJellyfinCatalogIndex(output('items.db'));
    const items = await readJellyfinCatalogCandidates(output('items.db'), history.items);
    return { history: history.items, items };
  }

  it('are read by the real readers, and agree with the live server', async () => {
    const w = await start();
    w.files.makeEmby();
    w.files.makeJellyfin();
    const { history, items } = await read(w, 'bramble');
    // 140 were asked for; Emby has 5 titles fewer than that. Series are never watched as a whole.
    expect(history.filter((title) => title.UserData?.Played)).toHaveLength(
      w.emby.state.titles.length - 1,
    );
    expect(history.filter((title) => title.UserData?.IsFavorite)).toHaveLength(5);
    const plan = statePlan(
      history,
      items,
      { path_mappings: w.folder_pairs.map((pair) => ({ ...pair })) },
      'played_favorites',
    );
    expect(plan.unmatched).toHaveLength(1);
    expect(plan.ambiguous).toHaveLength(1);
    expect(plan.matches).toHaveLength(history.length - 2);
    // The live server accepts the titles of the file, folders and all.
    const jellyfin = connect(w);
    const { id } = w.jellyfin.state.get('juniper');
    const live = await jellyfin.destinationItems!(id, items);
    expect(live).toHaveLength(items.length);
    expect(w.files.changes()).toEqual([]);
    await w.close();
  });

  it('hold accounts that are off, and leave out who is left out', async () => {
    const w = await start();
    w.files.makeEmby({ leave_out: ['juniper'] });
    const target = join(w.folders.snapshots, 'history.db');
    const { identities } = await importPluginBackup(w.files.emby_folder, target, w.emby.state.id);
    expect(w.emby.state.get('marlowe').policy.IsDisabled).toBe(true);
    expect(identities).toHaveProperty(w.emby.state.get('marlowe').id);
    expect(identities).not.toHaveProperty(w.emby.state.get('juniper').id);
    await w.close();
  });

  it('can be old, missing, damaged, or from another server', async () => {
    const w = await start();
    const server = w.emby.state.id;
    const history = () =>
      importPluginBackup(w.files.emby_folder, join(w.folders.snapshots, 'history.db'), server);
    const items = () => {
      const [archive] = readdirSync(w.files.jellyfin_folder);
      return importJellyfinBackupCatalog(
        join(w.files.jellyfin_folder, archive ?? 'none.zip'),
        join(w.folders.snapshots, 'items.db'),
        { requireFreshBackup: true },
      );
    };
    const old = new Date(Date.now() - 50 * 3600_000);
    await expect(history()).rejects.toThrow();
    await expect(items()).rejects.toThrow();
    w.files.makeEmby({ at: old });
    w.files.makeJellyfin({ at: old });
    await expect(history()).rejects.toThrow();
    await expect(items()).rejects.toMatchObject({ error_code: 'backup_expired' });
    w.files.remove('jellyfin');
    w.files.makeEmby({ server_id: 'f'.repeat(32) });
    await expect(history()).rejects.toThrow();
    w.files.makeEmby();
    w.files.makeJellyfin();
    w.files.damage('emby');
    w.files.damage('jellyfin');
    await expect(history()).rejects.toThrow();
    await expect(items()).rejects.toThrow();
    w.files.makeEmby();
    await expect(history()).resolves.toMatchObject({ schema: 'emby-4.10.1.0' });
    await w.close();
  });

  it('are made by Jellyfin when it is asked, also when the answer is lost', async () => {
    const w = await start();
    const jellyfin = connect(w);
    const made = await jellyfin.createJellyfinBackup!();
    w.inject({ service: 'jellyfin', call: 'make_backup', fault: { kind: 'lost' } });
    await expect(jellyfin.createJellyfinBackup!()).rejects.toThrow();
    const listed = await jellyfin.jellyfinBackups!();
    const there = readdirSync(w.files.jellyfin_folder);
    expect(listed.map((backup) => backup.name).sort()).toEqual(there.sort());
    expect(listed).toHaveLength(2);
    expect(listed).toContainEqual(made);
    expect(w.files.changes()).toEqual([]);
    expect(w.takeWrites().map((write) => write.call)).toEqual(['make_backup', 'make_backup']);
    await w.close();
  });

  it('are watched for changes by anybody else', async () => {
    const w = await start();
    const path = w.files.makeJellyfin();
    writeFileSync(join(w.files.emby_folder, 'stray'), '');
    writeFileSync(path, 'changed');
    w.files.makeEmby(); // The server's own work does not hide them.
    expect(w.files.changes()).toEqual([
      'emby-backups/stray',
      path.slice(path.indexOf('jellyfin-backups')),
    ]);
    await w.close();
  });
});

describe('an address outside this machine', () => {
  it('is refused on every way out, and written down', async () => {
    const w = await start();
    const failed = (emitter: NodeJS.EventEmitter) =>
      new Promise((_, reject) => emitter.once('error', reject));
    const called = (ask: (done: (error: unknown) => void) => void) =>
      new Promise((_, reject) => ask(reject));
    const undici = createRequire(import.meta.url)('undici') as typeof import('undici');
    const udp = dgram.createSocket('udp4');
    const client = w.clientFactory('http://jellyfin.example.test:8096', 'key', 'jellyfin');
    clients.push(client);
    // Names and numbers that nobody has. All of them are tried, also when one gets through: then the
    // stub has it.
    const attempts: (() => unknown)[] = [
      () => fetch('http://media.example.test/'),
      () => undici.request('http://192.0.2.1/'),
      () => failed(http.get('http://192.0.2.2/')),
      () => failed(https.get('https://media.example.test/')),
      () => failed(net.connect(80, '192.0.2.3')),
      () => failed(net.connect({ host: '2001:db8::1', port: 80 })),
      () => dns.promises.lookup('media.example.test'),
      () => called((done) => dns.resolve4('media.example.test', done)),
      // Also for a module that took the function by its name before the world began.
      () => called((done) => lookUpByName('media.example.test', done)),
      () => new dns.promises.Resolver().resolve('media.example.test'),
      () => called((done) => dns.lookupService('192.0.2.5', 80, done)),
      () => dns.promises.lookupService('192.0.2.6', 80),
      // Numbers for Node, not the names of pipes.
      ...['0x50', '8e1', ' 80'].map(
        (port) => () => failed(new net.Socket().connect(port as never, '192.0.2.7')),
      ),
      () => udp.send('x', 53, '192.0.2.4'),
      () => udp.connect(53, '192.0.2.8'),
    ];
    const answers: string[] = [];
    for (const attempt of attempts)
      answers.push(
        await (async () => attempt())().then(
          () => 'It went through.',
          (error: Error) => error.message,
        ),
      );
    udp.close();
    await expect(client.createUser('nobody', 'x')).rejects.toThrow('Unable to connect');
    // Soft, so that a weakened guard shows all of it.
    expect.soft(stub.record, 'What the guard let through').toEqual([]);
    expect
      .soft(answers)
      .toEqual(attempts.map(() => 'The test world refuses every address outside this machine.'));
    expect(w.takeOutside().map(({ how, host }) => `${how} ${host}`)).toEqual([
      'fetch media.example.test',
      'fetch 192.0.2.1',
      'connection 192.0.2.2',
      'connection media.example.test',
      'connection 192.0.2.3',
      'connection 2001:db8::1',
      'name media.example.test',
      'name media.example.test',
      'name media.example.test',
      'name media.example.test',
      'name 192.0.2.5',
      'name 192.0.2.6',
      ...Array(3).fill('connection 192.0.2.7'),
      'datagram 192.0.2.4',
      'datagram 192.0.2.8',
      'fetch jellyfin.example.test',
    ]);
    expect(w.takeWrites()).toEqual([]);
    await w.close();
  });

  it('is not reached through a proxy of the person who runs the tests', async () => {
    const names = ['HTTP_PROXY', 'https_proxy', 'ALL_PROXY', 'no_proxy'];
    const old = names.map((name) => process.env[name]);
    for (const name of names) process.env[name] = 'http://127.0.0.1:9';
    try {
      const w = await start();
      expect(names.map((name) => process.env[name])).toEqual(names.map(() => undefined));
      await w.close();
      expect(names.map((name) => process.env[name])).toEqual(names.map(() => 'http://127.0.0.1:9'));
    } finally {
      names.forEach((name, index) => {
        if (old[index] === undefined) delete process.env[name];
        else process.env[name] = old[index];
      });
    }
  });

  it('refuses to start where Node itself was started to use a proxy', async () => {
    const before = network();
    const old = { ...process.env };
    const says = 'Node was started to send requests through a proxy';
    // What Node keeps from its start, whatever the variables say later. Nothing is sent.
    const real = http.globalAgent;
    http.globalAgent = new http.Agent({
      proxyEnv: { HTTP_PROXY: 'http://127.0.0.1:9' },
    } as http.AgentOptions);
    try {
      await expect(startWorld()).rejects.toThrow(says);
    } finally {
      http.globalAgent.destroy();
      http.globalAgent = real;
    }
    try {
      process.env.HTTP_PROXY = 'http://127.0.0.1:9';
      process.env.NODE_USE_ENV_PROXY = '1';
      await expect(startWorld()).rejects.toThrow(says);
      expect(process.env.HTTP_PROXY).toBe('http://127.0.0.1:9');
      delete process.env.NODE_USE_ENV_PROXY;
      process.env.NODE_OPTIONS = '--use-env-proxy';
      await expect(startWorld()).rejects.toThrow(says);
    } finally {
      for (const name of ['HTTP_PROXY', 'NODE_USE_ENV_PROXY', 'NODE_OPTIONS'])
        if (old[name] === undefined) delete process.env[name];
        else process.env[name] = old[name];
    }
    expectSame(network(), before);
    await (await start()).close();
  });

  it('fails the test, also when the caller hid the error', async () => {
    const w = await start();
    await fetch('http://media.example.test/').catch(() => {});
    expect(stub.record).toEqual([]);
    await expect(w.close()).rejects.toThrow('Refused outside this machine: fetch media.example');
  });
});

describe('stopping', () => {
  it('keeps everything while the world is down, and comes back at the same addresses', async () => {
    const w = await start();
    const jellyfin = connect(w);
    const { Id: id } = await jellyfin.createUser('pepper_moth', 'x');
    const urls = [w.emby.url, w.jellyfin.url, w.discord.url];
    await w.stop();
    for (const url of urls) expect(await portIsOpen(url)).toBe(false);
    await expect(jellyfin.users()).rejects.toThrow('Unable to connect');
    await w.start();
    expect([w.emby.url, w.jellyfin.url, w.discord.url]).toEqual(urls);
    expect(await jellyfin.user(id)).toMatchObject({ Name: 'pepper_moth' });
    expect(w.takeWrites()).toHaveLength(1);
    // One server alone.
    await w.emby.stop();
    await expect(connect(w, 'emby').users()).rejects.toThrow();
    expect(await jellyfin.user(id)).toMatchObject({ Name: 'pepper_moth' });
    await w.close();
  });

  it('does not do what was still held when a server went down', async () => {
    const w = await start();
    const held = w.inject({
      service: 'jellyfin',
      call: 'make_account',
      fault: { kind: 'hold', late: true },
    });
    const making = connect(w).createUser('pepper_moth', 'x');
    making.catch(() => {});
    await held.met;
    await w.jellyfin.stop();
    await expect(making).rejects.toThrow();
    expect(w.jellyfin.state.find('pepper_moth')).toBeUndefined();
    expect(w.takeWrites()).toMatchObject([{ applied: false, state: 'lost' }]);
    await w.close();
  });

  it('ends although a part that joined it does not', async () => {
    const w = await start({ stopMs: 50 });
    const folder = join(w.folders.data, '..');
    await w.join(() => ({ close: () => new Promise(() => {}) }));
    await expect(w.close()).rejects.toThrow('did not stop');
    expect(await portIsOpen(w.jellyfin.url)).toBe(false);
    expect(existsSync(folder)).toBe(false);
    world = undefined;
    await (await start()).close();
  });

  it('leaves nothing behind when it cannot even begin', async () => {
    const before = network();
    const { TMPDIR } = process.env;
    process.env.JELLYPORT_DATA_DIR = '/not/for/the/world';
    process.env.TMPDIR = join(tmpdir(), 'no-such-folder');
    try {
      await expect(startWorld()).rejects.toMatchObject({ code: 'ENOENT' });
      expect(process.env.JELLYPORT_DATA_DIR).toBe('/not/for/the/world');
      expectSame(network(), before);
    } finally {
      delete process.env.JELLYPORT_DATA_DIR;
      if (TMPDIR === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = TMPDIR;
    }
    await (await start()).close();
  });

  it('leaves no port, folder, module or changed function behind, also after a failure', async () => {
    const before = network();
    const { lookup } = dns;
    expect(lookUpByName).toBe(lookup);
    process.env.JELLYPORT_DATA_DIR = '/not/for/the/world';
    try {
      const w = await start();
      expect(process.env.JELLYPORT_DATA_DIR).toBeUndefined();
      expect(lookUpByName).not.toBe(lookup);
      await expect(startWorld()).rejects.toThrow('still running');
      const urls = [w.emby.url, w.jellyfin.url, w.discord.url];
      const folder = join(w.folders.data, '..');
      const closed: string[] = [];
      await w.join(() => ({ close: () => void closed.push('first') }));
      await w.join(() => ({
        close: () => {
          closed.push('second');
          throw new Error('this module cannot close');
        },
      }));
      await expect(w.close()).rejects.toThrow('this module cannot close');
      expect(closed).toEqual(['second', 'first']);
      for (const url of urls) expect(await portIsOpen(url)).toBe(false);
      expect(existsSync(folder)).toBe(false);
      expect(process.env.JELLYPORT_DATA_DIR).toBe('/not/for/the/world');
      expectSame(network(), before);
      expect(lookUpByName).toBe(lookup);
      world = undefined;
      await (await start()).close(); // And a new one can begin.
    } finally {
      delete process.env.JELLYPORT_DATA_DIR;
    }
  });
});
