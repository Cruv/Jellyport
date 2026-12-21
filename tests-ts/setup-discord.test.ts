import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { DemoServers } from '../server/demo.js';
import { createApp, type JellyportApp } from '../server/main.js';

const route = '/api/discord/setup';
const guild = '100000000000000001',
  application = '100000000000000002';
const token = 'synthetic.setup-token';
const prefix = 'https://discord.com/api/v10';
const first = '/applications/@me',
  list = '/users/@me/guilds?limit=200';
const roles = '/guilds/' + guild + '/roles',
  channels = '/guilds/' + guild + '/channels';
const named = (n: number, name: string) => ({ id: String(200000 + n), name });
let app: JellyportApp, dir: string;

async function fixture(demo = false) {
  const routes = new Map<string, unknown>([
    [first, { id: application, name: 'hidden application', owner: { email: 'hidden email' } }],
    [list, [{ id: guild, name: 'Test server', permissions: 'hidden' }]],
    [
      roles,
      [
        { id: guild, name: '@everyone', managed: false },
        { ...named(1, 'Same label'), managed: false, permissions: 'hidden' },
        { ...named(2, 'Same label'), managed: false },
        { ...named(3, 'Managed'), managed: true },
        { ...named(4, 'MEE6'), managed: true, tags: { bot_id: '200011' } },
        { ...named(5, 'Self'), managed: true, tags: { bot_id: application } },
      ],
    ],
    [
      channels,
      [
        { ...named(6, 'general'), guild_id: guild, type: 0, topic: 'hidden' },
        { ...named(7, 'announcements'), guild_id: guild, type: 5 },
        { ...named(8, 'voice'), guild_id: guild, type: 2 },
        { ...named(9, 'private thread'), guild_id: guild, type: 12 },
      ],
    ],
  ]);
  const transport = vi.fn(async (url: string, _options: RequestInit) => {
    const path = url.substring(prefix.length);
    if (!url.startsWith(prefix) || !routes.has(path)) throw new Error('Unexpected request');
    return Response.json(routes.get(path));
  });
  vi.stubGlobal('fetch', transport);
  dir = mkdtempSync(join(tmpdir(), 'jellyport-discord-setup-'));
  const admin = {
    serverId: 'demo-jellyfin',
    userId: 'admin-user',
    username: 'admin',
    accessToken: 'session',
  };
  app = await createApp({
    demo,
    dataDir: dir,
    secureCookie: false,
    allowedHosts: ['localhost'],
    clientFactory: new DemoServers().factory,
    authClient: {
      authenticate: async () => admin,
      validateSession: async () => admin,
      validateApiKey: async () => ({ serverId: admin.serverId, apiKeyName: 'synthetic' }),
      signOut: async () => {},
    },
  });
  const { store, bot } = app.jellyport;
  if (!demo) {
    const url = 'https://media.example.test';
    store.completeAuth(
      store.resetAuth(url).generation,
      {
        kind: 'configured',
        serverId: admin.serverId,
        serverUrl: url,
        apiKeyName: 'synthetic',
      },
      (settings) => ({ ...settings, jellyfin_url: url, jellyfin_api_key: 'synthetic' }),
    );
  }
  const session = await app.inject('/api/session');
  const login = await app.inject({
    method: 'POST',
    url: '/api/login',
    headers: {
      cookie: 'jellyport_session=' + session.cookies[0]!.value,
      'x-csrf-token': session.json().csrf_token,
    },
    payload: { username: 'admin', password: 'demo-jellyport' },
  });
  expect(login.statusCode).toBe(200);
  const headers = {
    cookie: 'jellyport_session=' + login.cookies[0]!.value,
    'x-csrf-token': login.json().csrf_token,
  };
  const post = (payload: object, opts: Record<string, string> = headers, url = route) =>
    app.inject({ method: 'POST', url, headers: opts, payload });
  return { post, headers, store, bot, transport, routes };
}
afterEach(async () => {
  vi.restoreAllMocks();
  await app?.close();
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

it('loads options with a draft token and exact guild ID, without saving or connecting the gateway', async () => {
  const { post, store, transport, bot } = await fixture();
  const before = store.settings(),
    revision = store.settingRevisions();
  const restart = vi.spyOn(bot, 'restart');
  const discovery = await post({ token });
  expect(discovery.statusCode, discovery.body).toBe(200);
  const guilds = [{ id: guild, name: 'Test server' }];
  expect(discovery.json()).toEqual({
    application_id: application,
    guilds,
    roles: [],
    channels: [],
    bots: [],
  });
  expect(discovery.headers['cache-control']).toBe('no-store');
  const options = await post({ token, guild_id: guild });
  expect(options.statusCode, options.body).toBe(200);
  expect(options.json()).toEqual({
    application_id: application,
    guilds,
    guild_id: guild,
    roles: [named(1, 'Same label'), named(2, 'Same label')],
    channels: [named(7, 'announcements'), named(6, 'general')],
    bots: [named(11, 'MEE6')],
  });
  expect(options.body).not.toContain(token);
  expect(transport.mock.calls.map(([url]) => url)).toEqual(
    [first, list, first, list, roles, channels].map((p) => prefix + p),
  );
  for (const [, init] of transport.mock.calls) {
    expect(init).toMatchObject({
      method: 'GET',
      redirect: 'error',
      credentials: 'omit',
      headers: { Authorization: 'Bot ' + token },
    });
  }
  expect(restart).not.toHaveBeenCalled();
  expect(store.settings()).toEqual(before);
  expect(store.settingRevisions()).toEqual(revision);
});

it('requires authenticated administrator, allowed host, origin and CSRF before accessing Discord', async () => {
  const { post, headers, transport } = await fixture();
  expect((await post({ token }, {})).statusCode).toBe(401);
  expect((await post({ token }, { cookie: headers.cookie })).statusCode).toBe(403);
  expect((await post({ token }, { ...headers, origin: 'https://foreign.test' })).statusCode).toBe(
    403,
  );
  expect((await post({ token }, { ...headers, host: 'foreign.test' })).statusCode).toBe(403);
  expect(transport).not.toHaveBeenCalled();
});

it('only calls fixed Discord endpoints for canonical guild IDs the bot can access', async () => {
  const { post, headers, transport } = await fixture();
  for (const payload of [
    { token, guild_id: '../guilds' },
    { token, guild_id: 600000 },
    { token, url: 'https://foreign.test' },
    { token: 'fake\r\nheaders' },
  ])
    expect((await post(payload)).statusCode).toBeGreaterThanOrEqual(400);
  expect((await post({ token }, headers, route + '?token=should-not-be-here')).statusCode).toBe(
    422,
  );
  expect(transport).not.toHaveBeenCalled();
  expect((await post({ token, guild_id: '600000' })).statusCode).toBe(400);
  expect(transport.mock.calls.map(([url]) => url)).toEqual([prefix + first, prefix + list]);
});

it('uses a saved token only when omitted, and discards stale reads after authority edits', async () => {
  const { post, store, transport } = await fixture();
  expect((await post({})).statusCode).toBe(400);
  expect(transport).not.toHaveBeenCalled();
  store.saveSettings({ ...store.settings(), discord_bot_token: 'synthetic-saved' });
  expect((await post({})).statusCode).toBe(200);
  expect(transport.mock.calls[0]![1].headers).toMatchObject({
    Authorization: 'Bot synthetic-saved',
  });
  transport.mockClear().mockImplementationOnce(async () => {
    store.saveSettings({ ...store.settings(), discord_guild_id: '600000' });
    return Response.json({ id: application });
  });
  const response = await post({ guild_id: guild });
  expect(response.statusCode).toBe(400);
  expect(response.body).not.toContain('synthetic-saved');
  expect(transport).toHaveBeenCalledOnce();
});

it('paginates the bot server list without reading the member directory', async () => {
  const { post, routes, transport } = await fixture();
  const last = routes.get(list);
  routes.set(
    list,
    Array.from({ length: 200 }, (_, i) => named(i, 'Other')),
  );
  routes.set(list + '&after=200199', last);
  const response = await post({ token, guild_id: guild });
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json().guilds).toHaveLength(201);
  expect(transport).toHaveBeenCalledTimes(5);
});

it('rejects cross-server or conflicting results and never returns raw upstream errors or tokens', async () => {
  const { post, routes, transport } = await fixture();
  transport.mockRejectedValueOnce(new Error(token));
  for (const response of [
    Response.redirect('https://foreign.test'),
    new Response(token, { status: 401 }),
    new Response(token, { status: 429 }),
    new Response(token.repeat(140000)),
    Response.json({ id: Number(application) }),
  ])
    transport.mockResolvedValueOnce(response);
  for (let i = 0; i < 6; i++) {
    const response = await post({ token });
    expect(response.statusCode).toBe(400);
    expect(response.body).not.toContain(token);
  }
  for (const data of [
    [{ ...named(1, 'wrong guild'), guild_id: '700001', type: 0 }],
    [named(2, 'duplicate'), named(2, 'other')],
    [{ ...named(3, token), guild_id: guild, type: 0 }],
  ]) {
    routes.set(channels, data);
    const result = await post({ token, guild_id: guild });
    expect(result.statusCode).toBe(400);
    expect(result.body).not.toContain(token);
  }
});

it('bounds a stalled transport even when the adapter ignores cancellation', async () => {
  const { post, transport } = await fixture();
  const stop = new AbortController();
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) =>
    ms === 15000 ? stop.signal : timeout(ms),
  );
  transport.mockImplementationOnce(async () => new Promise(() => {}));
  const waiting = Promise.resolve(post({ token }));
  await vi.waitFor(() => expect(transport).toHaveBeenCalledOnce());
  stop.abort();
  expect((await waiting).statusCode).toBe(400);
  expect(transport.mock.calls[0]![1].signal?.aborted).toBe(true);
});

it('serves synthetic picker values offline in demo mode', async () => {
  const { post, transport } = await fixture(true);
  const result = await post({});
  expect(result.statusCode, result.body).toBe(200);
  const detail = await post({ guild_id: result.json().guilds[0].id, token });
  expect(detail.json().bots[0].name).toBe('MEE6');
  expect(detail.body).not.toContain(token);
  expect(transport).not.toHaveBeenCalled();
});
