/**
 * The pretend world: an Emby, a Jellyfin, their titles and the people around them (decision J of
 * docs/rewrite/design/04-architecture.md). Everything here is invented and stays in memory.
 *
 * `PretendServer.recognise` answers requests as the real servers do. Demo mode reaches it without a
 * network, through `DemoServers`; the test world (`tests-ts/fixtures/world.ts`) puts the same
 * servers behind real HTTP. So a test and the demo see one world.
 *
 * From 1.7. For 3.2 and 3.3, and through the test world for 2.1, 2.5 to 2.7 and 3.1 to 3.4.
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type {
  CopySource,
  EmbyHistory,
  FileId,
  FilesReady,
  JellyfinItems,
  StartFailure,
} from './contracts.js';
import type { FolderPair, MediaServer, ServerId } from './http/answers.js';
import { SecretCipher } from './crypto.js';
import { MediaError } from './errors.js';
import { nameKey } from './identity.js';
import { JellyfinAuthClient, type JellyfinAuthentication } from './jellyfin-auth.js';
import {
  parseJellyfinBackupManifest,
  parseJellyfinBackups,
  parseJellyfinBackupTasks,
} from './jellyfin-backup-api.js';
import {
  isObject,
  type ClientFactory,
  type FetchTransport,
  type JsonObject,
  type MediaAPI,
  type MediaItem,
  type MediaUser,
  type MediaUserDataPatch,
} from './media.js';

const sha256 = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');

/** The same words always give the same ID, in the form both servers use: 32 hexadecimal digits. */
export const pretendId = (...words: (string | number)[]) =>
  sha256('jellyport pretend world\0' + words.join('\0')).slice(0, 32);

// =============================================================================================
// The folder of a demo
// =============================================================================================

const DEMO_MARK = 'jellyport-demo';

function refuseWith(code: 'demo_folder_refused' | 'demo_data_found'): never {
  const failure: StartFailure = Object.assign(new Error(code), { code });
  throw failure;
}
const refuseFolder = () => refuseWith('demo_folder_refused');

/**
 * Lets demo mode use a folder, or throws the `StartFailure` `demo_folder_refused` before anything
 * but the lock of the folder is written. Call it once the folder is held (`once_held` of
 * `openRecords`): before that, a real first start at the same moment could get a demo's mark. Call
 * `seal` once the records are open. This, `seal` and `refuseDemoData` are the only place that says
 * which start may use a folder.
 *
 * DECISION: the design says that a folder with a real database is refused, not how a demo knows its
 * own database again after a restart. A folder without any database gets a mark. `seal` writes the
 * fingerprint of the demo's own key into it. With that mark, `jellyport-1.db` is still only the
 * demo's own if a value in it was signed with that key. Everything else is taken for real: a file of
 * the old app, any other database, copies in `backups` without the mark, and a first demo start that
 * broke off before `seal`.
 */
export function claimDemoFolder(folder: string): { seal(): void } {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const mark = join(folder, DEMO_MARK);
  const key = join(folder, 'jellyport-1.key');
  const database = join(folder, 'jellyport-1.db');
  // The disk may not tell upper from lower case.
  const names = readdirSync(folder).map((name) => name.toLowerCase());
  const own = (name: string) => /^jellyport-1\.(?:db|key)/.test(name);
  if (
    names.some((name) => !own(name) && /^secret\.key|^jellyport-\d+\.key|\.db(?:[-.]|$)/.test(name))
  )
    refuseFolder();
  if (names.some(own)) {
    if (!isFile(mark) || !isFile(key)) refuseFolder();
    if (readFileSync(mark, 'utf8') !== sha256(readFileSync(key))) refuseFolder();
    if (names.some((name) => name.startsWith('jellyport-1.db')) && !signedWith(key, database))
      refuseFolder();
  } else {
    if (names.includes('backups') && !isEmptyFolder(join(folder, 'backups'))) refuseFolder();
    rmSync(mark, { force: true });
    writeFileSync(mark, '', { flag: 'wx', mode: 0o600 });
  }
  return {
    seal() {
      const fits = sha256(readFileSync(key));
      // Writing empties the file first, and a demo that dies between the two is refused for good.
      if (readFileSync(mark, 'utf8') !== fits) writeFileSync(mark, fits, { mode: 0o600 });
    },
  };
}

/**
 * Whether a database holds a value that was encrypted with this key. Each one does: the row
 * `first_start` is in every database (decision C), and `server/crypto.ts` signs what it encrypts. The
 * bytes are searched, because only `server/db/` may open a database. The last writes may still be in
 * the file beside it, which is asked only when the database itself holds no such value at all.
 */
function signedWith(key: string, database: string): boolean {
  if (!isFile(database)) return false;
  let cipher: SecretCipher;
  try {
    cipher = new SecretCipher(readFileSync(key, 'utf8'));
  } catch {
    return false;
  }
  for (const path of [database, database + '-wal']) {
    if (!isFile(path)) continue;
    const values = readFileSync(path, 'latin1').match(/gAAAAA[\w-]{94,}={0,2}/g) ?? [];
    if (values.some((value) => startsSigned(cipher, value))) return true;
    if (values.length) return false;
  }
  return false;
}

/** What follows a value in the file may look like a part of it, so each possible length is tried. */
function startsSigned(cipher: SecretCipher, value: string): boolean {
  for (let bytes = 73; Math.ceil(bytes / 3) * 4 <= value.length; bytes += 16)
    try {
      cipher.decrypt(value.slice(0, Math.ceil(bytes / 3) * 4));
      return true;
    } catch {
      // Not this long, or not with this key.
    }
  return false;
}

