import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  EmbyHistory,
  GateRefused,
  JellyfinItems,
  Result,
  StepRef,
  StepTargets,
  TransferClient,
  TransferRequest,
} from '../server/contracts.js';
import type { ServerAccountId, ServerId } from '../server/http/answers.js';
import type { WorkCode } from '../server/http/codes.js';
import { MediaError } from '../server/errors.js';
import {
  CatalogChangedError,
  MediaClient,
  type MediaItem,
  type MediaUserDataPatch,
  type MigrationCapabilities,
} from '../server/media.js';
import { jellyfinLibraryConfigHash } from '../server/jellyfin-library-membership.js';
import { refuse } from '../server/refuse.js';
import { transfer } from '../server/transfer.js';

const serverId = <S extends 'emby' | 'jellyfin'>(value: string) => value as unknown as ServerId<S>;
const accountId = <S extends 'emby' | 'jellyfin'>(value: string) =>
  value as unknown as ServerAccountId<S>;

const target: StepTargets['copy'] = {
  from: {
    server: 'emby',
    server_id: serverId<'emby'>('emby-one'),
    account_id: accountId<'emby'>('emby-river'),
    name: 'river',
  },
  to: {
    server: 'jellyfin',
    server_id: serverId<'jellyfin'>('jellyfin-one'),
    account_id: accountId<'jellyfin'>('jellyfin-river'),
    name: 'river',
  },
};

/** The one place in this file that forges the proof of a committed step. */
const forgeStep = (to: StepTargets['copy'] = target) =>
  ({ work_id: 1, n: 1, attempt: 1, action: 'copy', target: to }) as unknown as StepRef<'copy'>;

const movie = (n: number | string, UserData?: MediaUserDataPatch): MediaItem => ({
  Id: `emby-${n}`,
  Name: `Invented title ${n}`,
  Type: 'Movie',
  ProviderIds: { Tmdb: `10${n}` },
  Path: `/emby/${n}.mkv`,
  ...(UserData ? { UserData } : {}),
});
const watched = (n: number | string) => movie(n, { Played: true });
/** The same title as `movie(n)` on Jellyfin. */
const title = (n: number | string): MediaItem => ({
  Id: `jf-${n}`,
  Name: `Invented title ${n}`,
  Type: 'Movie',
  ProviderIds: { Tmdb: `10${n}` },
  Path: `/jellyfin/${n}.mkv`,
});
const numbers = (length: number) => Array.from({ length }, (_, index) => index);

const history = (entries: MediaItem[]): EmbyHistory => ({
  file: 'history-file' as unknown as EmbyHistory['file'],
  made_at: '2026-01-02T03:04:05.000Z',
  from: { server_id: target.from.server_id, account_id: target.from.account_id },
  entries,
});
const jellyfinItems = (items: MediaItem[]): JellyfinItems => ({
  file: 'items-file' as unknown as JellyfinItems['file'],
  made_at: '2026-01-02T03:04:05.000Z',
  server_id: target.to.server_id,
  items,
});

const identity = (item: MediaItem) =>
  JSON.stringify([item.Type, item.Path, item.ProviderIds, item.SeriesId, item.IndexNumber]);

/** Stands in for the gate's narrow client and the Jellyfin account behind it. */
class Jellyfin {
  readonly target = target.to;
  readonly titles: Map<string, MediaItem>;
  readonly marks = new Map<string, MediaUserDataPatch>();
  readonly hidden = new Set<string>();
  /** Every write that reached the account, in order. */
  readonly writes: { userId: string; itemId: string; marks: MediaUserDataPatch }[] = [];
  readonly asked: { userId: string; ids: string[] }[] = [];
  rechecks = 0;
  capable: () => Promise<MigrationCapabilities> = async () => ({
    userData: true,
    privatePlaylists: false,
  });
  beforeRead: (read: number) => void | Promise<void> = () => {};
  /** Replaces the saving of a write. */
  save: (itemId: string, marks: MediaUserDataPatch) => void | Promise<void> = (id, marks) =>
    this.apply(id, marks);
  onRecheck: (check: number) => Result<void, WorkCode> = () => ({ ok: true, value: undefined });

  /** Like the carried client, it refuses the whole read if one title is not as in the file. */
  read = async (_userId: string, candidates: MediaItem[]): Promise<MediaItem[]> =>
    candidates.flatMap((candidate) => {
      const now = this.now(candidate.Id);
      if (!now) return [];
      if (identity(now) !== identity(candidate)) throw new CatalogChangedError('synthetic change');
      return candidate.SeriesProviderIds
        ? [{ ...now, SeriesProviderIds: candidate.SeriesProviderIds }]
        : [now];
    });

  constructor(titles: MediaItem[]) {
    this.titles = new Map(titles.map((item) => [item.Id, item]));
  }
  now(id: string): MediaItem | undefined {
    const title = this.titles.get(id);
    return title && !this.hidden.has(id)
      ? { ...title, UserData: { Played: false, IsFavorite: false, ...this.marks.get(id) } }
      : undefined;
  }
  apply(id: string, marks: MediaUserDataPatch) {
    this.marks.set(id, { Played: false, IsFavorite: false, ...this.marks.get(id), ...marks });
  }
  readonly client: TransferClient = {
    target: this.target,
    destinationItems: async (userId, candidates) => {
      this.asked.push({ userId, ids: candidates.map((item) => item.Id) });
      await this.beforeRead(this.asked.length);
      return this.read(userId, candidates);
    },
    migrationCapabilities: () => this.capable(),
    updateUserData: async (userId, itemId, marks) => {
      this.writes.push({ userId, itemId, marks });
      await this.save(itemId, marks);
    },
    recheck: async () => this.onRecheck(++this.rechecks),
  };
}

const library = { id: 'a'.repeat(32), locations: ['/jellyfin'] };
/** Puts a title into the library, as the nightly file does. */
const inLibrary = (item: MediaItem): MediaItem => ({
  ...item,
  JellyportLibraryIds: [library.id],
  JellyportLibraryConfigHash: jellyfinLibraryConfigHash([library]),
});
const opened: MediaClient[] = [];
/** The same account, read by the carried client. Nothing leaves this process. */
function carried(titles: MediaItem[]) {
  const jellyfin = new Jellyfin(titles.map(inLibrary));
  const folders = [{ ItemId: library.id, Locations: [...library.locations] }];
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
  const client = new MediaClient('http://jellyfin.test', 'synthetic', 'jellyfin', {
    transport: async (address) => {
      const url = new URL(address);
      const user = `/Users/${jellyfin.target.account_id}`;
      if (url.pathname === user)
        return json({
          Id: jellyfin.target.account_id,
          Name: jellyfin.target.name,
          Policy: { EnableAllFolders: true },
        });
      if (url.pathname === '/Library/VirtualFolders') return json(folders);
      if (url.pathname === `${user}/Items`)
        return json({
          Items: url.searchParams
            .get('Ids')!
            .split(',')
            .flatMap((id) => jellyfin.now(id) ?? []),
        });
      const access = /^\/UserItems\/([^/]+)\/UserData$/.exec(url.pathname);
      const item = access && jellyfin.now(access[1]!);
      return item ? json({ ...item.UserData, ItemId: item.Id }) : json({}, 404);
    },
  });
  opened.push(client);
  jellyfin.read = (userId, candidates) => client.destinationItems(userId, candidates);
  return { jellyfin, folders };
}

