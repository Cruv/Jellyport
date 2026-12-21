import { mkdtempSync, rmSync } from 'node:fs';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { DemoClient, DemoServers } from '../server/demo.js';
import { createApp, type JellyportApp } from '../server/main.js';
import { MediaClient } from '../server/media.js';
import { proposePaths } from '../server/setup-paths.js';
import { DEFAULT_SETTINGS } from '../server/types.js';

const url = '/api/setup/path-mappings';
const settings = {
  ...DEFAULT_SETTINGS,
  jellyfin_url: 'http://jellyfin.test',
  jellyfin_api_key: 'synthetic-jellyfin-key',
  emby_url: 'http://emby.test',
  emby_api_key: 'synthetic-emby-key',
};
const folder = (Name: string, ...Locations: string[]) => ({
  Name,
  Locations,
  CollectionType: 'movies',
  LibraryOptions: { secret: 'private-options' },
});
const left = folder('Movies', '/media/movies');
const right = folder('movies', '/library/movies');
const proposal = { source: '/media/movies', target: '/library/movies' };
let app: JellyportApp | undefined;
let directory: string;
afterEach(async () => {
  vi.restoreAllMocks();
  await app?.close();
  app = undefined;
  if (directory) rmSync(directory, { recursive: true, force: true });
});

it('compares names and compatible library types, matching multiple roots by unique final folders, never list position', () => {
  const source = [
    left,
    folder('Anime', 'D:\\Anime\\Dubs\\', 'D:\\Anime\\Subs'),
    folder('Common', '/same'),
    folder('Ambiguous', '/a/x', '/b/X'),
    folder('Clash', '/a/y'),
    folder('Clash', '/a/z'),
    folder('Mismatch', '/one'),
  ];
  const target = [
    folder('Clash', '/b/z'),
    folder('Anime', '/shows/subs', '/shows/dubs'),
    folder('Common', '/same'),
    folder('Ambiguous', '/shows/x'),
    { ...folder('Mismatch', '/two'), CollectionType: 'tvshows' },
    right,
  ];
  expect(proposePaths(source, target, settings)).toEqual([
    proposal,
    { source: 'D:/Anime/Dubs', target: '/shows/dubs' },
    { source: 'D:/Anime/Subs', target: '/shows/subs' },
  ]);
});
it('excludes overlapping and already mapped roots, unsafe locations, server secrets and provider metadata', () => {
  for (const path of [
    '/',
    'C:/',
    '/a/../b',
    'relative',
    'smb://user:pass@server/share',
    'https://host/key?token=private',
    '//host/share',
    '/local/user@pass',
    '/local/%40user',
    '/local/control\nvalue',
    '/local/' + settings.jellyfin_api_key,
  ]) {
    expect(proposePaths([folder('Movies', path)], [right], settings)).toEqual([]);
    expect(proposePaths([folder('Movies', path, '/media/movies')], [right], settings)).toEqual([]);
  }
  expect(proposePaths([left, folder('Other', '/media/movies/sub')], [right], settings)).toEqual([]);
  expect(
    proposePaths([left], [right], {
      ...settings,
      path_mappings: [{ source: '/media', target: '/elsewhere' }],
    }),
  ).toEqual([]);
  expect(
    proposePaths([left], [right], {
      ...settings,
      path_mappings: [{ source: '/elsewhere', target: '/library/movies' }],
    }),
  ).toEqual([]);
});
it('bounds folder, root and result counts and reserves space for settings already saved', () => {
  const many = Array.from({ length: 30 }, (_, i) => folder('Group ' + i, '/emby/' + i));
  const paired = many.map((row, i) => ({ ...row, Locations: ['/jellyfin/' + i] }));
  expect(proposePaths(many, paired, settings)).toHaveLength(20);
  expect(proposePaths(many, paired, { ...settings, path_mappings: [proposal] })).toHaveLength(19);
  for (const bad of [
    [...Array(257).fill(left)],
    [folder('group', ...Array(513).fill('/root'))],
    {},
    [null],
    [{ ...left, Locations: 'invalid' }],
  ])
    expect(() => proposePaths(bad, paired, settings)).toThrow('compare library folders');
});

it.each(['emby', 'jellyfin'] as const)(
  'reads %s virtual folders once through the authenticated client with retries off and a byte cap',
  async (kind) => {
    const transport = vi.fn(async (address: string, init: RequestInit) => {
      expect(address).toBe('http://media.test/base/Library/VirtualFolders');
      expect(init.method).toBe('GET');
      expect(init.redirect).toBe('manual');
      expect(
        new Headers(init.headers).get(kind === 'emby' ? 'X-Emby-Token' : 'Authorization'),
      ).toContain('synthetic');
      return Response.json([left]);
    });
    const client = new MediaClient('http://media.test/base', 'synthetic', kind, { transport });
    const signal = new AbortController().signal;
    try {
      expect(await client.libraryFolders(signal)).toEqual([left]);
      transport.mockResolvedValueOnce(new Response('provider data', { status: 503 }));
      await expect(client.libraryFolders(signal)).rejects.toThrow('503');
      expect(transport).toHaveBeenCalledTimes(2);
      transport.mockResolvedValueOnce(
        Response.json([left], { headers: { 'Content-Length': String(1024 * 1024 + 1) } }),
      );
      await expect(client.libraryFolders(signal)).rejects.toThrow('supported size');
    } finally {
      await client.close();
    }
  },
);