/**
 * Refuses the folder of a demo with the `StartFailure` `demo_data_found`, before anything but the
 * lock of the folder is opened or written. Every start that is not a demo calls it once the folder
 * is held (`once_held` of `openRecords`). A demo's records hold invented people and connections to
 * servers that do not exist, so they are never used for real, and a folder never changes sides: a
 * demo refuses a real one, and this refuses a demo's. The mark alone decides, whatever it is and
 * whatever else is there.
 */
export function refuseDemoData(folder: string): void {
  if (lstatSync(join(folder, DEMO_MARK), { throwIfNoEntry: false })) refuseWith('demo_data_found');
}

const isFile = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
/** Also true for something that is no folder. */
const isEmptyFolder = (path: string) =>
  !statSync(path, { throwIfNoEntry: false })?.isDirectory() || readdirSync(path).length === 0;

// =============================================================================================
// People and titles
// =============================================================================================

export const PRETEND_ROLES = {
  sloop: 'Sloop',
  brigantine: 'Brigantine',
  galleon: 'Galleon',
  verified: 'Verified Crewmember',
  tos: 'Blackbeard ToS',
} as const;
export type PretendRole = keyof typeof PRETEND_ROLES;

/** An account before the world starts. `watched` and `favourites` count from the first title on. */
export interface AccountSeed {
  readonly name: string;
  readonly off?: true;
  readonly administrator?: true;
  readonly watched?: number;
  readonly favourites?: number;
}
export interface PretendPerson {
  readonly username: string;
  readonly nickname: string | null;
  readonly display_name: string | null;
  /** False: left the Discord server, or was never in it. */
  readonly in_server: boolean;
  readonly joined_days_ago: number;
  readonly roles: readonly PretendRole[];
  readonly refuses_messages: boolean;
  readonly emby: readonly AccountSeed[];
  readonly jellyfin: readonly AccountSeed[];
}

const paid = (plan: PretendRole): PretendRole[] => [plan, 'verified', 'tos'];
const person = (username: string, rest: Partial<PretendPerson> = {}): PretendPerson => ({
  username,
  nickname: null,
  display_name: null,
  in_server: true,
  joined_days_ago: 180,
  roles: paid('sloop'),
  refuses_messages: false,
  emby: [],
  jellyfin: [],
  ...rest,
});

/** One person for each situation that the design tells apart. */
const CASES: readonly PretendPerson[] = [
  person('marlowe', {
    // Finished: Emby has ended.
    emby: [{ name: 'marlowe', off: true, watched: 12, favourites: 2 }],
    jellyfin: [{ name: 'marlowe', watched: 12, favourites: 2 }],
  }),
  // The same name on both servers, nothing copied yet.
  person('juniper', {
    emby: [{ name: 'juniper', watched: 9, favourites: 3 }],
    jellyfin: [{ name: 'juniper', watched: 1 }],
  }),
  // Only on Emby, with more titles than are written between two checks of a copy.
  person('bramble', { emby: [{ name: 'bramble', watched: 140, favourites: 5 }] }),
  // The names differ in letter case only.
  person('cobalt', { emby: [{ name: 'Cobalt', watched: 4 }] }),
  // A household with numbered names.
  person('fenwick', {
    roles: paid('galleon'),
    emby: [
      { name: 'fenwick', watched: 20 },
      { name: 'fenwick_2', watched: 6 },
      { name: 'fenwick_3' },
    ],
    jellyfin: [{ name: 'fenwick' }],
  }),
  // Alike by nickname only, and by display name only.
  person('q_harrow', {
    nickname: 'Quill Harrow',
    emby: [{ name: 'quillharrow', watched: 5 }],
  }),
  person('nightjar77', {
    display_name: 'Sable Finch',
    emby: [{ name: 'sable.finch', watched: 5 }],
  }),
  // New here, under the name of an account that somebody else has.
  person('lantern', { joined_days_ago: 0, emby: [{ name: 'lantern', watched: 7 }] }),
  // Pays and has no account.
  person('pepper_moth', { roles: paid('brigantine') }),
  // Pays and is off everywhere.
  person('driftwood', {
    emby: [{ name: 'driftwood', off: true, watched: 3 }],
    jellyfin: [{ name: 'driftwood', off: true }],
  }),
  // No plan any more, still on.
  person('old_tide', { roles: ['verified', 'tos'], jellyfin: [{ name: 'old_tide', watched: 2 }] }),
  person('two_hats', {
    roles: ['sloop', 'galleon', 'verified', 'tos'],
    jellyfin: [{ name: 'two_hats' }],
  }),
  person('no_papers', { roles: ['sloop', 'verified'], jellyfin: [{ name: 'no_papers' }] }),
  person('shut_door', { refuses_messages: true, emby: [{ name: 'shut_door', watched: 2 }] }),
  person('blank_page', { emby: [{ name: 'blank_page' }] }),
  // Left the server; and a relative who was never in it.
  person('gone_ashore', { in_server: false, roles: [], jellyfin: [{ name: 'gone_ashore' }] }),
  person('aunt_rosalind', {
    in_server: false,
    roles: [],
    emby: [{ name: 'Aunt Rosalind', watched: 11 }],
  }),
];

const FIRST = 'amber brass cedar dusky ember foggy gilded hollow ivory jolly'.split(' ');
const SECOND = 'anchor beacon compass dory eddy fathom galley harbour island jetty'.split(' ');

/** The cases above and then `more` ordinary members, always the same ones. */
export function pretendPeople(more: number): readonly PretendPerson[] {
  return [
    ...CASES,
    ...Array.from({ length: more }, (_, n) => {
      const name = `${FIRST[n % 10]}_${SECOND[Math.floor(n / 10) % 10]}_${n + 1}`;
      return person(name, {
        roles: n % 7 === 6 ? ['verified'] : paid(n % 5 === 4 ? 'brigantine' : 'sloop'),
        joined_days_ago: 30 + n,
        emby: n % 6 === 5 ? [] : [{ name, watched: n % 30 }],
        jellyfin: n % 3 === 0 ? [{ name }] : [],
      });
    }),
  ];
}

