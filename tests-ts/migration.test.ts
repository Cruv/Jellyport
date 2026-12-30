import { describe, expect, it, vi } from 'vitest';
import type { MediaItem, MediaUserDataPatch } from '../server/media.js';
import { createMatcher } from '../server/matching.js';
import {
  hasPersonalState,
  mergeUserData,
  migrateItemState,
  migrationDetails,
  migrationWarning,
  playedDate,
  prepareMigrationCapabilities,
  statePlan,
} from '../server/migration.js';

const oldDate = '2025-01-01T00:00:00.000Z';
const newDate = '2026-01-01T00:00:00.000Z';
const settings = { path_mappings: [] };
const media = (Id: string, UserData: MediaUserDataPatch = {}, Type = 'Movie'): MediaItem => ({
  Id,
  Type,
  Path: `/library/${Id}`,
  UserData,
});

describe('conservative migration merge policy', () => {
  it('matches played media and favorites including unwatched containers without importing other state', () => {
    const source = [
      media('watched-movie', { Played: true }),
      media('favorite-movie', { Played: false, IsFavorite: true }),
      media('favorite-show', { Played: true, IsFavorite: true }, 'Series'),
      media('favorite-album', { IsFavorite: true }, 'MusicAlbum'),
      media('resume-only', { PlaybackPositionTicks: 20 }),
      media('container-only', { Played: true }, 'Season'),
      media('playlist', { IsFavorite: true }, 'Playlist'),
      media('unsupported', { IsFavorite: true }, 'Unknown'),
    ];
    const target = source.map((item) => ({ ...item, Id: `target-${item.Id}`, UserData: {} }));
    expect(
      statePlan(source, target, settings, 'played_favorites').matches.map(
        (match) => match.source.Id,
      ),
    ).toEqual(['watched-movie', 'favorite-movie', 'favorite-show', 'favorite-album']);
  });

  it('merges only positive played and favorite flags in the new scope', () => {
    const source = media('source', {
      Played: true,
      IsFavorite: true,
      PlaybackPositionTicks: 20,
      PlayCount: 99,
      LastPlayedDate: newDate,
      Likes: true,
      Rating: 8,
    });
    const target = media('target', {
      Played: false,
      IsFavorite: false,
      PlaybackPositionTicks: 50,
      PlayCount: 2,
      LastPlayedDate: oldDate,
    });
    expect(mergeUserData(source, target, 'played_favorites')).toEqual({
      Played: true,
      IsFavorite: true,
    });
    expect(
      mergeUserData(
        source,
        { ...target, UserData: { Played: true, IsFavorite: true } },
        'played_favorites',
      ),
    ).toEqual({});
    expect(
      mergeUserData(
        { ...source, UserData: { Played: false, IsFavorite: false } },
        target,
        'played_favorites',
      ),
    ).toEqual({});
    expect(mergeUserData({ ...source, Type: 'Series' }, target, 'played_favorites')).toEqual({
      IsFavorite: true,
    });
    expect(mergeUserData({ ...source, Type: 'Playlist' }, target, 'played_favorites')).toEqual({});
  });

  it('limits watched-only matching to played playable items without changing complete mode', () => {
    const source = [
      media('watched-movie', { Played: true }),
      media('watched-episode', { Played: true }, 'Episode'),
      media('watched-audio', { Played: true }, 'Audio'),
      media('favorite', { IsFavorite: true }),
      media('resume', { PlaybackPositionTicks: 20 }),
      media('container', { Played: true, IsFavorite: true }, 'Series'),
      media('playlist', { Played: true, IsFavorite: true }, 'Playlist'),
    ];
    const target = source.map((item) => ({ ...item, Id: `target-${item.Id}`, UserData: {} }));
    expect(
      statePlan(source, target, settings, 'watched_only').matches.map((match) => match.source.Id),
    ).toEqual(['watched-movie', 'watched-episode', 'watched-audio']);
    expect(statePlan(source, target, settings).matches.map((match) => match.source.Id)).toEqual([
      'watched-movie',
      'watched-episode',
      'watched-audio',
      'favorite',
      'resume',
      'container',
    ]);
  });

  it('merges only newly watched flags without importing dates in watched-only mode', () => {
    const source = media('source', {
      Played: true,
      IsFavorite: true,
      Likes: true,
      Rating: 8,
      PlayCount: 7,
      PlaybackPositionTicks: 20,
      LastPlayedDate: newDate,
    });
    const target = media('target', {
      Played: false,
      IsFavorite: false,
      Likes: false,
      Rating: 4,
      PlayCount: 2,
      PlaybackPositionTicks: 50,
      LastPlayedDate: oldDate,
    });
    expect(mergeUserData(source, target, 'watched_only')).toEqual({ Played: true });
    expect(
      mergeUserData(
        source,
        { ...target, UserData: { LastPlayedDate: '2027-01-01T00:00:00.000Z' } },
        'watched_only',
      ),
    ).toEqual({ Played: true });
    expect(
      mergeUserData(
        source,
        { ...target, UserData: { Played: true, LastPlayedDate: oldDate } },
        'watched_only',
      ),
    ).toEqual({});
    expect(
      mergeUserData(
        { ...source, UserData: { ...source.UserData, Played: false } },
        target,
        'watched_only',
      ),
    ).toEqual({});
    expect(mergeUserData({ ...source, Type: 'Series' }, target, 'watched_only')).toEqual({});
  });

  it('never plans playlist personal state in complete mode', () => {
    const playlist: MediaItem = {
      Id: 'source-list',
      Name: 'My private mix',
      Type: 'Playlist',
      MediaType: 'Audio',
      UserData: { IsFavorite: true, Likes: true, Rating: 8 },
    };
    expect(statePlan([playlist], [media('target-0', {}, 'Audio')], settings)).toEqual({
      matches: [],
      unmatched: [],
      ambiguous: [],
    });
  });
  it('unions watched and favorite flags without undoing Jellyfin state', () => {
    expect(
      mergeUserData(
        media('a', { Played: false, IsFavorite: false }),
        media('b', { Played: true, IsFavorite: true }),
      ),
    ).toEqual({});
    expect(mergeUserData(media('a', { Played: true, IsFavorite: true }), media('b'))).toEqual({
      Played: true,
      IsFavorite: true,
    });
  });

  it('uses maximum play count instead of adding histories and retains existing ratings', () => {
    expect(
      mergeUserData(
        media('a', { PlayCount: 5, Likes: true, Rating: 9 }),
        media('b', { PlayCount: 8, Likes: false, Rating: 0 }),
      ),
    ).toEqual({});
    expect(
      mergeUserData(
        media('a', { PlayCount: 12, Likes: false, Rating: 7.5 }),
        media('b', { PlayCount: 8 }),
      ),
    ).toEqual({ PlayCount: 12, Likes: false, Rating: 7.5 });
  });

  it('replaces resume progress only when both dates prove Emby is newer', () => {
    const from = media('a', { PlaybackPositionTicks: 20, LastPlayedDate: newDate });
    const to = {
      ...media('b', { PlaybackPositionTicks: 40, LastPlayedDate: oldDate }),
      RunTimeTicks: 100,
    };
    expect(mergeUserData(from, to)).toEqual({ PlaybackPositionTicks: 20, LastPlayedDate: newDate });
    expect(
      mergeUserData(
        media('a', { PlaybackPositionTicks: 0, Played: true, LastPlayedDate: newDate }),
        to,
      ),
    ).toEqual({ PlaybackPositionTicks: 0, Played: true, LastPlayedDate: newDate });
  });

  it.each([
    [newDate, newDate],
    [oldDate, newDate],
    [undefined, newDate],
    [undefined, undefined],
    [newDate, undefined],
  ])(
    'preserves existing Jellyfin resume when date ordering is uncertain or older (%s / %s)',
    (sourceDate, targetDate) => {
      const patch = mergeUserData(
        media('a', {
          PlaybackPositionTicks: 20,
          ...(sourceDate ? { LastPlayedDate: sourceDate } : {}),
        }),
        media('b', {
          PlaybackPositionTicks: 40,
          ...(targetDate ? { LastPlayedDate: targetDate } : {}),
        }),
      );
      expect(patch).not.toHaveProperty('PlaybackPositionTicks');
    },
  );

  it('fills a missing Jellyfin resume but respects dated or already played Jellyfin state', () => {
    expect(mergeUserData(media('a', { PlaybackPositionTicks: 20 }), media('b'))).toEqual({
      PlaybackPositionTicks: 20,
    });
    expect(
      mergeUserData(media('a', { PlaybackPositionTicks: 20, LastPlayedDate: newDate }), media('b')),
    ).toEqual({ PlaybackPositionTicks: 20, LastPlayedDate: newDate });
    expect(
      mergeUserData(media('a', { PlaybackPositionTicks: 20 }), media('b', { Played: true })),
    ).toEqual({});
    expect(
      mergeUserData(
        media('a', { PlaybackPositionTicks: 20 }),
        media('b', { LastPlayedDate: newDate }),
      ),
    ).toEqual({});
  });

  it('rejects malformed counts, ratings and positions and does not resume beyond a target runtime', () => {
    expect(
      mergeUserData(
        media('a', {
          PlaybackPositionTicks: Number.MAX_SAFE_INTEGER + 1,
          PlayCount: -2,
          Rating: 99,
        }),
        media('b'),
      ),
    ).toEqual({});
    expect(
      mergeUserData(media('a', { PlaybackPositionTicks: 100, LastPlayedDate: newDate }), {
        ...media('b', { LastPlayedDate: oldDate }),
        RunTimeTicks: 100,
      }),
    ).toEqual({ LastPlayedDate: newDate });
    expect(
      mergeUserData(
        media('a', { PlaybackPositionTicks: 1.5, PlayCount: 2_147_483_648 }),
        media('b'),
      ),
    ).toEqual({});
  });

  it.each(['Series', 'Season', 'MusicAlbum', 'MusicArtist', 'BoxSet', 'Photo'])(
    'copies only explicit favorites and ratings for %s containers',
    (type) => {
      const from = media(
        'a',
        {
          Played: true,
          PlayCount: 9,
          LastPlayedDate: newDate,
          PlaybackPositionTicks: 60,
          IsFavorite: true,
          Likes: true,
          Rating: 8,
        },
        type,
      );
      expect(mergeUserData(from, media('b', {}, type))).toEqual({
        IsFavorite: true,
        Likes: true,
        Rating: 8,
      });
      expect(
        hasPersonalState(
          media(
            'a',
            { Played: true, PlayCount: 9, LastPlayedDate: newDate, PlaybackPositionTicks: 60 },
            type,
          ),
        ),
      ).toBe(false);
    },
  );

  it('plans favorites and partial progress even when they have never been played', () => {
    const source = [
      media('favorite', { IsFavorite: true }),
      media('resume', { PlaybackPositionTicks: 30 }),
      media('untouched'),
      media('watched', { Played: true }),
    ];
    const target = source.map((item) => ({ ...item, Id: `target-${item.Id}`, UserData: {} }));
    expect(statePlan(source, target, settings).matches.map((match) => match.source.Id)).toEqual([
      'favorite',
      'resume',
      'watched',
    ]);
    expect(hasPersonalState(media('a', { Played: false, IsFavorite: false, PlayCount: 0 }))).toBe(
      false,
    );
  });

  it('does not guess identity from titles for user-state writes', () => {
    const source = {
      Id: 'source',
      Name: 'Same title',
      Type: 'Movie',
      UserData: { IsFavorite: true },
    };
    const target = { Id: 'target', Name: 'Same title', Type: 'Movie' };
    expect(statePlan([source], [target], settings)).toMatchObject({
      matches: [],
      unmatched: [source],
    });
  });

  it('normalizes valid dates and ignores invalid source values', () => {
    expect(playedDate('2026-01-01T01:00:00+01:00')).toBe(newDate);
    for (const value of [undefined, null, 7, 'yesterday', '2026-01-01', '2026-99-99T00:00:00Z'])
      expect(playedDate(value)).toBeUndefined();
  });

  it('uses a prepared destination matcher in place of building one', () => {
    const source = [0, 1].map((index) =>
      media(`source-${index}`, { Played: true, IsFavorite: true }, 'Audio'),
    );
    const target = source.map((item, index) => ({ ...item, Id: `target-${index}`, UserData: {} }));
    const prepared = vi.fn(createMatcher(target, settings.path_mappings));
    expect(statePlan(source, target, settings, 'complete', prepared)).toEqual(
      statePlan(source, target, settings),
    );
    expect(prepared).toHaveBeenCalledOnce();
  });

  it('reads capabilities from a client that offers nothing else', async () => {
    const supported = { userData: true, privatePlaylists: false, playlistDuplicates: false };
    expect(
      await prepareMigrationCapabilities({ migrationCapabilities: async () => supported }),
    ).toEqual(supported);
  });

  const unwatched = () => ({
    matches: [
      {
        source: media('source', { Played: true }),
        target: media('target', { Played: false }),
        method: 'provider',
      },
    ],
    unmatched: [],
    ambiguous: [],
  });
  const ignore = () => {};

  it('writes marks through a client that offers only marks and capabilities', async () => {
    const updateUserData = vi.fn(async () => {});
    const narrow = {
      updateUserData,
      migrationCapabilities: async () => ({ userData: true, privatePlaylists: false }),
    };
    const details = migrationDetails();
    expect(await migrateItemState(narrow, 'user', unwatched(), details, ignore, ignore)).toBe(1);
    expect(updateUserData).toHaveBeenCalledExactlyOnceWith('user', 'target', { Played: true });
  });

  it('writes nothing when no capabilities are passed and the client reports none', async () => {
    const updateUserData = vi.fn(async () => {});
    for (const narrow of [
      { updateUserData },
      {
        updateUserData,
        migrationCapabilities: async () => ({ userData: false, privatePlaylists: false }),
      },
    ]) {
      const details = migrationDetails();
      expect(await migrateItemState(narrow, 'user', unwatched(), details, ignore, ignore)).toBe(0);
      expect(details.items_updated).toBe(0);
    }
    expect(updateUserData).not.toHaveBeenCalled();
  });

  it('bounds warning storage', () => {
    const details = migrationDetails();
    migrationWarning(details, 'same');
    migrationWarning(details, 'same');
    expect(details.warnings).toEqual(['same']);
    for (let index = 0; index < 100; index++) migrationWarning(details, `warning-${index}`);
    expect(details.warnings).toHaveLength(50);
    expect(migrationDetails().warnings).toEqual([]);
  });
});

// Public flags-only writes, concurrency, cancellation and readback are covered in watched-flags.test.ts.
