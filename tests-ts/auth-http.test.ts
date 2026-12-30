import { afterEach, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { AccountList } from '../server/contracts.js';
import type { GuardOptions } from '../server/http/guard.js';
import { MediaClient, type MediaUser } from '../server/media.js';
import {
  account,
  closeAll,
  expectRefusal,
  fixture,
  headers,
  post,
  settings,
  visit,
} from './fixtures/web-guard.js';

const servers: Server[] = [];
afterEach(async () => {
  await closeAll();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

const PASSWORD = 'fixture-administrator-password!42';

/** A Jellyfin on this machine that knows only what sign-in and setup need. */
async function jellyfin() {
  const state = {
    serverId: 'http-fixture-server',
    /** Sent instead of the public server information. */
    odd: undefined as { status: number; body?: unknown } | undefined,
  };
  const administrator: MediaUser = {
    Id: 'administrator-id',
    Name: 'Administrator',
    Policy: { IsAdministrator: true, IsDisabled: false },
  };
  const template: MediaUser = {
    Id: 'template-id',
    Name: 'Member template',
    Policy: { IsAdministrator: false, IsDisabled: false, EnableAllFolders: true },
    Configuration: {},
  };
  const sessions = new Map<string, MediaUser>();
  // Made by the owner before setup. Names need not be unique.
  const serviceKeys = new Map([
    ['service-http-1', 'My manually created key'],
    ['unrelated-service-key', 'My manually created key'],
  ]);
  const requests: Array<{ method: string; path: string; token: string; authorization: string }> =
    [];
  const problems: unknown[] = [];
  let sequence = 0;
  const server = createServer(async (request, response) => {
    const send = (status: number, body?: unknown) => {
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.end(body === undefined ? undefined : JSON.stringify(body));
    };
    try {
      const path = new URL(request.url!, 'http://127.0.0.1').pathname.replace(/^\/jellyfin/, '');
      const authorization = request.headers.authorization ?? '';
      const token = /(?:^|[,\s])Token="([a-zA-Z0-9._~+\/-]+)"/.exec(authorization)?.[1] ?? '';
      const route = `${request.method} ${path}`;
      requests.push({ method: request.method!, path: request.url!, token, authorization });
      if (route === 'GET /System/Info/Public') {
        expect(authorization).toBe('');
        if (state.odd) return send(state.odd.status, state.odd.body);
        return send(200, { Id: state.serverId, ServerName: 'Fixture', Version: '10.11.0' });
      }
      if (route === 'POST /Users/AuthenticateByName') {
        expect(authorization).toMatch(
          /^MediaBrowser Client="Jellyport", Device="Jellyport", DeviceId="jellyport-[a-f0-9-]{36}", Version="0\.3\.0"$/,
        );
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const { Username, Pw } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const User = [administrator, template].find((user) => user.Name === Username);
        if (!User || Pw !== PASSWORD) return send(401);
        const AccessToken = `interactive-http-${++sequence}`;
        sessions.set(AccessToken, User);
        return send(200, { User, ServerId: state.serverId, AccessToken });
      }
      const user = sessions.get(token);
      if (!user && !serviceKeys.has(token)) return send(401);
      if (route === 'GET /Users/Me') return user ? send(200, user) : send(400);
      if (route === 'POST /Sessions/Logout') {
        sessions.delete(token);
        return send(204);
      }
      if (route === 'GET /Users') return send(200, [administrator, template]);
      if (route === 'GET /System/Info')
        return send(200, { Id: state.serverId, ServerName: 'Fixture', Version: '10.11.0' });
      if (route === 'GET /Auth/Keys')
        return send(200, {
          Items: [...serviceKeys].map(([AccessToken, AppName]) => ({
            AccessToken,
            AppName,
            // Jellyfin 10.11 leaves this at false for keys that work.
            IsActive: false,
            DateRevoked: null,
          })),
          TotalRecordCount: serviceKeys.size,
        });
      throw new Error(`Unexpected request: ${route}`);
    } catch (error) {
      problems.push(error);
      send(500);
    }
  });
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/jellyfin`;
  return { url, state, administrator, sessions, serviceKeys, requests, problems };
}

/** Reads the accounts with the real media client, in the place of the media gate. */
const gate = {
  accountsAt: async (server: string, url: string, key: string) => {
    const client = new MediaClient(url, key);
    try {
      return {
        whole: true,
        server,
        server_id: 'http-fixture-server',
        read_at: '2026-01-02T03:04:05.000Z',
        accounts: (await client.users()).map(({ Id, Name, Policy }) =>
          account(Id, Name, Policy?.IsAdministrator === false && Policy.IsDisabled === false),
        ),
      } as unknown as AccountList<'jellyfin'>;
    } finally {
      await client.close();
    }
  },
} as GuardOptions['gate'];

/** The app with the real sign-in client. */
const realApp = () => fixture({ realClient: true, gate });
type App = Awaited<ReturnType<typeof realApp>>;
type Jellyfin = Awaited<ReturnType<typeof jellyfin>>;

async function pair(value: App, server: Jellyfin) {
  const connected = await post(value.app, '/api/setup/connect', await visit(value.app), {
    url: server.url,
    key: 'service-http-1',
  });
  expect(connected.statusCode, connected.body).toBe(200);
  const finished = await post(value.app, '/api/setup/complete', headers(connected), {
    template_id: 'template-id',
    public_url: 'https://watch.example.test',
  });
  expect(finished.statusCode, finished.body).toBe(200);
  return { connected, finished };
}
const login = async (value: App, name = 'Administrator', password = PASSWORD) =>
  post(value.app, '/api/login', await visit(value.app), { name, password });

it('runs the real clients through setup, sign-in, a new key and logout', async () => {
  const server = await jellyfin();
  const value = await realApp();
  const { connected, finished } = await pair(value, server);
  expect(connected.json().templates).toEqual([{ id: 'template-id', name: 'Member template' }]);
  expect(finished.json()).toMatchObject({ signed_in: false, setup: 'done' });
  expect(server.sessions.size).toBe(0);
  expect(value.store.setting('jellyfin')).toMatchObject({
    state: 'connected',
    url: server.url,
    key: 'service-http-1',
    server_id: 'http-fixture-server',
    key_name: 'My manually created key',
    template_id: 'template-id',
  });
  expectRefusal(await settings(value.app, headers(finished)), 401, 'signed_out');

  const first = await login(value);
  expect(first.json()).toMatchObject({ signed_in: true });
  const signedIn = headers(first);
  expect((await settings(value.app, signedIn)).statusCode).toBe(200);
  const replace = (key: string) =>
    value.app.inject({
      method: 'PUT',
      url: '/api/settings/jellyfin',
      headers: { ...signedIn },
      payload: { key },
    });
  server.serviceKeys.set('service-http-2', 'A replacement I created');
  // Not a key, and a token of a person instead of a key.
  const refused = [await replace('not-a-valid-server-key'), await replace('interactive-http-1')];
  for (const response of refused)
    expectRefusal(response, 502, 'media_refused', { server: 'jellyfin' });
  expect(value.store.setting('jellyfin').key).toBe('service-http-1');
  const replaced = await replace('service-http-2');
  expect(replaced.statusCode).toBe(200);
  expect(value.store.setting('jellyfin').key).toBe('service-http-2');

  const loggedOut = await post(value.app, '/api/logout', signedIn);
  expect(loggedOut.statusCode).toBe(200);
  expect(server.sessions.size).toBe(0);
  expect(server.serviceKeys.size).toBe(3);
  const second = await login(value);
  expect(second.json()).toMatchObject({ signed_in: true });

  const signIns = server.requests.filter(({ path }) => path.endsWith('/AuthenticateByName'));
  expect(signIns).toHaveLength(2);
  expect(signIns[0]!.authorization).not.toBe(signIns[1]!.authorization);
  const secrets = [
    'not-a-valid-server-key',
    PASSWORD,
    'interactive-http-1',
    'interactive-http-2',
    'service-http-1',
    'service-http-2',
    'unrelated-service-key',
  ];
  const answers = [connected, finished, first, ...refused, replaced, loggedOut, second];
  for (const secret of secrets) {
    for (const { path } of server.requests) expect(path).not.toContain(secret);
    for (const { body } of answers) expect(body).not.toContain(secret);
  }
  // Nothing but the sign-in and the sign-out is ever sent as a change.
  expect(
    new Set(server.requests.filter(({ method }) => method !== 'GET').map(({ path }) => path)),
  ).toEqual(new Set(['/jellyfin/Users/AuthenticateByName', '/jellyfin/Sessions/Logout']));
  expect(server.problems).toEqual([]);
});

it('lets no member in, and gives the session that Jellyfin made for one back', async () => {
  const server = await jellyfin();
  const value = await realApp();
  await pair(value, server);
  expectRefusal(await login(value, 'Administrator', 'wrong'), 401, 'wrong_login');
  expectRefusal(await login(value, 'Member template'), 403, 'not_admin');
  expect(server.sessions.size).toBe(0);
});

it.each([
  ['is no administrator any more', { IsAdministrator: false, IsDisabled: false }],
  ['was switched off', { IsAdministrator: true, IsDisabled: true }],
])('ends the session at the next request when the owner %s', async (_what, policy) => {
  const server = await jellyfin();
  const value = await realApp();
  await pair(value, server);
  const browser = headers(await login(value));
  expect((await settings(value.app, browser)).statusCode).toBe(200);
  server.administrator.Policy = policy;
  value.reached.length = 0;
  expectRefusal(await settings(value.app, browser), 403, 'not_admin');
  expectRefusal(await settings(value.app, browser), 401, 'signed_out');
  expect(value.reached).toEqual([]);
  expect(server.sessions.size).toBe(0);
});

it('tells another server from one that does not answer, and sends it no token', async () => {
  const server = await jellyfin();
  const value = await realApp();
  await pair(value, server);
  const browser = headers(await login(value));
  server.state.serverId = 'another-server';
  server.requests.length = 0;
  const other = { server: 'jellyfin' };
  expectRefusal(await settings(value.app, browser), 409, 'wrong_server', other);
  expectRefusal(await login(value), 409, 'wrong_server', other);
  expect(server.requests.every(({ path }) => path === '/jellyfin/System/Info/Public')).toBe(true);
  const [listening] = servers.splice(0);
  listening!.closeAllConnections();
  await new Promise((resolve) => listening!.close(resolve));
  const away = await settings(value.app, browser);
  expectRefusal(away, 502, 'media_offline', other);
  expect(away.body).not.toContain('127.0.0.1');
});

it.each([
  ['nothing', 204, undefined],
  ['an empty object', 200, {}],
  ['a list', 200, []],
  ['null', 200, null],
  ['an error as an object', 200, { error: 'Starting' }],
  ['an ID that is none', 200, { Id: '' }],
  ['an error status', 503, { error: 'Starting' }],
])('takes an answer without a server ID for an outage: %s', async (_what, status, body) => {
  const server = await jellyfin();
  const value = await realApp();
  await pair(value, server);
  const browser = headers(await login(value));
  server.requests.length = 0;
  server.state.odd = { status, body };
  const offline = { server: 'jellyfin' };
  expectRefusal(await settings(value.app, browser), 502, 'media_offline', offline);
  expect(server.requests.map(({ path, token }) => [path, token])).toEqual([
    ['/jellyfin/System/Info/Public', ''],
  ]);
  server.state.odd = undefined;
  expect((await settings(value.app, browser)).statusCode).toBe(200);
  expect(server.problems).toEqual([]);
});