/** What the gate's client throws when its own check before a write refuses. */
class Refused extends Error implements GateRefused {
  constructor(readonly refusal: GateRefused['refusal']) {
    super('synthetic refusal');
  }
}

const request = (
  jellyfin: Jellyfin,
  entries: MediaItem[],
  change: Partial<TransferRequest> = {},
): TransferRequest => ({
  step: forgeStep(),
  client: jellyfin.client,
  history: history(entries),
  items: jellyfinItems([...jellyfin.titles.values()]),
  folders: [{ source: '/emby', target: '/jellyfin' }],
  still_linked: () => ({ ok: true, value: undefined }),
  stop: new AbortController().signal,
  ...change,
});
const copy = (...args: Parameters<typeof request>) => transfer.copy(request(...args));
const settle = (
  jellyfin: Jellyfin,
  entries: MediaItem[],
  change: Partial<Parameters<typeof transfer.settle>[0]> = {},
) => {
  const { history, items, folders, stop } = request(jellyfin, entries);
  const { target: account, destinationItems } = jellyfin.client;
  return transfer.settle({
    target,
    client: { target: account, destinationItems },
    history,
    items,
    folders,
    stop,
    ...change,
  });
};
const counts = (change: object = {}) => ({
  copied: 0,
  already_there: 0,
  unclear: 0,
  not_found: 0,
  not_written: 0,
  ...change,
});
const back = (there: number, missing = 0, different = 0) => ({
  at: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/),
  there,
  missing,
  different,
});
const linkGone = () => ({
  ok: false as const,
  refusal: refuse('changed', { seen: null, account: null, is_on: null }),
});
const changed = { code: 'changed', facts: { seen: null, account: null, is_on: null } };

afterEach(async () => {
  vi.restoreAllMocks();
  for (const client of opened.splice(0)) await client.close();
});

describe('what a copy writes', () => {
  it('adds watched and favorite marks to this account and nothing else', async () => {
    const jellyfin = new Jellyfin([title(1), title(2), title(3)]);
    const result = await copy(jellyfin, [
      movie(1, {
        Played: true,
        PlayCount: 7,
        PlaybackPositionTicks: 90,
        LastPlayedDate: '2026-01-01T00:00:00Z',
        Rating: 8,
        Likes: true,
      }),
      movie(2, { Played: true, IsFavorite: true }),
      movie(3, { PlaybackPositionTicks: 90, PlayCount: 1 }),
    ]);
    expect(jellyfin.writes).toEqual([
      { userId: 'jellyfin-river', itemId: 'jf-1', marks: { Played: true } },
      { userId: 'jellyfin-river', itemId: 'jf-2', marks: { Played: true, IsFavorite: true } },
    ]);
    expect(result).toEqual({
      state: 'ended',
      end: 'clean',
      counts: counts({ copied: 2 }),
      history_entries: 2,
      read_back: back(2),
    });
  });

  it('leaves newer activity, marks only on Jellyfin and titles not in the history as they were', async () => {
    const jellyfin = new Jellyfin([title(1), title(2), title(3)]);
    const newer = {
      Played: true,
      IsFavorite: true,
      PlayCount: 9,
      PlaybackPositionTicks: 70,
      LastPlayedDate: '2026-09-09T00:00:00Z',
    };
    jellyfin.marks.set('jf-1', { ...newer });
    jellyfin.marks.set('jf-2', { Played: false, IsFavorite: true, PlayCount: 3 });
    jellyfin.marks.set('jf-3', { ...newer });
    const result = await copy(jellyfin, [
      movie(1, { Played: true, IsFavorite: false, LastPlayedDate: '2020-01-01T00:00:00Z' }),
      watched(2),
    ]);
    expect(jellyfin.writes.map(({ itemId, marks }) => [itemId, marks])).toEqual([
      ['jf-2', { Played: true }],
    ]);
    expect(jellyfin.marks.get('jf-1')).toEqual(newer);
    expect(jellyfin.marks.get('jf-2')).toEqual({ Played: true, IsFavorite: true, PlayCount: 3 });
    expect(jellyfin.marks.get('jf-3')).toEqual(newer);
    expect(result).toMatchObject({ end: 'clean', counts: counts({ copied: 1, already_there: 1 }) });
  });

  it('only sets marks when its first read is out of date by the time it writes', async () => {
    const jellyfin = new Jellyfin([title(1)]);
    jellyfin.onRecheck = () => {
      jellyfin.marks.set('jf-1', { Played: true, IsFavorite: true, PlayCount: 4 });
      return { ok: true, value: undefined };
    };
    expect(await copy(jellyfin, [watched(1)])).toMatchObject({ end: 'clean' });
    expect(jellyfin.marks.get('jf-1')).toEqual({ Played: true, IsFavorite: true, PlayCount: 4 });
  });

  it('does not mark a favorite movie or show as watched', async () => {
    const show = { Type: 'Series', ProviderIds: { Tvdb: '77' } };
    const jellyfin = new Jellyfin([title(1), { Id: 'jf-show', ...show }]);
    const result = await copy(jellyfin, [
      movie(1, { Played: false, IsFavorite: true }),
      { Id: 'emby-show', ...show, UserData: { Played: true, IsFavorite: true } },
    ]);
    expect(jellyfin.writes.map(({ marks }) => marks)).toEqual([
      { IsFavorite: true },
      { IsFavorite: true },
    ]);
    expect(result).toMatchObject({ end: 'clean', counts: counts({ copied: 2 }) });
  });

  it('writes nothing in a second run and still reads back', async () => {
    const jellyfin = new Jellyfin([title(1), title(2)]);
    const entries = [watched(1), movie(2, { IsFavorite: true })];
    await copy(jellyfin, entries);
    const writes = jellyfin.writes.length;
    const reads = jellyfin.asked.length;
    const checks = jellyfin.rechecks;
    expect(await copy(jellyfin, entries)).toEqual({
      state: 'ended',
      end: 'clean',
      counts: counts({ already_there: 2 }),
      history_entries: 2,
      read_back: back(2),
    });
    expect(jellyfin.writes).toHaveLength(writes);
    expect(jellyfin.asked).toHaveLength(reads + 2);
    expect(jellyfin.rechecks).toBe(checks);
  });

  it('writes once and counts once for two Emby versions of one title', async () => {
    const jellyfin = new Jellyfin([title(1)]);
    const result = await copy(jellyfin, [
      watched(1),
      { ...movie(1, { IsFavorite: true }), Id: 'emby-1-other', Path: '/emby/other.mkv' },
    ]);
    expect(jellyfin.writes.map(({ marks }) => marks)).toEqual([{ Played: true, IsFavorite: true }]);
    expect(result).toMatchObject({
      end: 'clean',
      counts: counts({ copied: 1 }),
      history_entries: 2,
      read_back: back(1),
    });
  });

  it('expects the marks of both versions, and is not clean when only one was saved', async () => {
    const jellyfin = new Jellyfin([title(1)]);
    jellyfin.save = (id) => jellyfin.apply(id, { IsFavorite: true });
    expect(
      await copy(jellyfin, [
        watched(1),
        { ...movie(1, { IsFavorite: true }), Id: 'emby-1-other', Path: '/emby/other.mkv' },
      ]),
    ).toMatchObject({
      end: 'copy_incomplete',
      counts: counts({ not_written: 1 }),
      read_back: back(0, 1),
    });
  });

  it('asks only about titles that may match, for this account', async () => {
    const jellyfin = new Jellyfin(numbers(50).map(title));
    await copy(jellyfin, [watched(3), watched(4), movie(5, { PlayCount: 2 })]);
    expect(jellyfin.asked).toEqual([
      { userId: 'jellyfin-river', ids: ['jf-3', 'jf-4'] },
      { userId: 'jellyfin-river', ids: ['jf-3', 'jf-4'] },
    ]);
  });
});