/** A title and where it is. `jellyfin: 2` is there twice, so that no one can say which is meant. */
interface TitleSeed {
  readonly type: 'Movie' | 'Series' | 'Episode';
  readonly name: string;
  readonly providers: Record<string, string>;
  readonly emby: 0 | 1;
  readonly jellyfin: 0 | 1 | 2;
  /** The place of its series in the list, and its number there. */
  readonly series?: number;
  readonly episode?: number;
}

function pretendTitles(movies: number): readonly TitleSeed[] {
  const movie = (n: number, rest: Partial<TitleSeed> = {}): TitleSeed => ({
    type: 'Movie',
    name: `The ${FIRST[n % 10]} ${SECOND[Math.floor(n / 10) % 10]} ${n + 1}`,
    providers: { Tmdb: String(910_000 + n) },
    emby: 1,
    jellyfin: 1,
    ...rest,
  });
  const titles: TitleSeed[] = [
    movie(0),
    { ...movie(1), emby: 1, jellyfin: 0 }, // Not on Jellyfin: cannot be matched.
    movie(2, { jellyfin: 2 }), // Twice on Jellyfin: unclear.
    {
      type: 'Series',
      name: 'Lighthouse Hours',
      providers: { Tvdb: '920001' },
      emby: 1,
      jellyfin: 1,
    },
  ];
  for (let episode = 1; episode <= 6; episode++)
    titles.push({
      type: 'Episode',
      name: `Watch ${episode}`,
      providers: { Tvdb: String(921_000 + episode) },
      emby: 1,
      jellyfin: 1,
      series: 3,
      episode,
    });
  titles.push(movie(3, { emby: 0 }));
  for (let n = 4; n < movies; n++) titles.push(movie(n));
  return titles;
}

const LIBRARIES = {
  emby: { Movies: '/media/movies', TV: '/media/tv' },
  jellyfin: { Movies: '/library/movies', TV: '/library/tv' },
} as const;

function titlesOf(kind: MediaServer, seeds: readonly TitleSeed[]): MediaItem[] {
  const id = (index: number, copy = 0) =>
    kind === 'emby' ? String(index + 1) : pretendId('title', index, copy);
  const items: MediaItem[] = [];
  seeds.forEach((seed, index) => {
    for (let copy = 0; copy < seed[kind]; copy++) {
      const series = seed.series === undefined ? undefined : seeds[seed.series]!;
      const folder = series ? `${series.name}/Season 1/` : '';
      // Two copies lie where the folder pairs lead to neither.
      const place = seed.jellyfin === 2 && kind === 'jellyfin' ? `copy ${copy + 1}/` : '';
      items.push({
        Id: id(index, copy),
        Name: seed.name,
        Type: seed.type,
        ProviderIds: { ...seed.providers },
        Path:
          LIBRARIES[kind][seed.type === 'Movie' ? 'Movies' : 'TV'] +
          `/${place}${folder}${seed.name}${seed.type === 'Series' ? '' : '.mkv'}`,
        ...(seed.type === 'Series' ? {} : { RunTimeTicks: 54_000_000_000 }),
        ...(series
          ? {
              SeriesId: id(seed.series!),
              SeriesName: series.name,
              ParentIndexNumber: 1,
              IndexNumber: seed.episode!,
            }
          : {}),
      });
    }
  });
  return items;
}

// =============================================================================================
// One server
// =============================================================================================

export interface PretendAccount {
  readonly id: string;
  name: string;
  /** Null: nobody knows it, so nobody can sign in. */
  password_sha256: string | null;
  policy: JsonObject;
  configuration: JsonObject;
  layout: JsonObject;
  readonly marks: Map<string, MediaUserDataPatch>;
}
export interface PretendRequest {
  readonly method: string;
  /** With its question mark and what follows. */
  readonly path: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly body: unknown;
}
export interface PretendAnswer {
  readonly status: number;
  readonly body?: unknown;
  readonly headers?: Record<string, string>;
}
/** What a request asks for. Nothing has happened yet: `run` does it, at once and completely. */
export interface PretendCall {
  readonly call: PretendCallName;
  /** The account it is about: its ID, or the name when an account is made or signs in. */
  readonly target: string | null;
  readonly item: string | null;
  run(): PretendAnswer;
}
export const PRETEND_CALLS = [
  'public_info',
  'info',
  'folders',
  'accounts',
  'account',
  'make_account',
  'set_password',
  'set_policy',
  'set_configuration',
  'layout',
  'set_layout',
  'titles',
  'catalog',
  'marks',
  'set_marks',
  'marks_methods',
  'contract',
  'backups',
  'make_backup',
  'tasks',
  'keys',
  'sign_in',
  'me',
  'sign_out',
] as const;
export type PretendCallName = (typeof PRETEND_CALLS)[number];

const EMBY_CALLS: ReadonlySet<PretendCallName> = new Set([
  'public_info',
  'info',
  'folders',
  'accounts',
  'account',
  'set_policy',
]);
const MARK_FIELDS = {
  Played: 'boolean',
  IsFavorite: 'boolean',
  Likes: 'boolean',
  PlaybackPositionTicks: 'integer',
  PlayCount: 'integer',
  LastPlayedDate: 'string',
  Rating: 'number',
} as const;

const refused = (status: number): PretendAnswer => ({ status, body: {} });