async function fixture(demo = false) {
  directory = mkdtempSync(join(tmpdir(), 'jellyport-paths-'));
  const identity = {
    serverId: 'demo-jellyfin',
    userId: 'test-admin',
    username: 'admin',
    accessToken: 'synthetic-session',
  };
  const authClient = {
    authenticate: async () => identity,
    validateSession: vi.fn(async () => identity),
    signOut: async () => {},
    validateApiKey: async () => ({ serverId: identity.serverId, apiKeyName: 'test' }),
  };
  const servers = new DemoServers();
  const site = (app = await createApp({
    demo,
    dataDir: directory,
    secureCookie: false,
    authClient,
    clientFactory: servers.factory,
  }));
  const { store, service } = site.jellyport;
  if (!demo) {
    const pending = store.ensureAuthState();
    if (pending.kind !== 'pending') throw new Error('Expected empty pairing');
    store.completeAuth(
      pending.generation,
      {
        kind: 'configured',
        serverId: identity.serverId,
        serverUrl: settings.jellyfin_url,
        apiKeyName: 'test',
      },
      () => settings,
    );
    store.saveSettings(settings, 'demo-emby');
  }
  const session = await site.inject('/api/session');
  const login = await site.inject({
    url: '/api/login',
    method: 'POST',
    headers: {
      cookie: 'jellyport_session=' + session.cookies[0]!.value,
      'x-csrf-token': session.json().csrf_token,
    },
    payload: { username: 'admin', password: demo ? 'demo-jellyport' : 'fixture' },
  });
  expect(login.statusCode, login.body).toBe(200);
  const headers = {
    cookie: 'jellyport_session=' + login.cookies[0]!.value,
    'x-csrf-token': login.json().csrf_token,
  };
  return { site, store, service, headers, authClient, read: () => site.inject({ url, headers }) };
}

it.each([true, false])(
  'requires administrator auth, reads only library metadata and rechecks exact server IDs without saving (demo %s)',
  async (demo) => {
    const { site, store, read, headers, authClient } = await fixture(demo);
    const users = vi.spyOn(DemoClient.prototype, 'users');
    const items = vi.spyOn(DemoClient.prototype, 'items');
    const folders = vi.spyOn(DemoClient.prototype, 'libraryFolders');
    const info = vi.spyOn(DemoClient.prototype, 'systemInfo');
    const before = store.settings();
    expect((await site.inject(url)).statusCode).toBe(401);
    expect(
      (await site.inject({ url, headers: { ...headers, origin: 'https://untrusted.test' } }))
        .statusCode,
    ).toBe(403);
    expect(folders).not.toHaveBeenCalled();
    const result = await read();
    expect(result.statusCode, result.body).toBe(200);
    expect(result.json()).toEqual({ proposals: [proposal] });
    expect(result.headers['cache-control']).toBe('no-store');
    expect(info).toHaveBeenCalledTimes(4);
    expect(folders).toHaveBeenCalledTimes(2);
    expect(users).not.toHaveBeenCalled();
    expect(items).not.toHaveBeenCalled();
    expect(store.settings()).toEqual(before);
    if (!demo)
      expect(authClient.validateSession).toHaveBeenLastCalledWith(
        settings.jellyfin_url,
        'synthetic-session',
        'demo-jellyfin',
        'test-admin',
        expect.any(AbortSignal),
      );
  },
);

it.each(['emby', 'jellyfin', 'settings', 'provider'])(
  'discards the entire result on %s changes or failures and keeps errors private',
  async (problem) => {
    const { store, read, service } = await fixture();
    const original = service.clientFactory;
    service.clientFactory = (...args) => {
      const client = original(...args);
      const kind = args[2];
      client.libraryFolders = async () => {
        if (kind === problem) client.systemInfo = async () => ({ Id: 'replacement' });
        if (kind === 'emby' && problem === 'settings')
          store.saveSettings({ ...store.settings(), path_mappings: [proposal] });
        if (problem === 'provider') throw new Error('private error with credentials');
        return kind === 'emby' ? [left] : [right];
      };
      return client;
    };
    const result = await read();
    expect(result.statusCode).toBe(400);
    expect(result.json()).not.toHaveProperty('proposals');
    expect(result.body).not.toMatch(/private|synthetic|movies/);
  },
);

it('cancels a stalled provider when the setup browser disconnects', async () => {
  const { site, headers, service } = await fixture();
  const address = await site.listen({ host: '127.0.0.1', port: 0 });
  const original = service.clientFactory;
  let signal: AbortSignal | undefined;
  const closed = vi.fn(async () => {});
  service.clientFactory = (...args) => {
    const client = original(...args);
    if (args[2] === 'emby') {
      client.close = closed;
      client.libraryFolders = async (controller) => {
        signal = controller;
        return new Promise(() => {});
      };
    }
    return client;
  };
  const request = get(address + url, { headers, agent: false });
  request.on('error', () => {});
  try {
    await vi.waitFor(() => expect(signal?.aborted).toBe(false));
    request.destroy();
    await vi.waitFor(() => expect(signal?.aborted).toBe(true));
    expect(closed).toHaveBeenCalledOnce();
  } finally {
    request.destroy();
  }
});