describe('titles that are not written', () => {
  it('skips and counts an unclear title, also when its file path is equal', async () => {
    const jellyfin = new Jellyfin([
      title(1),
      { ...title(2), ProviderIds: { Tmdb: '102', Imdb: 'tt-other' } },
      title(3),
      { ...title(3), Id: 'jf-3-twin', Path: '/jellyfin/3-twin.mkv' },
    ]);
    const result = await copy(jellyfin, [
      watched(1),
      { ...watched(2), ProviderIds: { Tmdb: '102', Imdb: 'tt-one' } },
      { ...watched(3), Path: '/emby/elsewhere.mkv' },
    ]);
    expect(jellyfin.writes.map(({ itemId }) => itemId)).toEqual(['jf-1']);
    expect(result).toMatchObject({
      end: 'clean',
      counts: counts({ copied: 1, unclear: 2 }),
      history_entries: 3,
      read_back: back(1),
    });
  });

  it('counts a title that is absent, or that this member cannot open, as not found', async () => {
    const jellyfin = new Jellyfin([title(1), title(2)]);
    jellyfin.hidden.add('jf-2');
    const result = await copy(jellyfin, [watched(1), watched(2), watched(3)]);
    expect(jellyfin.writes.map(({ itemId }) => itemId)).toEqual(['jf-1']);
    expect(result).toMatchObject({ end: 'clean', counts: counts({ copied: 1, not_found: 2 }) });
  });

  it('is not clean when nothing matched although the history has entries', async () => {
    const jellyfin = new Jellyfin([title(1), { ...title(2), Id: 'jf-2-twin' }, title(2)]);
    expect(await copy(jellyfin, [watched(2), watched(8), watched(9)])).toEqual({
      state: 'ended',
      end: 'nothing_copied',
      counts: counts({ unclear: 1, not_found: 2 }),
      history_entries: 3,
      read_back: back(0),
    });
    expect(jellyfin.writes).toEqual([]);
  });

  it('is clean when the history is empty', async () => {
    const jellyfin = new Jellyfin([title(1)]);
    expect(await copy(jellyfin, [movie(1, { Played: false, PlayCount: 2 })])).toEqual({
      state: 'ended',
      end: 'clean',
      counts: counts(),
      history_entries: 0,
      read_back: back(0),
    });
  });

  it('is not misled by IDs named like built-in properties', async () => {
    const odd = ['__proto__', 'constructor', 'toString'];
    const providers = JSON.parse(
      '{"__proto__":{"tmdb":"101"},"constructor":"101","toString":"101"}',
    );
    const jellyfin = new Jellyfin([
      title(1),
      ...odd.map((Id, index) => ({ ...title(20 + index), Id })),
    ]);
    const result = await copy(jellyfin, [
      { Id: 'emby-odd', Type: 'Movie', ProviderIds: providers, UserData: { Played: true } },
      ...odd.map((Id, index) => ({ ...watched(20 + index), Id })),
    ]);
    expect(jellyfin.writes.map(({ itemId }) => itemId)).toEqual(odd);
    expect(result).toMatchObject({
      end: 'clean',
      counts: counts({ copied: 3, not_found: 1 }),
      read_back: back(3),
    });
    expect(Object.hasOwn(Object.prototype, 'tmdb')).toBe(false);
  });
});

describe('episodes matched through their series', () => {
  const numbered = { ParentIndexNumber: 1, IndexNumber: 2, SeriesProviderIds: { Tvdb: '55' } };
  const series: MediaItem = { Id: 'jf-series', Type: 'Series', ProviderIds: { Tvdb: '55' } };
  const episode: MediaItem = {
    Id: 'jf-episode',
    Type: 'Episode',
    SeriesId: 'jf-series',
    ...numbered,
  };
  const entries: MediaItem[] = [
    { Id: 'emby-episode', Type: 'Episode', ...numbered, UserData: { Played: true } },
  ];

  it('writes when a live read confirms the series, and reads the series again', async () => {
    const jellyfin = new Jellyfin([series, episode]);
    expect(await copy(jellyfin, entries)).toMatchObject({
      end: 'clean',
      counts: counts({ copied: 1 }),
    });
    expect(jellyfin.asked.map(({ ids }) => ids.sort())).toEqual([
      ['jf-episode', 'jf-series'],
      ['jf-episode', 'jf-series'],
    ]);
  });

  it.each([
    ['cannot be opened', (jellyfin: Jellyfin) => jellyfin.hidden.add('jf-series')],
    [
      'is another one now',
      (jellyfin: Jellyfin) =>
        jellyfin.titles.set('jf-series', { ...series, ProviderIds: { Tvdb: '56' } }),
    ],
  ])('sends nothing when the series %s', async (_name, change) => {
    const jellyfin = new Jellyfin([series, episode, title(1)]);
    const prepared = request(jellyfin, [...entries, watched(1)]);
    change(jellyfin);
    expect(await transfer.copy(prepared)).toEqual({
      state: 'nothing_sent',
      refusal: { code: 'library_changed', facts: {} },
    });
    expect(jellyfin.writes).toEqual([]);
  });

  it('sends nothing when the file does not have the series', async () => {
    const jellyfin = new Jellyfin([episode]);
    expect(await copy(jellyfin, entries)).toMatchObject({ refusal: { code: 'library_changed' } });
    expect(jellyfin.writes).toEqual([]);
  });

  it('sends nothing when the file does not say which series it is', async () => {
    const { SeriesId: _none, ...orphan } = episode;
    const jellyfin = new Jellyfin([series, orphan]);
    expect(await copy(jellyfin, entries)).toMatchObject({ refusal: { code: 'library_changed' } });
    expect(jellyfin.writes).toEqual([]);
  });

  it('reports only the episode as different when its series became another one', async () => {
    const { jellyfin } = carried([series, episode, title(1), title(2)]);
    jellyfin.beforeRead = (read) =>
      void (
        read === 2 && jellyfin.titles.set('jf-series', { ...series, ProviderIds: { Tvdb: '56' } })
      );
    const all = request(jellyfin, [...entries, watched(1), watched(2)]);
    expect(await transfer.copy(all)).toMatchObject({
      end: 'copy_incomplete',
      counts: counts({ copied: 2, not_written: 1 }),
      read_back: back(2, 0, 1),
    });
  });

  it('reports the episode as missing when the second read has lost its series', async () => {
    const jellyfin = new Jellyfin([series, episode]);
    jellyfin.beforeRead = (read) => void (read === 2 && jellyfin.hidden.add('jf-series'));
    expect(await copy(jellyfin, entries)).toMatchObject({
      end: 'copy_incomplete',
      counts: counts({ not_written: 1 }),
      read_back: back(0, 1),
    });
  });
});