export class PretendServer {
  /** Changing it is another server behind the same address. */
  id: string;
  readonly accounts = new Map<string, PretendAccount>();
  readonly keys = new Map<string, string>();
  readonly sessions = new Map<string, string>();
  readonly titles: MediaItem[];
  /** Whether Jellyfin promises to change single marks and leave the others. */
  safe_marks = true;
  /** What the server makes of what it is given, for example a field that it adds itself. */
  stored: (part: 'policy' | 'configuration' | 'layout', value: JsonObject) => JsonObject = (
    _part,
    value,
  ) => value;
  tasks: { Key: string; State: 'Idle' | 'Cancelling' | 'Running' }[] = [
    { Key: 'RefreshLibrary', State: 'Idle' },
  ];
  backups: JsonObject[] = [];
  private made = 0;
  /** Called for each backup that was made, before the answer. */
  onBackup: (manifest: JsonObject) => void = () => {};

  constructor(
    readonly kind: MediaServer,
    readonly url: string,
    key: string,
    titles: MediaItem[],
  ) {
    this.id = pretendId('server', kind);
    this.keys.set(key, 'Pretend key');
    this.titles = titles;
  }

  get key(): string {
    return [...this.keys.keys()][0] ?? '';
  }

  /** By ID or by name. */
  find(account: string): PretendAccount | undefined {
    return (
      this.accounts.get(account) ??
      [...this.accounts.values()].find((entry) => nameKey(entry.name) === nameKey(account))
    );
  }
  get(account: string): PretendAccount {
    const found = this.find(account);
    if (!found) throw new Error('No such account in the pretend world.');
    return found;
  }

  add(seed: AccountSeed, password: string | null = null): PretendAccount {
    const watched = this.titles.filter((title) => title.Type !== 'Series');
    // Never used twice, also when an account of this name was deleted.
    const id = pretendId(this.kind, 'account', seed.name, ++this.made);
    const account: PretendAccount = {
      id,
      name: seed.name,
      password_sha256: password === null ? null : sha256(password),
      policy: {
        IsAdministrator: seed.administrator === true,
        IsHidden: true,
        IsDisabled: seed.off === true,
        EnableRemoteAccess: true,
        EnableMediaPlayback: true,
        EnableContentDownloading: true,
        EnableAllFolders: true,
        EnabledFolders: [],
        BlockedMediaFolders: [],
        InvalidLoginAttemptCount: 0,
        ...(this.kind === 'jellyfin'
          ? {
              LoginAttemptsBeforeLockout: -1,
              MaxActiveSessions: 0,
              AuthenticationProviderId: 'Pretend.DefaultAuthenticationProvider',
              PasswordResetProviderId: 'Pretend.DefaultPasswordResetProvider',
              SyncPlayAccess: 'CreateAndJoinGroups',
            }
          : { SimultaneousStreamLimit: 0 }),
      },
      configuration: { PlayDefaultAudioTrack: true, DisplayMissingEpisodes: false },
      layout: { SortBy: 'SortName', SortOrder: 'Ascending', CustomPrefs: {} },
      marks: new Map(),
    };
    for (const title of watched.slice(0, seed.watched ?? 0))
      account.marks.set(title.Id, {
        Played: true,
        PlayCount: 1,
        LastPlayedDate: '2026-10-01T20:00:00.000Z',
      });
    for (const title of this.titles.slice(0, seed.favourites ?? 0))
      account.marks.set(title.Id, { ...account.marks.get(title.Id), IsFavorite: true });
    this.accounts.set(id, account);
    return account;
  }

