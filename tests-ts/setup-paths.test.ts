import { expect, it, vi } from 'vitest';
import { MediaClient } from '../server/media.js';
import { proposePaths } from '../server/setup-paths.js';

const SECRETS = ['synthetic-emby-key', 'synthetic-jellyfin-key'];
const folder = (Name: string, ...Locations: string[]) => ({
  Name,
  Locations,
  CollectionType: 'movies',
  LibraryOptions: { secret: 'private-options' },
});
const left = folder('Movies', '/media/movies');
const right = folder('movies', '/library/movies');
const proposal = { source: '/media/movies', target: '/library/movies' };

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
  expect(proposePaths(source, target, SECRETS, [])).toEqual([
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
    '/local/' + SECRETS[1],
  ]) {
    expect(proposePaths([folder('Movies', path)], [right], SECRETS, [])).toEqual([]);
    expect(proposePaths([folder('Movies', path, '/media/movies')], [right], SECRETS, [])).toEqual(
      [],
    );
  }
  expect(proposePaths([left, folder('Other', '/media/movies/sub')], [right], SECRETS, [])).toEqual(
    [],
  );
  expect(
    proposePaths([left], [right], SECRETS, [{ source: '/media', target: '/elsewhere' }]),
  ).toEqual([]);
  expect(
    proposePaths([left], [right], SECRETS, [{ source: '/elsewhere', target: '/library/movies' }]),
  ).toEqual([]);
});
it('bounds folder, root and result counts and reserves space for settings already saved', () => {
  const many = Array.from({ length: 30 }, (_, i) => folder('Group ' + i, '/emby/' + i));
  const paired = many.map((row, i) => ({ ...row, Locations: ['/jellyfin/' + i] }));
  expect(proposePaths(many, paired, SECRETS, [])).toHaveLength(20);
  expect(proposePaths(many, paired, SECRETS, [proposal])).toHaveLength(19);
  for (const bad of [
    [...Array(257).fill(left)],
    [folder('group', ...Array(513).fill('/root'))],
    {},
    [null],
    [{ ...left, Locations: 'invalid' }],
  ])
    expect(() => proposePaths(bad, paired, SECRETS, [])).toThrow('compare library folders');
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