describe('the second read', () => {
  it('reports a mark that Jellyfin accepted and did not save', async () => {
    const jellyfin = new Jellyfin([title(1), title(2), title(3)]);
    jellyfin.save = (id, marks) => {
      if (id === 'jf-1') jellyfin.apply(id, marks);
      if (id === 'jf-2') jellyfin.apply(id, { Played: true });
    };
    expect(
      await copy(jellyfin, [
        watched(1),
        movie(2, { Played: true, IsFavorite: true }),
        movie(3, { IsFavorite: true }),
      ]),
    ).toMatchObject({
      end: 'copy_incomplete',
      counts: counts({ copied: 1, not_written: 2 }),
      read_back: back(1, 2),
    });
  });

  it('reports a title that is gone or has become another one', async () => {
    const { jellyfin } = carried([title(1), title(2), title(3)]);
    jellyfin.beforeRead = (read) => {
      if (read !== 2) return;
      jellyfin.titles.delete('jf-1');
      jellyfin.titles.set('jf-2', { ...title(2), ProviderIds: { Tmdb: 'another' } });
    };
    expect(await copy(jellyfin, [watched(1), watched(2), watched(3)])).toMatchObject({
      end: 'copy_incomplete',
      counts: counts({ copied: 1, not_written: 2 }),
      read_back: back(1, 1, 1),
    });
  });

  it('finds the one title that changed during a long copy, and settles so too', async () => {
    const { jellyfin } = carried(numbers(300).map(title));
    const entries = numbers(300).map(watched);
    const all = request(jellyfin, entries);
    jellyfin.save = (id, marks) => {
      jellyfin.apply(id, marks);
      if (jellyfin.writes.length === 150)
        jellyfin.titles.set('jf-7', { ...title(7), ProviderIds: { Tmdb: '107', Imdb: 'tt-new' } });
    };
    expect(await transfer.copy(all)).toEqual({
      state: 'ended',
      end: 'copy_incomplete',
      counts: counts({ copied: 299, not_written: 1 }),
      history_entries: 300,
      read_back: back(299, 0, 1),
    });
    expect(jellyfin.asked.length).toBeLessThan(25);
    const { items } = all;
    expect(await settle(jellyfin, entries, { items })).toEqual({
      ok: true,
      value: {
        state: 'ended',
        end: 'copy_incomplete',
        counts: counts({ already_there: 299, not_written: 1 }),
        history_entries: 300,
        read_back: back(299, 0, 1),
      },
    });
    expect(jellyfin.writes).toHaveLength(300);
  });

  it('settles a hundred titles that have all changed', async () => {
    const jellyfin = new Jellyfin(numbers(100).map(title));
    const all = request(jellyfin, numbers(100).map(watched));
    jellyfin.beforeRead = (read) => {
      if (read === 2)
        for (const n of numbers(100)) jellyfin.titles.set(`jf-${n}`, { ...title(n), Path: '/new' });
    };
    expect(await transfer.copy(all)).toMatchObject({
      end: 'copy_incomplete',
      read_back: back(0, 0, 100),
    });
  });

  it('gives up after 200 reads when the library has changed as a whole', async () => {
    const { jellyfin, folders } = carried(numbers(300).map(title));
    const all = request(jellyfin, numbers(300).map(watched));
    jellyfin.beforeRead = (read) => void (read === 2 && (folders[0]!.Locations = ['/moved']));
    expect(await transfer.copy(all)).toMatchObject({
      end: 'result_unknown',
      counts: counts({ not_written: 300 }),
      read_back: null,
    });
    expect(jellyfin.asked).toHaveLength(1 + 200);
    jellyfin.asked.length = 0;
    jellyfin.beforeRead = () => {};
    const { items } = all;
    expect(await settle(jellyfin, numbers(300).map(watched), { items })).toMatchObject({
      value: { end: 'result_unknown', read_back: null },
    });
    expect(jellyfin.asked).toHaveLength(200);
  });

  it('leaves the result unknown when a read of one half fails', async () => {
    const jellyfin = new Jellyfin(numbers(8).map(title));
    const all = request(jellyfin, numbers(8).map(watched));
    jellyfin.beforeRead = (read) => {
      if (read === 2) jellyfin.titles.set('jf-1', { ...title(1), Path: '/new' });
      if (read === 4) throw new MediaError('synthetic failure');
    };
    expect(await transfer.copy(all)).toMatchObject({ end: 'result_unknown', read_back: null });
    expect(jellyfin.asked).toHaveLength(4);
  });

  it('is not clean when a write took away a mark that was there before', async () => {
    const jellyfin = new Jellyfin([title(1)]);
    jellyfin.marks.set('jf-1', { Played: false, IsFavorite: true });
    jellyfin.save = (id, marks) => void jellyfin.marks.set(id, { IsFavorite: false, ...marks });
    expect(await copy(jellyfin, [watched(1)])).toMatchObject({ end: 'copy_incomplete' });
  });

  it('leaves the result unknown and nothing counted as copied when it fails', async () => {
    const jellyfin = new Jellyfin([title(1), title(2)]);
    jellyfin.marks.set('jf-2', { Played: true, IsFavorite: false });
    jellyfin.beforeRead = (read) => {
      if (read === 2) throw new MediaError('synthetic failure');
    };
    expect(await copy(jellyfin, [watched(1), watched(2), watched(3)])).toEqual({
      state: 'ended',
      end: 'result_unknown',
      counts: counts({ already_there: 1, not_found: 1, not_written: 1 }),
      history_entries: 3,
      read_back: null,
    });
  });

  it('says that nothing was sent when it fails after a copy without a write', async () => {
    const jellyfin = new Jellyfin([title(1)]);
    jellyfin.marks.set('jf-1', { Played: true });
    jellyfin.beforeRead = (read) => {
      if (read === 2) throw new MediaError('synthetic failure');
    };
    expect(await copy(jellyfin, [watched(1)])).toEqual({
      state: 'nothing_sent',
      refusal: { code: 'media_offline', facts: { server: 'jellyfin' } },
    });
  });
});