  /** What this server would do with a request, or null if it has no such address. */
  recognise(request: PretendRequest): PretendCall | null {
    const url = new URL(request.path, 'http://pretend.test');
    const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    const [first, second, third] = parts;
    const query = url.searchParams;
    const body = isObject(request.body) ? request.body : {};
    const route = `${request.method} ${first}/${parts.length > 1 ? second : ''}`;
    const call = (
      name: PretendCallName,
      access: 'open' | 'session' | 'key',
      run: () => PretendAnswer,
      target: string | null = null,
      item: string | null = null,
    ): PretendCall | null =>
      this.kind === 'emby' && !EMBY_CALLS.has(name)
        ? null
        : {
            call: name,
            target,
            item,
            run: () => this.denied(request, access) ?? run(),
          };
    /** For an account that is there. */
    const about = (id: string, run: (account: PretendAccount) => PretendAnswer) => () => {
      const account = this.accounts.get(id.replaceAll('-', '').toLowerCase());
      return account ? run(account) : refused(404);
    };

    if (parts.length === 2) {
      switch (route) {
        case 'GET System/Info':
          return call('info', 'key', () => ({ status: 200, body: this.info() }));
        case 'GET Library/VirtualFolders':
          return call('folders', 'key', () => ({ status: 200, body: this.folders() }));
        case 'GET Users/Me':
          return call('me', 'session', () => {
            const account = this.accounts.get(this.sessions.get(this.token(request)) ?? '');
            return account ? { status: 200, body: this.user(account) } : refused(401);
          });
        case 'POST Users/New': {
          const name = typeof body.Name === 'string' ? body.Name : '';
          return call('make_account', 'key', () => this.make(name, body.Password), name);
        }
        case 'POST Users/AuthenticateByName': {
          const name = typeof body.Username === 'string' ? body.Username : '';
          return call('sign_in', 'open', () => this.signIn(name, body.Pw), name);
        }
        case 'POST Sessions/Logout':
          return call('sign_out', 'session', () => {
            this.sessions.delete(this.token(request));
            return { status: 204 };
          });
        case 'GET Auth/Keys':
          return call('keys', 'key', () => ({
            status: 200,
            body: {
              Items: [...this.keys].map(([AccessToken, AppName]) => ({ AccessToken, AppName })),
            },
          }));
        case 'GET api-docs/openapi.json':
          return call('contract', 'open', () => ({
            status: 200,
            body: marksContract(this.safe_marks),
          }));
        case 'POST Backup/Create':
          return call('make_backup', 'key', () => ({ status: 200, body: this.backUp(body) }));
        case 'GET DisplayPreferences/usersettings': {
          const id = query.get('userId') ?? '';
          const get = about(id, (account) => ({
            status: 200,
            body: { Id: pretendId('layout', id), ...account.layout, Client: query.get('client') },
          }));
          return call('layout', 'key', get, id);
        }
        case 'POST DisplayPreferences/usersettings': {
          const id = query.get('userId') ?? '';
          const set = about(id, (account) => {
            const { Id: _id, Client: _client, ...layout } = body;
            account.layout = this.stored('layout', structuredClone(layout));
            return { status: 204 };
          });
          return call('set_layout', 'key', set, id);
        }
      }
      if (first === 'Users' && request.method === 'GET' && second)
        return call(
          'account',
          'key',
          about(second, (account) => ({ status: 200, body: this.user(account) })),
          second,
        );
    }
    if (parts.length === 1 && request.method === 'GET') {
      if (first === 'Users')
        return call('accounts', 'key', () => ({
          status: 200,
          body: [...this.accounts.values()].map((account) => this.user(account)),
        }));
      if (first === 'Items')
        return call('catalog', 'key', () => {
          const types = new Set((query.get('IncludeItemTypes') ?? '').split(','));
          const start = Number(query.get('StartIndex') ?? 0);
          const items = this.titles.filter((title) => types.has(title.Type!));
          return {
            status: 200,
            body: { Items: items.slice(start, start + Number(query.get('Limit') ?? 100)) },
          };
        });
      if (first === 'Backup')
        return call('backups', 'key', () => ({ status: 200, body: this.backups }));
      if (first === 'ScheduledTasks')
        return call('tasks', 'key', () => ({ status: 200, body: this.tasks }));
    }
    if (parts.length === 3) {
      if (request.method === 'GET' && url.pathname === '/System/Info/Public')
        return call('public_info', 'open', () => ({ status: 200, body: this.info() }));
      if (request.method === 'POST' && first === 'Users') {
        if (third === 'Policy')
          return call(
            'set_policy',
            'key',
            about(second!, (account) => this.setPolicy(account, body)),
            second,
          );
        if (third === 'Configuration')
          return call(
            'set_configuration',
            'key',
            about(second!, (account) => {
              account.configuration = this.stored('configuration', structuredClone(body));
              return { status: 204 };
            }),
            second,
          );
        if (third === 'Password')
          return call(
            'set_password',
            'key',
            about(second!, (account) => {
              if (typeof body.NewPw !== 'string') return refused(400);
              account.password_sha256 = sha256(body.NewPw);
              return { status: 204 };
            }),
            second,
          );
      }
      // Only with the IDs that are asked for. A list of everything somebody watched is no call here.
      if (first === 'Users' && third === 'Items' && request.method === 'GET' && query.has('Ids'))
        return call(
          'titles',
          'key',
          about(second!, (account) => {
            const ids = new Set(query.get('Ids')!.split(','));
            const items = this.titles.filter(
              (title) => ids.has(title.Id) && this.mayUse(account, title),
            );
            return {
              status: 200,
              body: {
                Items: items.map((title) => ({ ...title, UserData: this.marks(account, title) })),
              },
            };
          }),
          second,
        );
      if (first === 'UserItems' && third === 'UserData') {
        const id = query.get('userId') ?? '';
        const title = this.titles.find(({ Id }) => Id === second);
        const on = (run: (account: PretendAccount, title: MediaItem) => PretendAnswer) =>
          about(id, (account) =>
            title && this.mayUse(account, title) ? run(account, title) : refused(404),
          );
        if (request.method === 'GET')
          return call(
            'marks',
            'key',
            on((account, title) => ({ status: 200, body: this.marks(account, title) })),
            id,
            second,
          );
        if (request.method === 'OPTIONS')
          return call(
            'marks_methods',
            'open',
            () => ({ status: 405, headers: { Allow: 'GET, POST' } }),
            id,
            second,
          );
        if (request.method === 'POST')
          return call(
            'set_marks',
            'key',
            on((account, title) => {
              // Only what is sent changes. A field that is absent or null stays as it was.
              const sent = Object.keys(MARK_FIELDS).filter((field) => body[field] != null);
              account.marks.set(title.Id, {
                ...account.marks.get(title.Id),
                ...Object.fromEntries(sent.map((field) => [field, body[field]])),
              });
              return { status: 200, body: this.marks(account, title) };
            }),
            id,
            second,
          );
      }
    }
    return null;
  }