describe('answers that are lost or refused', () => {
  it('settles a lost answer by reading and never writes a title twice', async () => {
    const jellyfin = new Jellyfin([title(1), title(2), title(3)]);
    jellyfin.save = (id, marks) => {
      if (id !== 'jf-2') jellyfin.apply(id, marks);
      if (id !== 'jf-3') throw new MediaError('synthetic timeout');
    };
    expect(await copy(jellyfin, [watched(1), watched(2), watched(3)])).toMatchObject({
      state: 'ended',
      end: 'copy_incomplete',
      counts: counts({ copied: 2, not_written: 1 }),
      read_back: back(2, 1),
    });
    expect(jellyfin.writes.map(({ itemId }) => itemId).sort()).toEqual(['jf-1', 'jf-2', 'jf-3']);
  });

  it.each([
    ['its answer was lost', undefined, 'copy_incomplete'],
    ['it was refused', 403, 'copy_incomplete'],
  ])(
    'never says that nothing was sent when the only write was tried and %s',
    async (_n, status, end) => {
      const jellyfin = new Jellyfin([title(1)]);
      jellyfin.save = () => {
        throw new MediaError('synthetic failure', status);
      };
      expect(await copy(jellyfin, [watched(1)])).toMatchObject({
        state: 'ended',
        end,
        counts: counts({ not_written: 1 }),
      });
    },
  );

  it('never says that nothing was sent when the second read fails too', async () => {
    const jellyfin = new Jellyfin([title(1)]);
    jellyfin.save = () => {
      throw new MediaError('synthetic timeout');
    };
    jellyfin.beforeRead = (read) => {
      if (read === 2) throw new MediaError('synthetic timeout');
    };
    expect(await copy(jellyfin, [watched(1)])).toMatchObject({
      state: 'ended',
      end: 'result_unknown',
      read_back: null,
    });
  });

  it('starts no further write after Jellyfin refused one', async () => {
    const jellyfin = new Jellyfin(numbers(40).map(title));
    jellyfin.save = (id, marks) => {
      if (jellyfin.writes.length > 10) throw new MediaError('synthetic refusal', 401);
      jellyfin.apply(id, marks);
    };
    const result = await copy(jellyfin, numbers(40).map(watched));
    expect(jellyfin.writes.length).toBeLessThanOrEqual(16);
    expect(result).toMatchObject({
      end: 'copy_incomplete',
      counts: counts({ copied: 10, not_written: 30 }),
      read_back: back(10, 30),
    });
  });

  it.each([
    [new MediaError('synthetic failure', 503), 'media_offline'],
    [new MediaError('synthetic refusal', 401), 'media_refused'],
    [new Error('synthetic failure'), 'unexpected'],
  ])('writes nothing when the present marks cannot be read (%s)', async (error, code) => {
    const jellyfin = new Jellyfin([title(1)]);
    jellyfin.beforeRead = () => {
      throw error;
    };
    expect(await copy(jellyfin, [watched(1)])).toMatchObject({
      state: 'nothing_sent',
      refusal: { code },
    });
    expect(jellyfin.writes).toEqual([]);
  });
});

describe('what this app itself cannot do', () => {
  it('does not blame Jellyfin when the matcher gives up on too many candidates', async () => {
    const jellyfin = new Jellyfin(
      numbers(500).map((n) => ({ ...title(1), Id: `jf-${n}`, Path: `/jellyfin/${n}.mkv` })),
    );
    const entries = numbers(401).map((n) => ({ ...watched(1), Id: `emby-${n}`, Path: '/none' }));
    expect(await copy(jellyfin, entries)).toEqual({
      state: 'nothing_sent',
      refusal: { code: 'unexpected', facts: {} },
    });
    expect(jellyfin.asked).toHaveLength(1);
    expect(jellyfin.writes).toEqual([]);
  });

  it('asks nothing when a file cannot be used', async () => {
    const jellyfin = new Jellyfin([title(1)]);
    const items = jellyfinItems([null as unknown as MediaItem]);
    expect(await copy(jellyfin, [watched(1)], { items })).toEqual({
      state: 'nothing_sent',
      refusal: { code: 'unexpected', facts: {} },
    });
    expect(await settle(jellyfin, [watched(1)], { items })).toMatchObject({
      value: { end: 'result_unknown' },
    });
    expect(jellyfin.asked).toEqual([]);
  });
});

describe('whether Jellyfin can change single marks', () => {
  it('writes nothing and is not clean when it cannot', async () => {
    const jellyfin = new Jellyfin([title(1), title(2)]);
    jellyfin.marks.set('jf-2', { Played: true, IsFavorite: false });
    jellyfin.capable = async () => ({ userData: false, privatePlaylists: false });
    expect(await copy(jellyfin, [watched(1), watched(2), watched(3)])).toEqual({
      state: 'ended',
      end: 'marks_not_safe',
      counts: counts({ already_there: 1, not_found: 1, not_written: 1 }),
      history_entries: 3,
      read_back: back(1, 1),
    });
    expect(jellyfin.writes).toEqual([]);
  });

  it('writes nothing when no capabilities are known', async () => {
    const jellyfin = new Jellyfin([title(1)]);
    jellyfin.capable = () => Promise.reject(new MediaError('synthetic failure'));
    expect(await copy(jellyfin, [watched(1)])).toEqual({
      state: 'nothing_sent',
      refusal: { code: 'media_offline', facts: { server: 'jellyfin' } },
    });
    expect(jellyfin.writes).toEqual([]);
  });

  it('is not asked to when every mark is there already', async () => {
    const jellyfin = new Jellyfin([title(1)]);
    jellyfin.marks.set('jf-1', { Played: true });
    jellyfin.capable = () => Promise.reject(new MediaError('synthetic failure'));
    expect(await copy(jellyfin, [watched(1)])).toMatchObject({
      end: 'clean',
      counts: counts({ already_there: 1 }),
    });
  });
});

describe('the account while the copy runs', () => {
  it('checks before the first write and every 100, not for titles that are there', async () => {
    const jellyfin = new Jellyfin(numbers(450).map(title));
    for (const n of numbers(200)) jellyfin.marks.set(`jf-${n}`, { Played: true });
    jellyfin.onRecheck = (check) => {
      if (check === 1) expect(jellyfin.writes).toEqual([]);
      return { ok: true, value: undefined };
    };
    expect(await copy(jellyfin, numbers(450).map(watched))).toMatchObject({
      end: 'clean',
      counts: counts({ copied: 250, already_there: 200 }),
    });
    expect(jellyfin.rechecks).toBe(3);
  });

  it.each([
    [refuse('changed', { seen: null, account: null, is_on: null })],
    [refuse('protected_account', { account: null })],
    [refuse('media_offline', { server: 'jellyfin' })],
  ])('sends nothing when the check before the first write refuses (%o)', async (refusal) => {
    const jellyfin = new Jellyfin([title(1)]);
    jellyfin.onRecheck = () => ({ ok: false, refusal });
    expect(await copy(jellyfin, [watched(1)])).toEqual({ state: 'nothing_sent', refusal });
    expect(jellyfin.writes).toEqual([]);
  });

  it.each([
    [refuse('changed', { seen: null, account: null, is_on: null }), 'changed'],
    [refuse('protected_account', { account: null }), 'changed'],
    [refuse('account_missing', { account: null }), 'changed'],
    [refuse('wrong_server', { server: 'jellyfin' }), 'changed'],
    [refuse('jellyfin_not_ready', { pair: null, reason: 'jellyfin_off' }), 'changed'],
    [refuse('not_linked', { account: null }), 'changed'],
    [refuse('media_offline', { server: 'jellyfin' }), 'copy_incomplete'],
  ])('stops at a later check with exact counts (%o)', async (refusal, end) => {
    const jellyfin = new Jellyfin(numbers(350).map(title));
    jellyfin.onRecheck = (check) =>
      check === 2 ? { ok: false, refusal } : { ok: true, value: undefined };
    const result = await copy(jellyfin, numbers(350).map(watched));
    expect(jellyfin.writes).toHaveLength(100);
    expect(result).toEqual({
      state: 'ended',
      end,
      counts: counts({ copied: 100, not_written: 250 }),
      history_entries: 350,
      read_back: back(100, 250),
    });
  });

  it('sends nothing when the link is gone before the first write', async () => {
    const jellyfin = new Jellyfin([title(1)]);
    let linked = true;
    jellyfin.beforeRead = () => void (linked = false);
    const result = await copy(jellyfin, [watched(1)], {
      still_linked: () => (linked ? { ok: true, value: undefined } : linkGone()),
    });
    expect(result).toEqual({ state: 'nothing_sent', refusal: changed });
    expect(jellyfin.writes).toEqual([]);
  });

  it('stops before the next write when the link is gone later', async () => {
    const jellyfin = new Jellyfin(numbers(60).map(title));
    const result = await copy(jellyfin, numbers(60).map(watched), {
      still_linked: () =>
        jellyfin.writes.length < 20 ? { ok: true, value: undefined } : linkGone(),
    });
    const written = jellyfin.writes.length;
    expect(written).toBeLessThanOrEqual(26);
    expect(result).toMatchObject({
      end: 'changed',
      counts: counts({ copied: written, not_written: 60 - written }),
    });
  });
});

describe('a write that the gate itself refuses', () => {
  const refusal = refuse('protected_account', { account: null });

  it('sends nothing when it is the first one', async () => {
    const jellyfin = new Jellyfin(numbers(20).map(title));
    jellyfin.save = () => {
      throw new Refused(refusal);
    };
    expect(await copy(jellyfin, numbers(20).map(watched))).toEqual({
      state: 'nothing_sent',
      refusal,
    });
    expect(jellyfin.writes.length).toBeLessThanOrEqual(6);
    expect(jellyfin.asked).toHaveLength(1);
  });

  it.each([
    [refusal, 'changed'],
    [refuse('media_offline', { server: 'jellyfin' }), 'copy_incomplete'],
  ])('stops, keeps the reason and reads back when it is a later one (%o)', async (why, end) => {
    const jellyfin = new Jellyfin(numbers(60).map(title));
    let saved = 0;
    jellyfin.save = (id, marks) => {
      if (saved === 20) throw new Refused(why);
      saved++;
      jellyfin.apply(id, marks);
    };
    expect(await copy(jellyfin, numbers(60).map(watched))).toEqual({
      state: 'ended',
      end,
      counts: counts({ copied: 20, not_written: 40 }),
      history_entries: 60,
      read_back: back(20, 40),
    });
    expect(jellyfin.writes.length).toBeLessThanOrEqual(26);
  });

  it('does not count a mark that somebody else set as copied', async () => {
    const jellyfin = new Jellyfin([title(1), title(2)]);
    jellyfin.save = async (id, marks) => {
      jellyfin.apply(id, marks);
      if (id === 'jf-2') throw new Refused(refusal);
    };
    expect(await copy(jellyfin, [watched(1), watched(2)])).toMatchObject({
      end: 'changed',
      counts: counts({ copied: 1, already_there: 1 }),
    });
  });
});

describe('a link that goes away at the end', () => {
  it.each(['last write', 'second read'])('is not clean when it goes during the %s', async (at) => {
    const jellyfin = new Jellyfin([title(1), title(2)]);
    let linked = true;
    jellyfin.save = (id, marks) => {
      jellyfin.apply(id, marks);
      if (at === 'last write' && jellyfin.writes.length === 2) linked = false;
    };
    jellyfin.beforeRead = (read) => {
      if (at === 'second read' && read === 2) linked = false;
    };
    expect(
      await copy(jellyfin, [watched(1), watched(2)], {
        still_linked: () => (linked ? { ok: true, value: undefined } : linkGone()),
      }),
    ).toEqual({
      state: 'ended',
      end: 'changed',
      counts: counts({ copied: 2 }),
      history_entries: 2,
      read_back: back(2),
    });
  });

  it('is not clean when the link cannot be read', async () => {
    const jellyfin = new Jellyfin([title(1)]);
    jellyfin.marks.set('jf-1', { Played: true });
    expect(
      await copy(jellyfin, [watched(1)], {
        still_linked: () => {
          throw new Error('synthetic failure');
        },
      }),
    ).toMatchObject({ end: 'copy_incomplete', read_back: back(1) });
  });
});