  private token(request: PretendRequest): string {
    if (this.kind === 'emby') return request.headers['x-emby-token'] ?? '';
    const quoted = /Token="((?:[^"\\]|\\.)*)"/.exec(request.headers.authorization ?? '')?.[1];
    return quoted?.replace(/\\(.)/g, '$1') ?? '';
  }

  private denied(
    request: PretendRequest,
    access: 'open' | 'session' | 'key',
  ): PretendAnswer | null {
    if (access === 'open') return null;
    const token = this.token(request);
    if (access === 'key' && this.keys.has(token)) return null;
    const account = this.accounts.get(this.sessions.get(token) ?? '');
    if (!account) return refused(401);
    if (account.policy.IsDisabled === true) {
      this.endSessions(account); // Turned off by somebody else, past `setPolicy`.
      return refused(401);
    }
    return access === 'session' || account.policy.IsAdministrator === true ? null : refused(403);
  }

  private info(): JsonObject {
    return this.kind === 'emby'
      ? { Id: this.id, ServerName: 'Pretend Emby', Version: '4.10.1.0' }
      : {
          Id: this.id,
          ServerName: 'Pretend Jellyfin',
          Version: '12.5.1',
          ProductName: 'Jellyfin Server',
        };
  }

  folders() {
    return Object.entries(LIBRARIES[this.kind]).map(([Name, path]) => ({
      Name,
      CollectionType: Name === 'TV' ? 'tvshows' : 'movies',
      ItemId: pretendId(this.kind, 'library', Name),
      Locations: [path],
    }));
  }

  private user(account: PretendAccount): MediaUser {
    return {
      Id: account.id,
      Name: account.name,
      ServerId: this.id,
      Policy: structuredClone(account.policy),
      Configuration: structuredClone(account.configuration),
    };
  }

  private mayUse(account: PretendAccount, title: MediaItem): boolean {
    const library = this.folders().find((folder) => title.Path!.startsWith(folder.Locations[0]!));
    const has = (list: unknown) => Array.isArray(list) && list.includes(library?.ItemId);
    const { policy } = account;
    if (Array.isArray(policy.BlockedMediaFolders) && policy.BlockedMediaFolders.length)
      return !has(policy.BlockedMediaFolders);
    return policy.EnableAllFolders === true || has(policy.EnabledFolders);
  }

  private marks(account: PretendAccount, title: MediaItem): MediaUserDataPatch {
    return {
      PlaybackPositionTicks: 0,
      PlayCount: 0,
      IsFavorite: false,
      Played: false,
      ...account.marks.get(title.Id),
      ItemId: title.Id,
    };
  }

  private make(name: string, password: unknown): PretendAnswer {
    // The rule and the answer for a name that is taken or not allowed: a 400, not a conflict.
    if (!/^(?!\s)[\p{L}\p{N}_ \-'.@+]+(?<!\s)$/u.test(name)) return refused(400);
    if ([...this.accounts.values()].some((other) => nameKey(other.name) === nameKey(name)))
      return refused(400);
    const account = this.add({ name }, typeof password === 'string' ? password : null);
    return { status: 200, body: this.user(account) };
  }

  private setPolicy(account: PretendAccount, body: JsonObject): PretendAnswer {
    if (this.kind === 'jellyfin') {
      const given = (field: string) => typeof body[field] === 'string' && body[field] !== '';
      if (typeof body.IsAdministrator !== 'boolean') return refused(400);
      // BELIEVED, not verified against a real server: from here on.
      if (!given('AuthenticationProviderId') || !given('PasswordResetProviderId'))
        return refused(400);
      if (account.policy.IsAdministrator === true) {
        const others = [...this.accounts.values()].filter(
          ({ id, policy }) =>
            id !== account.id && policy.IsAdministrator === true && policy.IsDisabled !== true,
        );
        // No administrator can be turned off, and the last one keeps the right.
        if (body.IsDisabled === true || (!body.IsAdministrator && !others.length))
          return refused(403);
      }
      if (body.IsDisabled === true) this.endSessions(account);
    }
    account.policy = {
      ...this.stored('policy', structuredClone(body)),
      // The server counts this itself.
      InvalidLoginAttemptCount: account.policy.InvalidLoginAttemptCount,
    };
    return { status: 204 };
  }

  private endSessions(account: PretendAccount): void {
    for (const [token, id] of this.sessions) if (id === account.id) this.sessions.delete(token);
  }

  private signIn(name: string, password: unknown): PretendAnswer {
    const account = this.find(name);
    if (!account) return refused(401);
    if (account.policy.IsDisabled === true) return refused(403);
    if (typeof password !== 'string' || account.password_sha256 !== sha256(password)) {
      account.policy.InvalidLoginAttemptCount =
        Number(account.policy.InvalidLoginAttemptCount ?? 0) + 1;
      return refused(401);
    }
    account.policy.InvalidLoginAttemptCount = 0;
    const AccessToken = randomUUID().replaceAll('-', '');
    this.sessions.set(AccessToken, account.id);
    return { status: 200, body: { ServerId: this.id, User: this.user(account), AccessToken } };
  }

  /** Adds a backup as the server itself makes it. `at` is only given by a test. */
  backUp(options: JsonObject, at = Date.now()): JsonObject {
    // The name has seconds only, and two backups never share one.
    const names = new Set(this.backups.map((backup) => backup.Path));
    let time = at;
    const path = () =>
      `/config/data/backups/jellyfin-backup-${new Date(time).toISOString().replace(/\D/g, '').slice(0, 14)}.zip`;
    while (names.has(path())) time += 1000;
    const manifest: JsonObject = {
      Path: path(),
      DateCreated: new Date(time).toISOString(),
      ServerVersion: '12.5.1',
      BackupEngineVersion: '0.2.0',
      Options: {
        Database: options.Database !== false,
        Metadata: options.Metadata === true,
        Trickplay: options.Trickplay === true,
        Subtitles: options.Subtitles === true,
      },
    };
    this.backups = [...this.backups, manifest];
    this.onBackup(manifest);
    return manifest;
  }
}

/** The part of Jellyfin's description of itself that says whether single marks can be changed. */
function marksContract(safe: boolean): JsonObject {
  const operation = (operationId: string) => ({
    operationId,
    parameters: [
      { name: 'itemId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
      { name: 'userId', in: 'query', schema: { type: 'string', format: 'uuid' } },
    ],
  });
  const content = (name: string) => ({
    content: { 'application/json': { schema: { $ref: `#/components/schemas/${name}` } } },
  });
  const fields = (nullable: boolean) =>
    Object.fromEntries(
      Object.entries(MARK_FIELDS).map(([name, type]) => [
        name,
        nullable ? { type, nullable: true } : { type },
      ]),
    );
  return {
    openapi: '3.0.4',
    paths: {
      '/UserItems/{itemId}/UserData': {
        get: { ...operation('GetItemUserData'), responses: { 200: content('UserItemDataDto') } },
        post: {
          ...operation('UpdateItemUserData'),
          requestBody: content('UpdateUserItemDataDto'),
          responses: { 200: content('UserItemDataDto') },
        },
      },
    },
    components: {
      schemas: {
        UserItemDataDto: { type: 'object', properties: fields(false) },
        // Not nullable: what is left out would be cleared.
        UpdateUserItemDataDto: { type: 'object', properties: fields(safe) },
      },
    },
  };
}

// =============================================================================================
// Both servers, and how demo mode reaches them
// =============================================================================================

export interface DemoOptions {
  /** Members besides the cases. */
  readonly people?: number;
  readonly movies?: number;
  readonly admin?: { readonly username: string; readonly password: string };
  readonly keys?: { readonly emby: string; readonly jellyfin: string };
  readonly urls?: { readonly emby: string; readonly jellyfin: string };
}

export class DemoServers {
  readonly people: readonly PretendPerson[];
  readonly emby: PretendServer;
  readonly jellyfin: PretendServer;
  readonly admin: { readonly username: string; readonly password: string };
  readonly template_id: string;
  readonly folders: readonly FolderPair[] = [
    { source: LIBRARIES.emby.Movies, target: LIBRARIES.jellyfin.Movies },
    { source: LIBRARIES.emby.TV, target: LIBRARIES.jellyfin.TV },
  ];

  constructor(options: DemoOptions = {}) {
    this.people = pretendPeople(options.people ?? 40);
    this.admin = options.admin ?? { username: 'admin', password: 'demo-jellyport' };
    const seeds = pretendTitles(options.movies ?? 240);
    const server = (kind: MediaServer) =>
      new PretendServer(
        kind,
        options.urls?.[kind] ?? `http://${kind}.demo.test`,
        options.keys?.[kind] ?? `demo-${kind}-key`,
        titlesOf(kind, seeds),
      );
    this.emby = server('emby');
    this.jellyfin = server('jellyfin');
    this.emby.add({ name: 'Harbour Master', administrator: true, watched: 3 });
    this.jellyfin.add({ name: this.admin.username, administrator: true }, this.admin.password);
    const template = this.jellyfin.add({ name: 'Member template' });
    Object.assign(template.policy, { EnableContentDownloading: false, MaxActiveSessions: 2 });
    template.configuration = { PlayDefaultAudioTrack: false, DisplayMissingEpisodes: true };
    template.layout = {
      SortBy: 'SortName',
      SortOrder: 'Ascending',
      CustomPrefs: { homesection0: 'smalllibrarytiles', homesection1: 'resume' },
    };
    this.template_id = template.id;
    for (const { emby, jellyfin } of this.people) {
      for (const seed of emby) this.emby.add(seed);
      for (const seed of jellyfin) this.jellyfin.add(seed);
    }
  }

  /** Answers the two pretend addresses and refuses every other one. Nothing goes over a network. */
  readonly transport: FetchTransport = async (address, init) => {
    const url = new URL(address);
    const server = [this.emby, this.jellyfin].find(
      ({ url: own }) => new URL(own).host === url.host,
    );
    if (!server) throw new TypeError('The demo reaches only its own pretend servers.');
    const { status, body, headers } =
      server
        .recognise({
          method: init.method ?? 'GET',
          path: url.pathname + url.search,
          headers: Object.fromEntries(new Headers(init.headers)),
          body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
        })
        ?.run() ?? refused(404);
    return new Response(status === 204 || body === undefined ? null : JSON.stringify(body), {
      status,
      headers: {
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...headers,
      },
    });
  };

  /** For `createApp`. `MediaClient` itself is not used: only the gate may import it (decision J). */
  readonly factory: ClientFactory = (url, key, kind = 'jellyfin') =>
    new DemoClient(this, url, key, kind);

  /** The real sign-in client, against the pretend Jellyfin. */
  readonly authentication: JellyfinAuthentication = new JellyfinAuthClient({
    transport: (url, init) => this.transport(url, init),
  });

  private nights = 0;
  private night: {
    readonly made_at: number;
    readonly fingerprints: { readonly history: string; readonly items: string };
    readonly history: ReadonlyMap<string, readonly MediaItem[]>;
  } | null = null;
  private readonly known: string[] = [];

  /** A night has passed: both files are made anew from what is on the servers now. */
  nextNight(at = Date.now()): void {
    this.nights++;
    const fingerprints = {
      history: sha256(`history ${this.nights}`),
      items: sha256(`items ${this.nights}`),
    };
    this.known.push(fingerprints.history);
    const history = [...this.emby.accounts.values()].map(
      (account) => [account.id, watchedOnEmby(this.emby, account)] as const,
    );
    this.night = { made_at: at, fingerprints, history: new Map(history) };
  }

  /**
   * What the helper would have read from the two nightly files. It has no helper and no files.
   * DECISION: the typed IDs are given by the caller, because the design lets only the backup classes
   * and the gate make them. The files are never older than a day.
   */
  saved(ids: { readonly history: FileId; readonly items: FileId }) {
    if (!this.night || Date.now() - this.night.made_at > 24 * 3600_000) this.nextNight();
    const { made_at, fingerprints, history } = this.night!;
    const at = new Date(made_at).toISOString();
    const file = (which: 'history' | 'items') =>
      ({
        ready: true,
        id: ids[which],
        fingerprint: fingerprints[which],
        made_at: at,
        import_began_at: at,
      }) as const;
    const ready: FilesReady = {
      history: file('history'),
      known_history: [...this.known],
      items: file('items'),
    };
    return {
      ready,
      /** Null when the account is not in the file. */
      history(from: CopySource): EmbyHistory | null {
        const entries = history.get(from.account_id);
        return entries ? { file: ids.history, made_at: at, from, entries } : null;
      },
      items: (server_id: ServerId<'jellyfin'>): JellyfinItems => ({
        file: ids.items,
        made_at: at,
        server_id,
        items: withSeriesIds(this.jellyfin.titles),
      }),
    };
  }
}

function withSeriesIds(titles: readonly MediaItem[]): MediaItem[] {
  const series = new Map(titles.map((title) => [title.Id, title.ProviderIds]));
  return titles.map((title) => {
    const SeriesProviderIds = title.SeriesId ? series.get(title.SeriesId) : undefined;
    return structuredClone(SeriesProviderIds ? { ...title, SeriesProviderIds } : title);
  });
}

/** One account's watched titles and favourites, as `readSnapshotHistory` gives them for a copy. */
function watchedOnEmby(emby: PretendServer, account: PretendAccount): MediaItem[] {
  return withSeriesIds(emby.titles).flatMap(({ RunTimeTicks: _length, ...title }) => {
    const marks = account.marks.get(title.Id);
    const Played = marks?.Played === true && title.Type !== 'Series';
    const IsFavorite = marks?.IsFavorite === true;
    return Played || IsFavorite
      ? [{ ...title, UserData: { Played, IsFavorite } } as MediaItem]
      : [];
  });
}

const withoutItemId = (value: unknown): MediaUserDataPatch => {
  const { ItemId: _id, ...marks } = value as MediaUserDataPatch;
  return marks;
};

/** The calls the new app makes, in process. What it never calls is refused, not pretended. */
class DemoClient implements MediaAPI {
  private closed = false;
  constructor(
    private readonly servers: DemoServers,
    private readonly url: string,
    private readonly key: string,
    private readonly kind: MediaServer,
  ) {}

  private async ask(method: string, path: string, body?: unknown): Promise<unknown> {
    if (this.closed) throw new MediaError('The demo client is closed.');
    const response = await this.servers
      .transport(this.url.replace(/\/+$/, '') + '/' + path, {
        method,
        headers:
          this.kind === 'emby'
            ? { 'X-Emby-Token': this.key }
            : { Authorization: `MediaBrowser Token="${this.key.replace(/["\\]/g, '\\$&')}"` },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
      .catch(() => {
        throw new MediaError('The demo server cannot be reached.');
      });
    if (!response.ok) throw new MediaError('The demo server refused.', response.status);
    const text = await response.text();
    return text ? JSON.parse(text) : null;
  }
  private async never(): Promise<never> {
    throw new MediaError('Not part of the demo.');
  }

  async close() {
    this.closed = true;
  }
  systemInfo = () => this.ask('GET', 'System/Info') as Promise<JsonObject>;
  libraryFolders = () => this.ask('GET', 'Library/VirtualFolders');
  users = () => this.ask('GET', 'Users') as Promise<MediaUser[]>;
  user = (id: string) => this.ask('GET', `Users/${encodeURIComponent(id)}`) as Promise<MediaUser>;
  createUser = (Name: string, Password: string) =>
    this.ask('POST', 'Users/New', { Name, Password }) as Promise<MediaUser>;
  verifyCreatedAccount = (server_id: string, id: string, name: string, password: string) =>
    new JellyfinAuthClient({ transport: this.servers.transport }).verifyCreatedAccount(
      this.url,
      server_id,
      id,
      name,
      password,
    );
  async setPassword(id: string, NewPw: string) {
    await this.ask('POST', `Users/${encodeURIComponent(id)}/Password`, { NewPw });
  }
  async setPolicy(id: string, policy: JsonObject) {
    await this.ask('POST', `Users/${encodeURIComponent(id)}/Policy`, policy);
  }
  async setConfiguration(id: string, configuration: JsonObject) {
    await this.ask('POST', `Users/${encodeURIComponent(id)}/Configuration`, configuration);
  }
  private layout = (id: string) =>
    `DisplayPreferences/usersettings?${new URLSearchParams({ userId: id, client: 'emby' })}`;
  displayPreferences = (id: string) => this.ask('GET', this.layout(id)) as Promise<JsonObject>;
  async setDisplayPreferences(id: string, layout: JsonObject) {
    await this.ask('POST', this.layout(id), layout);
  }
  private marks = (id: string, item: string) =>
    `UserItems/${encodeURIComponent(item)}/UserData?${new URLSearchParams({ userId: id })}`;
  async userData(id: string, item: string) {
    return withoutItemId(await this.ask('GET', this.marks(id, item)));
  }
  async updateUserData(id: string, item: string, patch: MediaUserDataPatch) {
    if (!this.servers.jellyfin.safe_marks) await this.never();
    await this.ask('POST', this.marks(id, item), patch);
  }
  async destinationItems(id: string, candidates: MediaItem[]) {
    if (!candidates.length) return [];
    const query = new URLSearchParams({ Ids: candidates.map((item) => item.Id).join(',') });
    const path = `Users/${encodeURIComponent(id)}/Items?${query}`;
    const { Items } = (await this.ask('GET', path)) as { Items: MediaItem[] };
    const known = new Map(candidates.map((item) => [item.Id, item.SeriesProviderIds]));
    return Items.map((item) => {
      const SeriesProviderIds = known.get(item.Id);
      const UserData = withoutItemId(item.UserData);
      return { ...item, UserData, ...(SeriesProviderIds ? { SeriesProviderIds } : {}) };
    });
  }
  migrationCapabilities = async () => ({
    userData: this.servers.jellyfin.safe_marks,
    privatePlaylists: false,
  });
  jellyfinBackups = async () => parseJellyfinBackups(await this.ask('GET', 'Backup'));
  createJellyfinBackup = async () =>
    parseJellyfinBackupManifest(await this.ask('POST', 'Backup/Create', { Database: true }));
  jellyfinBackupTasks = async () =>
    parseJellyfinBackupTasks(await this.ask('GET', 'ScheduledTasks'));
  items = () => this.never();
  markPlayed = () => this.never();
}