describe('stopping', () => {
  const stops: [string, (jellyfin: Jellyfin, stop: () => void) => void][] = [
    [
      'the first read',
      (jellyfin, stop) => {
        jellyfin.beforeRead = () => {
          stop();
          throw new MediaError('synthetic timeout');
        };
      },
    ],
    [
      'a first read that finds another library',
      (jellyfin, stop) => {
        jellyfin.beforeRead = () => {
          stop();
          throw new CatalogChangedError('synthetic change');
        };
      },
    ],
    [
      'the matching',
      (jellyfin, stop) => {
        const read = jellyfin.read;
        jellyfin.read = async (...asked) => {
          stop();
          const items = await read(...asked);
          return items.map((item) =>
            Object.defineProperty(item, 'Type', {
              get: () => {
                throw new Error('synthetic');
              },
            }),
          );
        };
      },
    ],
    [
      'the check before the first write',
      (jellyfin, stop) => {
        jellyfin.onRecheck = () => {
          stop();
          return { ok: false, refusal: refuse('media_offline', { server: 'jellyfin' }) };
        };
      },
    ],
    [
      'the question whether marks are safe',
      (jellyfin, stop) => {
        jellyfin.capable = async () => {
          stop();
          throw new MediaError('synthetic timeout');
        };
      },
    ],
    [
      'the second read of a copy without a write',
      (jellyfin, stop) => {
        jellyfin.marks.set('jf-1', { Played: true });
        jellyfin.beforeRead = (read) => {
          if (read < 2) return;
          stop();
          throw new MediaError('synthetic timeout');
        };
      },
    ],
  ];
  it.each(stops)('is not mistaken for a failure of %s', async (_name, arrange) => {
    const jellyfin = new Jellyfin([title(1)]);
    const stop = new AbortController();
    arrange(jellyfin, () => stop.abort());
    expect(await copy(jellyfin, [watched(1)], { stop: stop.signal })).toEqual({
      state: 'nothing_sent',
      refusal: { code: 'stopped_by_owner', facts: { copy: null } },
    });
    expect(jellyfin.writes).toEqual([]);
  });

  it('does not hide why a check refused after a write', async () => {
    const jellyfin = new Jellyfin(numbers(150).map(title));
    const stop = new AbortController();
    jellyfin.onRecheck = (check) => {
      if (check === 1) return { ok: true, value: undefined };
      stop.abort();
      return linkGone();
    };
    const result = await copy(jellyfin, numbers(150).map(watched), { stop: stop.signal });
    const written = jellyfin.writes.length;
    expect(written).toBeGreaterThan(0);
    expect(written).toBeLessThanOrEqual(100);
    expect(result).toMatchObject({
      end: 'changed',
      counts: counts({ copied: written, not_written: 150 - written }),
    });
  });

  it('comes before unsafe marks in the result', async () => {
    const jellyfin = new Jellyfin([title(1)]);
    const stop = new AbortController();
    jellyfin.capable = async () => ({ userData: false, privatePlaylists: false });
    jellyfin.beforeRead = (read) => void (read === 2 && stop.abort());
    expect(await copy(jellyfin, [watched(1)], { stop: stop.signal })).toMatchObject({
      end: 'stopped_by_owner',
      read_back: back(0, 1),
    });
  });

  it('starts no new write, lets those in flight finish, and reads back', async () => {
    const jellyfin = new Jellyfin(numbers(40).map(title));
    const stop = new AbortController();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let entered!: () => void;
    const busy = new Promise<void>((resolve) => (entered = resolve));
    jellyfin.save = async (id, marks) => {
      if (jellyfin.writes.length === 6) entered();
      await held;
      jellyfin.apply(id, marks);
    };
    let ended = false;
    const running = copy(jellyfin, numbers(40).map(watched), { stop: stop.signal }).finally(
      () => (ended = true),
    );
    await busy;
    stop.abort();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(ended).toBe(false);
    release();
    expect(await running).toEqual({
      state: 'ended',
      end: 'stopped_by_owner',
      counts: counts({ copied: 6, not_written: 34 }),
      history_entries: 40,
      read_back: back(6, 34),
    });
    expect(jellyfin.writes).toHaveLength(6);
    expect(jellyfin.asked).toHaveLength(2);
  });

  it.each([0, 1])('sends nothing when stopped before the first write (read %i)', async (at) => {
    const jellyfin = new Jellyfin([title(1)]);
    const stop = new AbortController();
    if (at === 0) stop.abort();
    jellyfin.beforeRead = () => stop.abort();
    expect(await copy(jellyfin, [watched(1)], { stop: stop.signal })).toEqual({
      state: 'nothing_sent',
      refusal: { code: 'stopped_by_owner', facts: { copy: null } },
    });
    expect(jellyfin.asked).toHaveLength(at);
    expect(jellyfin.writes).toEqual([]);
  });

  it('is not clean when stopped during the last write or the second read', async () => {
    for (const during of ['write', 'read']) {
      const jellyfin = new Jellyfin([title(1)]);
      const stop = new AbortController();
      jellyfin.save = (id, marks) => {
        jellyfin.apply(id, marks);
        if (during === 'write') stop.abort();
      };
      jellyfin.beforeRead = (read) => void (during === 'read' && read === 2 && stop.abort());
      expect(await copy(jellyfin, [watched(1)], { stop: stop.signal })).toMatchObject({
        end: 'stopped_by_owner',
        counts: counts({ copied: 1 }),
        read_back: back(1),
      });
    }
  });
});

const otherAccounts: [string, (all: TransferRequest) => Partial<TransferRequest>][] = [
  [
    'a history of another Emby account',
    ({ history }) => ({
      history: { ...history, from: { ...history.from, account_id: accountId<'emby'>('emby-sam') } },
    }),
  ],
  [
    'a history of another Emby server',
    ({ history }) => ({
      history: { ...history, from: { ...history.from, server_id: serverId<'emby'>('emby-two') } },
    }),
  ],
  [
    'a client of another Jellyfin account',
    ({ client }) => ({
      client: {
        ...client,
        target: { ...client.target, account_id: accountId<'jellyfin'>('jellyfin-sam') },
      },
    }),
  ],
  [
    'a client of another Jellyfin server',
    ({ client }) => ({
      client: {
        ...client,
        target: { ...client.target, server_id: serverId<'jellyfin'>('jellyfin-two') },
      },
    }),
  ],
  [
    'a client of a renamed account',
    ({ client }) => ({ client: { ...client, target: { ...client.target, name: 'sam' } } }),
  ],
  [
    'titles of another Jellyfin server',
    ({ items }) => ({ items: { ...items, server_id: serverId<'jellyfin'>('jellyfin-two') } }),
  ],
];

describe('the accounts of the committed step', () => {
  it.each(otherAccounts)('sends and reads nothing with %s', async (_name, change) => {
    const jellyfin = new Jellyfin([title(1)]);
    const all = request(jellyfin, [watched(1)]);
    expect(await transfer.copy({ ...all, ...change(all) })).toEqual({
      state: 'nothing_sent',
      refusal: changed,
    });
    expect(jellyfin.asked).toEqual([]);
    expect(jellyfin.rechecks).toBe(0);
    expect(jellyfin.writes).toEqual([]);
  });

  it.each(otherAccounts)('does not settle with %s', async (_name, change) => {
    const jellyfin = new Jellyfin([title(1)]);
    const all = request(jellyfin, [watched(1)]);
    const { client, history, items } = { ...all, ...change(all) };
    expect(await settle(jellyfin, [], { client, history, items })).toEqual({
      ok: false,
      refusal: changed,
    });
    expect(jellyfin.asked).toEqual([]);
  });
});

describe('settling after a restart', () => {
  it('is clean when every mark is there, and writes nothing', async () => {
    const jellyfin = new Jellyfin([title(1), title(2)]);
    jellyfin.marks.set('jf-1', { Played: true });
    jellyfin.marks.set('jf-2', { Played: true, IsFavorite: true });
    expect(
      await settle(jellyfin, [watched(1), movie(2, { IsFavorite: true }), watched(3)]),
    ).toEqual({
      ok: true,
      value: {
        state: 'ended',
        end: 'clean',
        counts: counts({ already_there: 2, not_found: 1 }),
        history_entries: 3,
        read_back: back(2),
      },
    });
    expect(jellyfin.writes).toEqual([]);
  });

  it('reports what is missing and does not continue the copy', async () => {
    const jellyfin = new Jellyfin([title(1), title(2)]);
    jellyfin.marks.set('jf-1', { Played: true });
    jellyfin.marks.set('jf-2', { Played: true });
    const { client } = request(jellyfin, []);
    expect(
      // Even with a client that could write.
      await settle(jellyfin, [watched(1), movie(2, { Played: true, IsFavorite: true })], {
        client,
      }),
    ).toMatchObject({
      value: {
        end: 'copy_incomplete',
        counts: counts({ already_there: 1, not_written: 1 }),
        read_back: back(1, 1),
      },
    });
    expect(jellyfin.writes).toEqual([]);
  });

  describe('with a twin of a title that the copy wrote', () => {
    const twin = { ...title(1), Id: 'jf-1-twin', Path: '/jellyfin/twin.mkv' };
    const entries = [{ ...watched(1), Path: '/elsewhere/1.mkv' }, watched(2)];
    /** The member cannot see the twin. Jellyfin loses the write of the title itself. */
    const arrange = () => {
      const all = carried([title(1), twin, title(2)]);
      const { jellyfin } = all;
      jellyfin.hidden.add(twin.Id);
      const { items } = request(jellyfin, []);
      jellyfin.save = (id, marks) => {
        if (id === 'jf-1') throw new MediaError('synthetic timeout');
        jellyfin.apply(id, marks);
      };
      return { ...all, items };
    };
    const twinChanged = (jellyfin: Jellyfin) => {
      jellyfin.hidden.delete(twin.Id);
      jellyfin.titles.set(twin.Id, inLibrary({ ...twin, ProviderIds: { Tmdb: 'new' } }));
    };

    it.each([
      ['has changed', ({ jellyfin }: ReturnType<typeof arrange>) => twinChanged(jellyfin)],
      ['cannot be read', () => {}],
    ])('is not clean when the twin %s', async (_name, change) => {
      const world = arrange();
      const { jellyfin, items } = world;
      expect(await copy(jellyfin, entries, { items })).toMatchObject({ end: 'copy_incomplete' });
      change(world);
      const settled = await settle(jellyfin, entries, { items });
      expect(jellyfin.marks.has('jf-1')).toBe(false);
      expect(settled).toMatchObject({ ok: true, value: { end: 'copy_incomplete' } });
    });

    it('is not clean when only the library of the twin and the title is known, and changed', async () => {
      const { jellyfin, folders } = arrange();
      const items = jellyfinItems([inLibrary(title(1)), inLibrary(twin), title(2)]);
      await copy(jellyfin, entries, { items });
      folders[0]!.Locations.push('/more');
      expect(await settle(jellyfin, entries, { items })).toMatchObject({
        value: { end: 'copy_incomplete', counts: { already_there: 1, unclear: 1 } },
      });
    });

    it('cannot make a copy clean, which reads back what it matched before', async () => {
      const { jellyfin, items } = arrange();
      jellyfin.beforeRead = (read) => void (read === 2 && twinChanged(jellyfin));
      expect(await copy(jellyfin, entries, { items })).toMatchObject({
        end: 'copy_incomplete',
        counts: counts({ copied: 1, not_written: 1 }),
        read_back: back(1, 1),
      });
    });
  });

  it('is not clean when a title that the copy may have written cannot be opened any more', async () => {
    const jellyfin = new Jellyfin([title(1), title(2)]);
    jellyfin.marks.set('jf-1', { Played: true });
    jellyfin.hidden.add('jf-2');
    expect(await settle(jellyfin, [watched(1), watched(2)])).toMatchObject({
      value: {
        end: 'copy_incomplete',
        counts: counts({ already_there: 1, not_found: 1 }),
        read_back: back(1),
      },
    });
  });

  it('is not clean when nothing matched, and is with an empty history', async () => {
    const jellyfin = new Jellyfin([title(1)]);
    expect(await settle(jellyfin, [watched(2)])).toMatchObject({
      value: { end: 'nothing_copied', counts: counts({ not_found: 1 }) },
    });
    expect(await settle(jellyfin, [])).toMatchObject({ value: { end: 'clean' } });
  });

  it('stays unknown when the read fails', async () => {
    const jellyfin = new Jellyfin([title(1)]);
    jellyfin.beforeRead = () => {
      throw new MediaError('synthetic failure', 401);
    };
    expect(await settle(jellyfin, [watched(1)])).toEqual({
      ok: true,
      value: {
        state: 'ended',
        end: 'result_unknown',
        counts: counts(),
        history_entries: 1,
        read_back: null,
      },
    });
  });

  it('stays unknown and reads nothing when the app is closing', async () => {
    const jellyfin = new Jellyfin([title(1)]);
    expect(await settle(jellyfin, [watched(1)], { stop: AbortSignal.abort() })).toMatchObject({
      value: { end: 'result_unknown' },
    });
    expect(jellyfin.asked).toEqual([]);
  });
});

it('stops reading halves when the app is closing', async () => {
  const jellyfin = new Jellyfin(numbers(8).map(title));
  const { items } = request(jellyfin, []);
  jellyfin.titles.set('jf-1', { ...title(1), Path: '/new' });
  const stop = new AbortController();
  jellyfin.beforeRead = (read) => void (read === 2 && stop.abort());
  expect(
    await settle(jellyfin, numbers(8).map(watched), { items, stop: stop.signal }),
  ).toMatchObject({ value: { end: 'result_unknown', read_back: null } });
  expect(jellyfin.asked).toHaveLength(2);
});

it('puts no title, ID or error text in a result or a log', async () => {
  const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) =>
    vi.spyOn(console, method).mockImplementation(() => {}),
  );
  const jellyfin = new Jellyfin([title(1), title(2)]);
  jellyfin.save = () => {
    throw new MediaError('https://jellyfin.test/?api_key=synthetic\u0007');
  };
  const entries = [watched(1), watched(2), watched(3)];
  const results = [await copy(jellyfin, entries), await settle(jellyfin, entries)];
  jellyfin.beforeRead = () => {
    throw new MediaError('https://jellyfin.test/?api_key=synthetic\u0007');
  };
  results.push(await copy(jellyfin, entries), await settle(jellyfin, entries));
  expect(JSON.stringify(results)).not.toMatch(/Invented|emby-|jf-|river|synthetic|https|mkv/);
  for (const log of logs) expect(log).not.toHaveBeenCalled();
});
