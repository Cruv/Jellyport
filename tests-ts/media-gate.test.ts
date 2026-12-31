import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  GateRefused,
  Login,
  MarksToAdd,
  MediaGate,
  NameFree,
  PlannedSwitch,
  Result,
  SettingValues,
  StepRef,
  StepTargets,
  Target,
  TransferClient,
  TransferReader,
} from '../server/contracts.js';
import type {
  MediaServer,
  Secret,
  ServerAccountId,
  ServerId,
  StepAction,
} from '../server/http/answers.js';
import {
  createMediaGate,
  MarkRefusedError,
  StepSentTwiceError,
  type MediaGateOptions,
} from '../server/media-gate.js';
import { MediaError } from '../server/errors.js';
import { MediaWorkload } from '../server/media-workload.js';
import {
  CatalogChangedError,
  MediaClient,
  type ClientFactory,
  type MediaAPI,
  type MediaItem,
} from '../server/media.js';
import { migrateItemState, migrationDetails } from '../server/migration.js';
import {
  startMediaServer,
  type Fault,
  type StandIn,
  type StandInRequest,
  type StandInUser,
} from './fixtures/media-stand-in.js';

let jellyfin: StandIn;
let emby: StandIn;
let gate: MediaGate;
let template: StandInUser;
let now: number;
let connected: Record<MediaServer, boolean>;
let template_id: string | null;
let recorded: Login | null;
/**
 * How long a gate waits for an answer. No case waits that long: where it matters, its end is made to
 * come. A number that nothing else uses, so that a timer can be known by it.
 */
const PATIENCE_MS = 29_000;
/** Nothing here is about a slow Emby, which would also stop the reads of every later case. */
const workload = new MediaWorkload({ slowMs: PATIENCE_MS, maxReadMs: PATIENCE_MS });
const opened: MediaGate[] = [];

const secret = (value: string) => value as Secret;
const PASSWORD = secret('invented-password-for-tests');
const NAME = 'river';

/** The records as far as the gate reads them. */
const records: MediaGateOptions['records'] = {
  setting: ((name: MediaServer) => {
    const server = name === 'emby' ? emby : jellyfin;
    return {
      state: connected[name] ? 'connected' : 'not_connected',
      url: server.url,
      key: 'invented-key',
      server_id: linkedIds[name],
      ...(name === 'jellyfin' && { key_name: null, public_url: null, template_id }),
    };
  }) as never,
  stepLogin: () => recorded,
};
let linkedIds: Record<MediaServer, string>;

function makeGate(options: Partial<MediaGateOptions> = {}): MediaGate {
  const made = createMediaGate({
    records,
    observe_only: false,
    workload,
    client_factory: null,
    now: () => now,
    timeout_ms: PATIENCE_MS,
    ...options,
  });
  opened.push(made);
  return made;
}

/** THE ONE FORGED PROOF: in the app only `RecordsChange.markSent` makes a `StepRef`. */
function committed<A extends StepAction>(
  action: A,
  target: StepTargets[A],
  attempt = 1,
): StepRef<A> {
  return { work_id: 7, n: 1, attempt, action, target } as unknown as StepRef<A>;
}

const targetOf = <S extends MediaServer>(server: S, user: StandInUser): Target<S> =>
  ({
    server,
    server_id: linkedIds[server],
    account_id: user.Id,
    name: user.Name,
  }) as unknown as Target<S>;

const makeTarget = (name = NAME): StepTargets['make_account'] => ({
  server: 'jellyfin',
  server_id: linkedIds.jellyfin as ServerId<'jellyfin'>,
  slot: 1,
  name,
});

function value<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(`refused: ${result.refusal.code}`);
  return result.value;
}
const planned = async (target: Target, on: boolean, from = gate) =>
  value(await from.planSwitch(target, on)) as PlannedSwitch;
/** The clock starts here, and most steps count as sent then. */
const SENT = '2026-10-01T12:00:00.000Z';
const minutes = (count: number) => void (now = Date.parse(SENT) + count * 60_000);
const no_effect = { state: 'not_done', refusal: { code: 'no_effect', facts: {} } };
const result_unknown = { state: 'unknown', refusal: { code: 'result_unknown', facts: {} } };
const changed = (is_on: boolean | null) => ({
  code: 'changed',
  facts: { seen: null, account: null, is_on },
});

beforeEach(async () => {
  [jellyfin, emby] = await Promise.all([startMediaServer('jellyfin'), startMediaServer('emby')]);
  linkedIds = { jellyfin: jellyfin.server_id, emby: emby.server_id };
  connected = { jellyfin: true, emby: true };
  now = Date.parse(SENT);
  jellyfin.add('keeper', { Policy: { IsAdministrator: true } });
  emby.add('keeper', { Policy: { IsAdministrator: true } });
  template = jellyfin.add('pattern', {
    Policy: {
      EnableAllFolders: false,
      EnabledFolders: ['films'],
      LoginAttemptsBeforeLockout: 5,
      InvalidLoginAttemptCount: 2,
      FailedLoginAttempts: 2,
      AccessSchedules: [{ Id: 3, UserId: 'x', DayOfWeek: 'Everyday', StartHour: 6, EndHour: 22 }],
    },
    Configuration: { PlayDefaultAudioTrack: false, SubtitleMode: 'Smart', OrderedViews: ['films'] },
  });
  jellyfin.layouts.set(template.Id, {
    ShowBackdrop: false,
    ShowSidebar: null,
    CustomPrefs: {
      homesection0: 'resume',
      homesection1: '',
      tvhome: null,
      'landing-films': 'movies',
      useEpisodeImagesInNextUpAndResume: 'true',
      chromecastVersion: 'private-to-one-device',
    },
  });
  template_id = template.Id;
  recorded = { name: NAME, password: PASSWORD };
  gate = makeGate();
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const made of opened.splice(0)) made.close();
  await Promise.all([jellyfin.close(), emby.close()]);
});

/** Each way in which an account is not the one that was meant, or must not be touched. */
const NOT_WRITABLE: [string, (server: StandIn, user: StandInUser) => void, string][] = [
  [
    'an administrator',
    (_, user) => void (user.Policy!.IsAdministrator = true),
    'protected_account',
  ],
  [
    'without the administrator flag',
    (_, user) => void delete user.Policy!.IsAdministrator,
    'protected_account',
  ],
  [
    'without the on/off flag',
    (_, user) => void delete user.Policy!.IsDisabled,
    'protected_account',
  ],
  ['without permissions', (_, user) => void delete user.Policy, 'protected_account'],
  ['renamed', (_, user) => void (user.Name = 'somebody else'), 'changed'],
  ['renamed in letter case only', (_, user) => void (user.Name = NAME.toUpperCase()), 'changed'],
  ['gone', (server, user) => void server.users.delete(user.Id), 'account_missing'],
  [
    'replaced by another account with its name',
    (server, user) => {
      server.users.delete(user.Id);
      server.add(user.Name);
    },
    'account_missing',
  ],
  [
    'on another server at the same address',
    (server) => void (server.server_id = 'other-server'),
    'wrong_server',
  ],
];

describe('reading', () => {
  it('reads a whole list with what each account is', async () => {
    const river = jellyfin.add(NAME, { Policy: { IsDisabled: true } });
    const unclear = jellyfin.add('unclear', { Policy: undefined });
    const list = await gate.accounts('jellyfin');
    expect(list).toMatchObject({
      whole: true,
      server: 'jellyfin',
      server_id: jellyfin.server_id,
      read_at: '2026-10-01T12:00:00.000Z',
    });
    if (!list.whole) throw new Error('not whole');
    const by = Object.fromEntries(list.accounts.map((account) => [account.name, account]));
    expect(by.keeper).toMatchObject({ protected: true, is_on: true, usable_as_template: false });
    expect(by.pattern).toMatchObject({ protected: true, is_on: true, usable_as_template: true });
    expect(by[NAME]).toEqual({
      account_id: river.Id,
      name: NAME,
      is_on: false,
      protected: false,
      usable_as_template: false,
    });
    // No flag is neither on nor off.
    expect(by.unclear).toEqual({
      account_id: unclear.Id,
      name: 'unclear',
      is_on: null,
      protected: true,
      usable_as_template: false,
    });
    expect(jellyfin.writes()).toEqual([]);
  });

  it.each([
    ['another server', () => void (jellyfin.server_id = 'other'), 'wrong_server'],
    ['nobody on it', () => jellyfin.users.clear(), 'unexpected'],
    ['a refused key', () => void (jellyfin.before = () => 401), 'media_refused'],
    ['a broken server', () => void (jellyfin.before = () => 500), 'media_offline'],
    ['no answer', () => void (jellyfin.before = () => 'lost'), 'media_offline'],
    ['no connection set up', () => void (connected.jellyfin = false), 'not_connected'],
    [
      'an account named twice',
      () => void (jellyfin.show = (user) => ({ ...user, Id: 'the-same' })),
      'unexpected',
    ],
    [
      'accounts of another server',
      // The server changes between the two requests.
      () =>
        void (jellyfin.before = ({ path }) => {
          if (path === '/Users') jellyfin.server_id = 'other';
        }),
      'wrong_server',
    ],
  ])('holds no accounts in a list from %s', async (_name, arrange, code) => {
    arrange();
    const list = await gate.accounts('jellyfin');
    expect(list).toMatchObject({ whole: false, refusal: { code } });
    expect(list).not.toHaveProperty('accounts');
  });

  it('reads one account, and says so when it is not the one that was meant', async () => {
    const user = emby.add(NAME);
    const target = targetOf('emby', user);
    expect(await gate.account(target)).toEqual({
      ok: true,
      value: {
        account_id: user.Id,
        name: NAME,
        is_on: true,
        protected: false,
        usable_as_template: false,
      },
    });
    user.Name = 'renamed';
    expect(await gate.account(target)).toEqual({ ok: false, refusal: changed(true) });
    emby.users.delete(user.Id);
    expect(await gate.account(target)).toMatchObject({ refusal: { code: 'account_missing' } });
  });

  it('reads the ID behind an address that is not saved yet, and both folder lists', async () => {
    connected.jellyfin = false;
    expect(await gate.identify('jellyfin', jellyfin.url, secret('new-key'))).toEqual({
      ok: true,
      value: jellyfin.server_id,
    });
    expect(await gate.identify('jellyfin', 'not an address', secret('new-key'))).toMatchObject({
      refusal: { code: 'unexpected' },
    });
    expect(await gate.folders()).toMatchObject({ refusal: { code: 'not_connected' } });
    connected.jellyfin = true;
    expect(value(await gate.folders())).toMatchObject({
      emby: [{ Locations: ['/emby/films'] }],
      jellyfin: [{ Locations: ['/jellyfin/films'] }],
    });
  });

  describe.each(['emby', 'jellyfin'] as const)('a saved key and the address of %s', (kind) => {
    const KEY = 'invented-saved-key';
    const server = () => (kind === 'emby' ? emby : jellyfin);
    const identify = (expected?: string | null, from = gate) =>
      from.identify(kind, server().url, secret(KEY), expected as ServerId | null | undefined);
    const paths = () => server().requests.map(({ method, path }) => `${method} ${path}`);
    /** Whether anything of a request, its address and headers included, holds the key. */
    const keyed = () => server().requests.map((request) => JSON.stringify(request).includes(KEY));
    const PUBLIC = 'GET /System/Info/Public';
    const wrong_server = {
      ok: false,
      refusal: { code: 'wrong_server', facts: { server: kind } },
    };

    it('another server gets one request, without the key', async () => {
      expect(await identify('the-saved-server')).toEqual(wrong_server);
      expect(paths()).toEqual([PUBLIC]);
      expect(keyed()).toEqual([false]);
      const [{ headers, url }] = server().requests as [StandInRequest];
      expect(url).toBe('/System/Info/Public');
      expect(
        Object.keys(headers).filter((name) => /auth|token|cookie|key|emby/.test(name)),
      ).toEqual([]);
    });

    it.each([false, true])('its own server gets the key second, observe-only %s', async (only) => {
      const from = makeGate({ observe_only: only });
      expect(await identify(server().server_id, from)).toEqual({
        ok: true,
        value: server().server_id,
      });
      expect(paths()).toEqual([PUBLIC, 'GET /System/Info']);
      expect(keyed()).toEqual([false, true]);
    });

    it.each([
      ['no answer', () => 'lost', 'media_offline'],
      ['a 500', () => 500, 'media_offline'],
      ['a 404', () => 404, 'unexpected'],
      ['a redirect', () => 302, 'unexpected'],
      ['a 401', () => 401, 'unexpected'],
      ['no ID', () => void (server().public_info = { ProductName: 'x' }), 'unexpected'],
      ['an empty ID', () => void (server().public_info = { Id: ' ' }), 'unexpected'],
      ['an ID that is no text', () => void (server().public_info = { Id: 7 }), 'unexpected'],
      ['no object', () => void (server().public_info = ['x']), 'unexpected'],
      [
        'far too much',
        () => void (server().public_info = { Id: server().server_id, x: 'x'.repeat(100_000) }),
        'unexpected',
      ],
    ] as [string, () => Fault, string][])('%s keeps the key here', async (_, before, code) => {
      server().before = before;
      expect(await identify(server().server_id)).toMatchObject({ ok: false, refusal: { code } });
      expect(paths()).toEqual([PUBLIC]);
      expect(keyed()).toEqual([false]);
    });

    it('a server that hangs keeps the key here, once the time is over', async () => {
      const over = new AbortController();
      const limit = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(over.signal);
      server().before = () => {
        over.abort(new DOMException('The time is over.', 'TimeoutError'));
        return 'hangs';
      };
      expect(await identify(server().server_id)).toMatchObject({
        ok: false,
        refusal: { code: 'media_offline' },
      });
      expect(limit.mock.calls).toEqual([[PATIENCE_MS]]);
      expect(paths()).toEqual([PUBLIC]);
      expect(keyed()).toEqual([false]);
    });

    it('the ID of the answer with the key has to fit too', async () => {
      const expected = server().server_id;
      server().public_info = { Id: expected };
      server().server_id = 'other';
      expect(await identify(expected)).toEqual(wrong_server);
      expect(paths()).toEqual([PUBLIC, 'GET /System/Info']);
    });

    it.each([undefined, null])('with %s expected the key goes at once, as before', async (none) => {
      expect(await identify(none)).toEqual({ ok: true, value: server().server_id });
      expect(paths()).toEqual(['GET /System/Info']);
    });

    it.each([false, true])('a real client from a factory too, observe-only %s', async (only) => {
      const from = makeGate({
        observe_only: only,
        client_factory: (url, key, as) => new MediaClient(url, key, as),
      });
      expect(await identify('the-saved-server', from)).toEqual(wrong_server);
      expect(keyed()).toEqual([false]);
      expect(await identify(server().server_id, from)).toMatchObject({ ok: true });
      expect(keyed()).toEqual([false, false, true]);
      // The server goes away between the two reads.
      server().before = ({ path }) => (path === '/System/Info' ? 'lost' : undefined);
      expect(await identify(server().server_id, from)).toMatchObject({
        refusal: { code: 'media_offline' },
      });
    });

    it('a pretend client of the demo asks nothing by itself, but its answer has to fit', async () => {
      const id = server().server_id;
      const from = makeGate({
        client_factory: () =>
          ({ systemInfo: async () => ({ Id: id }), close: async () => {} }) as unknown as MediaAPI,
      });
      expect(await identify(id, from)).toEqual({ ok: true, value: id });
      expect(await identify('the-saved-server', from)).toEqual(wrong_server);
      expect(paths()).toEqual([]);
    });
  });

  it('believes no answer about another account', async () => {
    const user = emby.add(NAME);
    const target = targetOf('emby', user);
    const plan = await planned(target, false);
    emby.show = (shown) => ({ ...shown, Id: 'somebody-else' });
    expect(await gate.account(target)).toMatchObject({ refusal: { code: 'account_missing' } });
    expect(await gate.switchAccount(committed('turn_off', target), plan)).toMatchObject({
      state: 'not_sent',
      refusal: { code: 'account_missing' },
    });
    expect(emby.writes()).toEqual([]);
  });

  it.each([false, true])(
    'lists the accounts of a server that is not saved yet, observe-only %s',
    async (observe_only) => {
      connected.jellyfin = false;
      template_id = null;
      const setup = makeGate({ observe_only });
      const read = () => setup.accountsAt('jellyfin', jellyfin.url, secret('new-key'));
      const list = await read();
      expect(list).toMatchObject({
        whole: true,
        server: 'jellyfin',
        server_id: jellyfin.server_id,
      });
      if (!list.whole) throw new Error('not whole');
      expect(
        list.accounts.map(({ name, usable_as_template }) => [name, usable_as_template]),
      ).toEqual([
        ['keeper', false],
        ['pattern', true],
      ]);
      // The same rule for a whole list as for a saved server.
      for (const [arrange, code] of [
        [() => void (jellyfin.show = (user) => ({ ...user, Id: 'the-same' })), 'unexpected'],
        [() => jellyfin.users.clear(), 'unexpected'],
        [
          () =>
            void (jellyfin.before = ({ path }) => {
              if (path === '/Users') jellyfin.server_id = 'other';
            }),
          'unexpected',
        ],
        [() => void (jellyfin.before = () => 401), 'media_refused'],
        [() => void (jellyfin.before = () => 'lost'), 'media_offline'],
      ] as const) {
        arrange();
        const partial = await read();
        expect(partial).toMatchObject({ whole: false, refusal: { code } });
        expect(partial).not.toHaveProperty('accounts');
      }
      expect(await setup.accountsAt('jellyfin', 'no address', secret('key'))).toMatchObject({
        whole: false,
        refusal: { code: 'unexpected' },
      });
      expect(jellyfin.writes()).toEqual([]);
    },
  );

  it('holds no accounts when another server answers after its ID was read', async () => {
    // The first read finds the ID, the second is part of reading the list.
    let reads = 0;
    jellyfin.before = ({ path }) => {
      if (path === '/System/Info' && ++reads === 2) jellyfin.server_id = 'other';
    };
    const list = await gate.accountsAt('jellyfin', jellyfin.url, secret('new-key'));
    expect(list).toMatchObject({ whole: false, refusal: { code: 'wrong_server' } });
    expect(list).not.toHaveProperty('accounts');
    expect(reads).toBe(2);
  });

  it('starts nothing after it was closed', async () => {
    gate.close();
    expect(await gate.accounts('jellyfin')).toMatchObject({ whole: false });
    expect(jellyfin.requests).toEqual([]);
  });

  it('ends a request in flight when it is closed', async () => {
    jellyfin.before = () => {
      gate.close();
    };
    expect(await gate.accounts('jellyfin')).toMatchObject({ whole: false });
  });
});

describe('a free name', () => {
  it.each([
    ['', false],
    [' river', false],
    ['river ', false],
    ['a/b', false],
    ['a\\b', false],
    ['<b>', false],
    ['a\u0000b', false],
    ['a\u007fb', false],
    ['x'.repeat(65), false],
    ['x'.repeat(64), true],
    ['𝔵'.repeat(64), true],
    ['two words', true],
  ])('the name rule on %j', async (name, valid) => {
    const result = await gate.nameFree(2, name, false);
    if (valid) expect(value(result).name).toBe(name);
    else {
      expect(result).toEqual({
        ok: false,
        refusal: { code: 'name_not_valid', facts: { slot: 2 } },
      });
      expect(jellyfin.requests).toEqual([]);
    }
  });

  it.each([
    ['river', 'RIVER'],
    ['straße', 'STRASSE'],
    ['Σίσυφος', 'ΣΊΣΥΦΟΣ'],
    ['ДАША', 'даша'],
  ])('%s is taken by %s on either server', async (name, other) => {
    const user = emby.add(other);
    expect(await gate.nameFree(1, name, true)).toEqual({
      ok: false,
      refusal: { code: 'name_taken', facts: { slot: 1, name, server: 'emby' } },
    });
    expect((await gate.nameFree(1, name, false)).ok).toBe(true);
    emby.users.delete(user.Id);
    jellyfin.add(other);
    expect(await gate.nameFree(1, name, true)).toMatchObject({
      refusal: { code: 'name_taken', facts: { server: 'jellyfin' } },
    });
  });

  it('is never proved by a list that is not whole', async () => {
    jellyfin.before = ({ path }) => (path === '/Users' ? 500 : undefined);
    expect(await gate.nameFree(1, NAME, false)).toMatchObject({
      refusal: { code: 'media_offline' },
    });
    jellyfin.before = () => undefined;
    emby.before = () => 'lost';
    expect(await gate.nameFree(1, NAME, true)).toMatchObject({
      refusal: { code: 'media_offline', facts: { server: 'emby' } },
    });
  });
});

describe('making an account', () => {
  const login: Login = { name: NAME, password: PASSWORD };
  const free = async () => value(await gate.nameFree(1, NAME, false));
  const step = (attempt = 1) => committed('make_account', makeTarget(), attempt);

  it('makes one account and names it', async () => {
    const outcome = await gate.makeAccount(step(), await free(), login);
    const made = [...jellyfin.users.values()].find(({ Name }) => Name === NAME)!;
    expect(outcome).toEqual({ state: 'done', value: targetOf('jellyfin', made) });
    expect(jellyfin.passwords.get(made.Id)).toBe(PASSWORD);
    expect(jellyfin.wrote()).toEqual(['POST /Users/New']);
  });

  it('refuses a name that was taken after the proof, and leaves that account alone', async () => {
    const proof = await free();
    const other = jellyfin.add('RIVER');
    const before = structuredClone(other);
    expect(await gate.makeAccount(step(), proof, login)).toEqual({
      state: 'not_sent',
      refusal: { code: 'name_taken', facts: { slot: 1, name: NAME, server: 'jellyfin' } },
    });
    expect(jellyfin.writes()).toEqual([]);
    expect(other).toEqual(before);
  });

  it('refuses another server at the same address', async () => {
    const proof = await free();
    jellyfin.server_id = 'other';
    expect(await gate.makeAccount(step(), proof, login)).toMatchObject({
      state: 'not_sent',
      refusal: { code: 'wrong_server' },
    });
    expect(jellyfin.writes()).toEqual([]);
  });

  it('refuses a password, a login or a proof that is not of this step', async () => {
    const proof = await free();
    const other = value(await gate.nameFree(1, 'other', false));
    const attempts: [NameFree, Login, Login | null][] = [
      [proof, { name: NAME, password: secret('another') }, login],
      [proof, { name: 'other', password: PASSWORD }, login],
      [proof, login, { name: 'other', password: PASSWORD }],
      [proof, login, null],
      [other, login, login],
    ];
    for (const [name, given, stored] of attempts) {
      recorded = stored;
      expect(await gate.makeAccount(step(), name, given)).toEqual({
        state: 'not_sent',
        refusal: changed(null),
      });
    }
    expect(jellyfin.writes()).toEqual([]);
  });

  it('never accepts an account that was in the list before', async () => {
    const old = jellyfin.add('old');
    const proof = await free();
    jellyfin.before = ({ path }) => {
      // The answer to the make names the account that was there already, with dashes in its ID.
      if (path === '/Users/New')
        jellyfin.show = (user) => ({
          ...user,
          Id: old.Id.replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-').toUpperCase(),
        });
    };
    expect(await gate.makeAccount(step(), proof, login)).toEqual({
      state: 'unknown',
      refusal: { code: 'account_not_new', facts: { slot: 1, name: NAME } },
    });
  });

  /** A make that is answered with `old`, which now has the new name and password. */
  async function answeredWith(old: StandInUser, proof: NameFree) {
    jellyfin.before = ({ path }) => {
      if (path !== '/Users/New') return;
      jellyfin.show = (user) => (user.Name === NAME ? { ...old, Name: NAME } : { ...user });
    };
    const outcome = await gate.makeAccount(step(), proof, login);
    jellyfin.before = () => undefined;
    jellyfin.show = (user) => ({ ...user });
    return outcome;
  }
  const not_new = {
    state: 'unknown',
    refusal: { code: 'account_not_new', facts: { slot: 1, name: NAME } },
  };

  it('knows an old account from the proof alone, and from the fresh list alone', async () => {
    const old = jellyfin.add('old');
    const proof = await free();
    jellyfin.users.delete(old.Id);
    expect(await answeredWith(old, proof)).toEqual(not_new);

    for (const user of [...jellyfin.users.values()])
      if (user.Name === NAME) jellyfin.users.delete(user.Id);
    const second = await free();
    const late = jellyfin.add('late');
    gate = makeGate();
    expect(await answeredWith(late, second)).toEqual(not_new);
  });

  it('never settles such a make by reading, whether the name is there or not', async () => {
    const old = jellyfin.add('old', { password: PASSWORD });
    expect(await answeredWith(old, await free())).toEqual(not_new);
    for (const user of [...jellyfin.users.values()])
      if (user.Name === NAME) jellyfin.users.delete(user.Id);
    const before = jellyfin.writes().length;
    minutes(60);
    const settle = () => gate.settleMake(makeTarget(), login, SENT, '2026-10-01T12:30:00.000Z');
    expect((await settle()).outcome).toEqual(not_new);
    old.Name = NAME;
    expect((await settle()).outcome).toEqual(not_new);
    expect(jellyfin.writes()).toHaveLength(before);

    // A later make of the same name is judged by itself, but the old account stays refused.
    old.Name = 'old';
    const proof = await free();
    jellyfin.before = ({ path }) => (path === '/Users/New' ? 'lost' : undefined);
    expect(await gate.makeAccount(step(2), proof, login)).toMatchObject({ state: 'unknown' });
    jellyfin.before = () => undefined;
    expect((await settle()).outcome).toEqual(no_effect);
    old.Name = NAME;
    expect((await settle()).outcome).toEqual(not_new);
    expect(jellyfin.wrote().filter((line) => line.includes('Authenticate'))).toEqual([]);
  });

  it.each([
    [401, { state: 'refused', refusal: { code: 'media_refused' } }],
    [403, { state: 'refused', refusal: { code: 'media_refused' } }],
    [400, { state: 'unknown', refusal: { code: 'result_unknown' } }],
    [429, { state: 'unknown', refusal: { code: 'result_unknown' } }],
    [500, { state: 'unknown', refusal: { code: 'result_unknown' } }],
    ['lost', { state: 'unknown', refusal: { code: 'media_offline' } }],
    ['lost_answer', { state: 'unknown', refusal: { code: 'media_offline' } }],
  ] as const)('answers %s to a make once', async (fault, expected) => {
    const proof = await free();
    jellyfin.before = ({ path }) => (path === '/Users/New' ? fault : undefined);
    expect(await gate.makeAccount(step(), proof, login)).toMatchObject(expected);
    expect(jellyfin.wrote()).toEqual(['POST /Users/New']);
  });

  it('does not accept an answer about another name', async () => {
    const proof = await free();
    jellyfin.before = ({ path }) => {
      if (path === '/Users/New') jellyfin.show = (user) => ({ ...user, Name: 'another' });
    };
    expect(await gate.makeAccount(step(), proof, login)).toMatchObject({
      state: 'unknown',
      refusal: { code: 'result_unknown' },
    });
  });
});

describe('settling a make', () => {
  const login: Login = { name: NAME, password: PASSWORD };
  const sent_at = SENT;
  const settle = (absent_at: string | null = null, from = gate) =>
    from.settleMake(makeTarget(), login, sent_at, absent_at);

  it('proves its own account by signing in once and out again', async () => {
    const made = jellyfin.add(NAME, { password: PASSWORD });
    expect(await settle()).toEqual({
      outcome: { state: 'done', value: targetOf('jellyfin', made) },
      absent_at: null,
    });
    expect(jellyfin.wrote()).toEqual(['POST /Users/AuthenticateByName', 'POST /Sessions/Logout']);
  });

  it('says that a name appeared only after a 401 to the sign-in', async () => {
    jellyfin.add('RIVER');
    expect(await settle('2026-10-01T12:01:00.000Z')).toEqual({
      outcome: {
        state: 'not_done',
        refusal: { code: 'name_appeared', facts: { slot: 1, name: NAME } },
      },
      absent_at: null,
    });
    expect(jellyfin.wrote()).toEqual(['POST /Users/AuthenticateByName']);
  });

  it('throws for the login of another account, and never calls our own "not ours"', async () => {
    jellyfin.add(NAME, { password: PASSWORD });
    for (const name of ['river_2', 'RIVER'])
      await expect(
        gate.settleMake(makeTarget(), { name, password: PASSWORD }, sent_at, null),
      ).rejects.toThrow('not of this step');
    expect(jellyfin.requests).toEqual([]);
  });

  it.each([
    ['a 403', '/Users/AuthenticateByName', 403],
    ['a 500', '/Users/AuthenticateByName', 500],
    ['no answer', '/Users/AuthenticateByName', 'lost'],
    ['a 401 after a sign-in that worked', '/Users/Me', 401],
    ['a 401 to signing out', '/Sessions/Logout', 401],
    ['a 401 before the sign-in', '/System/Info/Public', 401],
  ] as const)('%s proves nothing', async (_name, at, fault) => {
    jellyfin.add(NAME, { password: PASSWORD });
    jellyfin.before = ({ path }) => (path === at ? fault : undefined);
    expect((await settle()).outcome.state).toBe('unknown');
  });

  it('a `false` of the proof is not a refusal', async () => {
    // The password is right, but the account is off: the sign-in client answers `false`.
    jellyfin.add(NAME, { password: PASSWORD, Policy: { IsDisabled: true } });
    expect((await settle()).outcome).toEqual({
      state: 'unknown',
      refusal: { code: 'result_unknown', facts: {} },
    });
  });

  it('tries none of two names that differ only in letter case', async () => {
    jellyfin.add('RIVER');
    jellyfin.add('River');
    expect((await settle()).outcome.state).toBe('unknown');
    expect(jellyfin.writes()).toEqual([]);
  });

  it('is never done or undone by one list without the name', async () => {
    minutes(60);
    const first = await settle();
    expect(first).toEqual({
      outcome: { state: 'unknown', refusal: { code: 'result_unknown', facts: {} } },
      absent_at: '2026-10-01T13:00:00.000Z',
    });
  });

  it('needs two lists a minute apart and five minutes after sending', async () => {
    minutes(1);
    const { absent_at } = await settle();
    expect(absent_at).toBe('2026-10-01T12:01:00.000Z');
    now += 59_000;
    expect(await settle(absent_at)).toMatchObject({ outcome: { state: 'unknown' }, absent_at });
    minutes(4.99);
    expect(await settle(absent_at)).toMatchObject({ outcome: { state: 'unknown' }, absent_at });
    minutes(5);
    expect(await settle(absent_at)).toEqual({
      outcome: { state: 'not_done', refusal: { code: 'no_effect', facts: {} } },
      absent_at,
    });
    minutes(5);
    expect((await settle('2026-10-01T12:04:01.000Z')).outcome.state).toBe('unknown');
  });

  it('counts no absence from before sending, from the future or that is no time', async () => {
    minutes(30);
    for (const absent of ['2026-10-01T11:00:00.000Z', '2026-10-01T14:00:00.000Z', 'nonsense'])
      expect(await settle(absent)).toMatchObject({
        outcome: { state: 'unknown' },
        absent_at: '2026-10-01T12:30:00.000Z',
      });
  });

  it('keeps an earlier absence when a list is not whole, and concludes nothing', async () => {
    minutes(30);
    const absent = '2026-10-01T12:06:00.000Z';
    for (const arrange of [
      () => void (jellyfin.before = () => 'lost'),
      () => void (jellyfin.before = () => 401),
      () => {
        jellyfin.before = () => undefined;
        jellyfin.server_id = 'other';
      },
      () => {
        jellyfin.server_id = linkedIds.jellyfin;
        jellyfin.users.clear();
      },
      () => void (connected.jellyfin = false),
    ]) {
      arrange();
      expect(await settle(absent)).toMatchObject({
        outcome: { state: 'unknown' },
        absent_at: absent,
      });
    }
  });
});

describe('turning on and off', () => {
  it.each(['emby', 'jellyfin'] as const)('changes only the on/off field on %s', async (kind) => {
    const server = kind === 'emby' ? emby : jellyfin;
    const user = server.add(NAME, {
      Policy: {
        BlockedTags: ['b', 'a'],
        AccessSchedules: [{ Id: 4, UserId: 'x', DayOfWeek: 'Monday', StartHour: 1, EndHour: 2 }],
      },
    });
    const before = structuredClone(user);
    const target = targetOf(kind, user);
    const off = await planned(target, false);
    expect(off).toEqual({
      before: expect.stringMatching(/^[0-9a-f]{64}$/),
      after: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(await gate.switchAccount(committed('turn_off', target), off)).toEqual({
      state: 'done',
      value: {},
    });
    const { MaxParentalRating: _empty, ...read } = before.Policy!;
    expect(server.writes()).toEqual([
      expect.objectContaining({
        path: `/Users/${user.Id}/Policy`,
        body: { ...read, IsDisabled: true },
      }),
    ]);
    expect(user).toMatchObject({ Name: NAME, Configuration: before.Configuration });

    const on = await planned(target, true);
    expect(await gate.switchAccount(committed('turn_on', target, 2), on)).toMatchObject({
      state: 'done',
    });
    expect(user.Policy).toMatchObject({ IsDisabled: false, BlockedTags: ['b', 'a'] });
  });

  it('plans nothing for an account that is as wanted', async () => {
    const target = targetOf('emby', emby.add(NAME));
    expect(await gate.planSwitch(target, true)).toEqual({ ok: true, value: { already: true } });
    expect(emby.writes()).toEqual([]);
  });

  describe.each(NOT_WRITABLE)('an account that is %s', (_name, arrange, code) => {
    it.each(['emby', 'jellyfin'] as const)('gets no write on %s', async (kind) => {
      const server = kind === 'emby' ? emby : jellyfin;
      const user = server.add(NAME);
      const target = targetOf(kind, user);
      const plan = await planned(target, false);
      arrange(server, user);
      expect(await gate.switchAccount(committed('turn_off', target), plan)).toMatchObject({
        state: 'not_sent',
        refusal: { code },
      });
      expect(await gate.planSwitch(target, false)).toMatchObject({ refusal: { code } });
      expect(server.writes()).toEqual([]);
    });
  });

  it('refuses the template, also when it was chosen after the plan', async () => {
    const user = jellyfin.add(NAME);
    const target = targetOf('jellyfin', user);
    const plan = await planned(target, false);
    template_id = user.Id.toUpperCase();
    const refusal = { code: 'protected_account', facts: { account: null } };
    expect(await gate.switchAccount(committed('turn_off', target), plan)).toEqual({
      state: 'not_sent',
      refusal,
    });
    expect(await gate.planSwitch(target, false)).toEqual({ ok: false, refusal });
    expect(jellyfin.writes()).toEqual([]);
  });

  it('stops with no write when a permission changed meanwhile, and keeps that change', async () => {
    const user = emby.add(NAME);
    const target = targetOf('emby', user);
    const plan = await planned(target, false);
    user.Policy!.EnabledFolders = ['films'];
    expect(await gate.switchAccount(committed('turn_off', target), plan)).toEqual({
      state: 'not_sent',
      refusal: changed(true),
    });
    expect(emby.writes()).toEqual([]);
    expect(user.Policy!.EnabledFolders).toEqual(['films']);
  });

  it('answers `already`, with no request, when somebody else switched it as wanted', async () => {
    const user = emby.add(NAME);
    const target = targetOf('emby', user);
    for (const on of [false, true]) {
      const plan = await planned(target, on);
      user.Policy!.IsDisabled = !on;
      // Whatever else they changed: nothing is sent, so nothing can be undone.
      user.Policy!.EnabledFolders = [on ? 'films' : 'series'];
      const step = committed(on ? 'turn_on' : 'turn_off', target, on ? 2 : 1);
      expect(await gate.switchAccount(step, plan)).toEqual({ state: 'already', target });
    }
    expect(emby.writes()).toEqual([]);
  });

  it('says that a switch did nothing only five minutes after sending', async () => {
    const user = emby.add(NAME);
    const target = targetOf('emby', user);
    const plan = await planned(target, false);
    // The turn-off waits inside the server for longer than anybody listens.
    let land = () => {};
    emby.before = ({ method, body }) => {
      if (method !== 'POST') return undefined;
      land = () => void (user.Policy = body as typeof user.Policy);
      return 'lost';
    };
    expect(await gate.switchAccount(committed('turn_off', target), plan)).toMatchObject({
      state: 'unknown',
    });
    for (const at of [0, 1, 4.99]) {
      minutes(at);
      expect(await gate.settleSwitch(target, plan, SENT)).toEqual(result_unknown);
    }
    // Had it been called "not done", the owner could have turned it on again before this.
    land();
    expect(await gate.settleSwitch(target, plan, SENT)).toEqual({ state: 'done', value: {} });
    expect(await gate.settleSwitch(target, plan, 'no time')).toMatchObject({ state: 'done' });
    user.Policy!.IsDisabled = false;
    minutes(5);
    expect(await gate.settleSwitch(target, plan, SENT)).toEqual(no_effect);
    expect(await gate.settleSwitch(target, plan, 'no time')).toEqual(result_unknown);
    // A clock that was set back: sent an hour from now is not "long ago".
    expect(await gate.settleSwitch(target, plan, '2026-10-01T13:05:00.000Z')).toEqual(
      result_unknown,
    );
  });

  it('does not call another change certain while the turn-off may still land', async () => {
    const user = emby.add(NAME);
    const target = targetOf('emby', user);
    const plan = await planned(target, false);
    let land = () => {};
    emby.before = ({ method, body }) => {
      if (method !== 'POST') return undefined;
      land = () => void (user.Policy = body as typeof user.Policy);
      return 'lost';
    };
    expect(await gate.switchAccount(committed('turn_off', target), plan)).toMatchObject({
      state: 'unknown',
    });
    // Meanwhile somebody restricts the libraries.
    user.Policy!.EnabledFolders = ['films'];
    for (const at of [0, 1, 4.99]) {
      minutes(at);
      expect(await gate.settleSwitch(target, plan, SENT)).toEqual(result_unknown);
    }
    const restricted = structuredClone(user.Policy);
    land();
    expect(await gate.settleSwitch(target, plan, SENT)).toEqual({ state: 'done', value: {} });
    user.Policy = restricted;
    minutes(5);
    expect(await gate.settleSwitch(target, plan, SENT)).toEqual({
      state: 'not_done',
      refusal: changed(true),
    });
  });

  it('compares an access schedule whole, apart from its own two IDs', async () => {
    const schedule = { Id: 1, UserId: 'x', DayOfWeek: 'Monday', StartHour: 1, EndHour: 2 };
    const user = emby.add(NAME, { Policy: { AccessSchedules: [{ ...schedule, Note: 'a' }] } });
    const target = targetOf('emby', user);
    const plan = await planned(target, false);
    user.Policy!.AccessSchedules = [{ ...schedule, Note: 'b' }];
    expect(await gate.switchAccount(committed('turn_off', target), plan)).toEqual({
      state: 'not_sent',
      refusal: changed(true),
    });
    user.Policy!.AccessSchedules = [{ ...schedule, Id: 2, UserId: 'y', Note: 'a' }];
    expect(await gate.switchAccount(committed('turn_off', target), plan)).toMatchObject({
      state: 'done',
    });
  });

  it('proves nothing about a switch on another server, although the account is there', async () => {
    const user = emby.add(NAME);
    const target = targetOf('emby', user);
    const plan = await planned(target, false);
    user.Policy!.IsDisabled = true;
    emby.server_id = 'other';
    expect(await gate.settleSwitch(target, plan, SENT)).toEqual(result_unknown);
  });

  it.each([
    [401, [1]],
    // Node's `fetch` repeats a request by itself after a 421: two on Node 22. Accepted in the
    // design (7). Nobody has run Node 24, the supported version, where it may be one.
    [421, [1, 2]],
  ])('an answer of %i to a switch is %j request(s) on the wire', async (status, counts) => {
    const target = targetOf('emby', emby.add(NAME));
    const plan = await planned(target, false);
    emby.before = ({ method }) => (method === 'POST' ? status : undefined);
    const { state } = await gate.switchAccount(committed('turn_off', target), plan);
    expect(state).toBe(status === 401 ? 'refused' : 'unknown');
    expect(counts).toContain(emby.writes().length);
  });

  it('does not know the result when the answer never comes or the gate is closed', async () => {
    const target = targetOf('emby', emby.add(NAME));
    const plan = await planned(target, false);
    const unknown = { state: 'unknown', refusal: { code: 'media_offline' } };
    // The time that the app gave this request is over once it is there, and not before.
    const timers = vi.spyOn(globalThis, 'setTimeout');
    emby.before = ({ method }) => {
      if (method !== 'POST') return undefined;
      const [over] = timers.mock.calls.filter(([, ms]) => ms === PATIENCE_MS).at(-1)!;
      over();
      return 'hangs';
    };
    expect(await gate.switchAccount(committed('turn_off', target), plan)).toMatchObject(unknown);
    emby.before = ({ method }) => {
      if (method !== 'POST') return undefined;
      gate.close();
      return 'hangs';
    };
    expect(await gate.switchAccount(committed('turn_off', target, 2), plan)).toMatchObject(unknown);
  });

  it('refuses what was planned for another account, or with another result', async () => {
    const target = targetOf('emby', emby.add(NAME));
    const other = targetOf('emby', emby.add('other'));
    const plan = await planned(target, false);
    const mixed = { before: plan.before, after: plan.before };
    for (const [step, given] of [
      [committed('turn_off', other), plan],
      [committed('turn_off', target), mixed],
      [committed('turn_off', target), { before: plan.after, after: plan.after }],
    ] as const)
      expect(await gate.switchAccount(step, given)).toEqual({
        state: 'not_sent',
        refusal: changed(true),
      });
    expect(emby.writes()).toEqual([]);
  });

  it('leaves the counters of failed sign-ins out of the comparison', async () => {
    const user = emby.add(NAME);
    const target = targetOf('emby', user);
    const plan = await planned(target, false);
    user.Policy!.InvalidLoginAttemptCount = 1;
    emby.before = ({ method }) => {
      if (method === 'GET') user.Policy!.FailedLoginAttempts = emby.requests.length;
    };
    expect(await gate.switchAccount(committed('turn_off', target), plan)).toMatchObject({
      state: 'done',
    });
  });

  it.each([
    [401, 'refused', 'media_refused'],
    [403, 'refused', 'media_refused'],
    [404, 'unknown', 'result_unknown'],
    [500, 'unknown', 'result_unknown'],
    ['lost', 'unknown', 'media_offline'],
    ['lost_answer', 'unknown', 'media_offline'],
  ] as const)('answers %s to a switch', async (fault, state, code) => {
    const target = targetOf('emby', emby.add(NAME));
    const plan = await planned(target, false);
    emby.before = ({ method }) => (method === 'POST' ? fault : undefined);
    expect(await gate.switchAccount(committed('turn_off', target), plan)).toMatchObject({
      state,
      refusal: { code },
    });
    expect(emby.writes()).toHaveLength(1);
  });

  it('reads back after a yes, and believes only what it reads', async () => {
    const user = emby.add(NAME);
    const target = targetOf('emby', user);
    const plan = await planned(target, false);
    const show = emby.show;
    // Accepted, but without any effect.
    emby.show = (shown) => ({ ...shown, Policy: { ...shown.Policy, IsDisabled: false } });
    expect(await gate.switchAccount(committed('turn_off', target, 1), plan)).toEqual(
      result_unknown,
    );
    minutes(5);
    expect(await gate.settleSwitch(target, plan, SENT)).toEqual(no_effect);
    // Off as wanted, but the server changed something else with it.
    user.Policy!.IsDisabled = false;
    emby.show = show;
    emby.before = ({ method }) => {
      if (method === 'POST')
        emby.show = (shown) => ({ ...shown, Policy: { ...shown.Policy, EnabledFolders: ['x'] } });
    };
    expect(await gate.switchAccount(committed('turn_off', target, 2), plan)).toEqual({
      state: 'not_done',
      refusal: changed(false),
    });
    // Accepted, and then no more answers.
    user.Policy!.IsDisabled = false;
    emby.show = show;
    emby.before = ({ method }) =>
      method === 'GET' && user.Policy!.IsDisabled === true ? 'lost' : undefined;
    expect(await gate.switchAccount(committed('turn_off', target, 3), plan)).toMatchObject({
      state: 'unknown',
      refusal: { code: 'media_offline' },
    });
  });

  it('settles by reading the whole policy, and sends nothing', async () => {
    const user = emby.add(NAME);
    const target = targetOf('emby', user);
    const plan = await planned(target, false);
    minutes(5);
    expect(await gate.settleSwitch(target, plan, SENT)).toEqual(no_effect);
    minutes(0);
    user.Policy!.IsDisabled = true;
    // A new name does not matter here: the ID is the same, and nothing is written.
    user.Name = 'renamed';
    expect(await gate.settleSwitch(target, plan, SENT)).toEqual({ state: 'done', value: {} });
    user.Policy!.EnabledFolders = ['films'];
    minutes(5);
    expect(await gate.settleSwitch(target, plan, SENT)).toEqual({
      state: 'not_done',
      refusal: changed(false),
    });
    emby.users.delete(user.Id);
    expect(await gate.settleSwitch(target, plan, SENT)).toMatchObject({ state: 'unknown' });
    emby.server_id = 'other';
    expect(await gate.settleSwitch(target, plan, SENT)).toMatchObject({ state: 'unknown' });
    emby.before = () => 'lost';
    expect(await gate.settleSwitch(target, plan, SENT)).toMatchObject({
      state: 'unknown',
      refusal: { code: 'media_offline' },
    });
    expect(emby.writes()).toEqual([]);
  });
});

describe('a step is sent once', () => {
  it('throws when the same step comes again, whatever its first answer was', async () => {
    for (const [attempt, fault] of [undefined, 'lost_answer', 401].entries()) {
      const target = targetOf('emby', emby.add(`${NAME}-${attempt}`));
      const plan = await planned(target, false);
      const step = committed('turn_off', target, attempt);
      emby.before = ({ method }) => (method === 'POST' ? (fault as never) : undefined);
      await gate.switchAccount(step, plan);
      emby.before = () => undefined;
      const before = emby.writes().length;
      await expect(gate.switchAccount(step, plan)).rejects.toThrow(StepSentTwiceError);
      expect(emby.writes()).toHaveLength(before);
    }
  });

  it('throws for the second of two at the same time', async () => {
    const target = targetOf('emby', emby.add(NAME));
    const plan = await planned(target, false);
    const step = committed('turn_off', target);
    const [first, second] = await Promise.allSettled([
      gate.switchAccount(step, plan),
      gate.switchAccount(step, plan),
    ]);
    expect(first).toMatchObject({ status: 'fulfilled', value: { state: 'done' } });
    expect(second).toMatchObject({ status: 'rejected', reason: expect.any(StepSentTwiceError) });
    expect(emby.writes()).toHaveLength(1);
  });

  it('sends a step that was put back and committed again', async () => {
    const target = targetOf('emby', emby.add(NAME));
    const plan = await planned(target, false);
    emby.before = () => 'lost';
    expect(await gate.switchAccount(committed('turn_off', target), plan)).toMatchObject({
      state: 'not_sent',
      refusal: { code: 'media_offline' },
    });
    emby.before = () => undefined;
    expect(await gate.switchAccount(committed('turn_off', target), plan)).toMatchObject({
      state: 'done',
    });
  });

  it('holds for a make and for a template too', async () => {
    const login: Login = { name: NAME, password: PASSWORD };
    const free = value(await gate.nameFree(1, NAME, false));
    const make = committed('make_account', makeTarget());
    const outcome = await gate.makeAccount(make, free, login);
    if (outcome.state !== 'done') throw new Error(outcome.state);
    jellyfin.users.delete(outcome.value.account_id);
    await expect(gate.makeAccount(make, free, login)).rejects.toThrow(StepSentTwiceError);

    const target = targetOf('jellyfin', jellyfin.add(NAME));
    const plan = value(await gate.planTemplate(target));
    const apply = committed('apply_template', target, 2);
    expect(await gate.applyTemplate(apply, plan)).toMatchObject({ state: 'done' });
    await expect(gate.applyTemplate(apply, plan)).rejects.toThrow(StepSentTwiceError);
  });
});

describe('the template', () => {
  let user: StandInUser;
  let target: Target<'jellyfin'>;
  beforeEach(() => {
    user = jellyfin.add(NAME);
    target = targetOf('jellyfin', user);
  });
  const plan = async () => value(await gate.planTemplate(target));
  const step = (attempt = 1) => committed('apply_template', target, attempt);
  const paths = () => [
    `POST /Users/${user.Id}/Policy`,
    `POST /Users/${user.Id}/Configuration`,
    'POST /DisplayPreferences/usersettings',
  ];

  it('gives the account the permissions, configuration and layout, and nothing else', async () => {
    const before = structuredClone(template);
    expect(await gate.applyTemplate(step(), await plan())).toEqual({ state: 'done', value: {} });
    expect(jellyfin.wrote()).toEqual(paths());
    const [policy, configuration, layout] = jellyfin.writes();
    expect(policy!.body).toEqual({
      IsAdministrator: false,
      IsDisabled: false,
      EnableAllFolders: false,
      EnabledFolders: ['films'],
      AuthenticationProviderId: 'Default',
      PasswordResetProviderId: 'Default',
      LoginAttemptsBeforeLockout: 5,
      AccessSchedules: [{ DayOfWeek: 'Everyday', StartHour: 6, EndHour: 22 }],
    });
    expect(configuration!.body).toEqual(template.Configuration);
    // The layout goes to the new account only, with the ID it already had.
    expect(layout).toMatchObject({ user: user.Id });
    expect(layout!.body).toEqual({
      Id: `layout-of-${user.Id}`,
      Client: 'emby',
      ShowBackdrop: false,
      CustomPrefs: {
        homesection0: 'resume',
        homesection9: 'none',
        'landing-films': 'movies',
        useEpisodeImagesInNextUpAndResume: 'true',
      },
    });
    expect(JSON.stringify(jellyfin.writes())).not.toContain(template.Id);
    expect(template).toEqual(before);
    expect(await gate.settleTemplate(target, await plan(), SENT)).toMatchObject({ state: 'done' });
  });

  it('leaves the account its own sign-in, so that the password we made works', async () => {
    Object.assign(template.Policy!, {
      AuthenticationProviderId: 'Ldap',
      PasswordResetProviderId: 'Ldap',
    });
    jellyfin.passwords.set(user.Id, PASSWORD);
    const planned = await plan();
    expect(await gate.applyTemplate(step(), planned)).toEqual({ state: 'done', value: {} });
    expect(jellyfin.writes()[0]!.body).toMatchObject({
      AuthenticationProviderId: 'Default',
      PasswordResetProviderId: 'Default',
    });
    const login = { name: NAME, password: PASSWORD };
    expect((await gate.settleMake(makeTarget(), login, SENT, null)).outcome.state).toBe('done');
    // They are not compared either.
    user.Policy!.PasswordResetProviderId = 'Another';
    expect(await gate.settleTemplate(target, planned, SENT)).toMatchObject({ state: 'done' });
  });

  it('does not say that it did nothing directly after a yes', async () => {
    const planned = await plan();
    const before = structuredClone(user);
    jellyfin.before = ({ method, path }) => {
      if (method === 'POST')
        jellyfin.show = (shown) => ({
          ...(shown.Id === user.Id ? structuredClone(before) : shown),
        });
      return path.endsWith('/Configuration') && method === 'POST' ? 403 : undefined;
    };
    expect(await gate.applyTemplate(step(), planned)).toEqual(result_unknown);
    minutes(5);
    expect(await gate.settleTemplate(target, planned, SENT)).toEqual(no_effect);
  });

  it('proves nothing by an account that is read back without its permissions', async () => {
    const planned = await plan();
    jellyfin.before = ({ method }) => {
      if (method === 'POST')
        jellyfin.show = ({ Policy, ...shown }) =>
          shown.Id === user.Id ? { ...shown } : { ...shown, Policy };
    };
    // The first request goes out, and what is read afterwards says nothing.
    expect(await gate.applyTemplate(step(), planned)).toEqual(result_unknown);
    minutes(60);
    expect(await gate.settleTemplate(target, planned, SENT)).toEqual(result_unknown);
  });

  it('proves nothing after the last request when another server answers', async () => {
    jellyfin.names_server = false;
    const planned = await plan();
    jellyfin.before = ({ method }) => {
      if (method === 'GET' && jellyfin.writes().length === 3) jellyfin.server_id = 'other';
    };
    expect(await gate.applyTemplate(step(), planned)).toEqual(result_unknown);
    expect(jellyfin.writes()).toHaveLength(3);
  });

  it('does not count a field that the server adds or fills in', async () => {
    const planned = await plan();
    jellyfin.before = ({ method }) => {
      if (method === 'POST')
        jellyfin.show = (shown) => ({
          ...shown,
          ...(shown.Id === user.Id && {
            Policy: { ...shown.Policy, MaxActiveSessions: 0, SyncPlayAccess: 'None' },
            Configuration: { ...shown.Configuration, CastReceiverId: 'filled-in' },
          }),
        });
    };
    expect(await gate.applyTemplate(step(), planned)).toMatchObject({ state: 'done' });
    expect(await gate.settleTemplate(target, planned, SENT)).toMatchObject({ state: 'done' });
  });

  it.each([
    ['permission', { Policy: { EnableAllFolders: true } }],
    ['part of the configuration', { Configuration: { SubtitleMode: 'Default' } }],
  ] as [string, Partial<StandInUser>][])(
    'counts a %s that came back different',
    async (_, different) => {
      const planned = await plan();
      jellyfin.before = ({ method }) => {
        if (method === 'POST')
          jellyfin.show = (shown) => ({
            ...shown,
            ...(shown.Id === user.Id && {
              Policy: { ...shown.Policy, ...different.Policy },
              Configuration: { ...shown.Configuration, ...different.Configuration },
            }),
          });
      };
      const expected = { state: 'not_done', refusal: changed(true) };
      // Every request was answered, so this is certain at once.
      expect(await gate.applyTemplate(step(), planned)).toEqual(expected);
      minutes(5);
      expect(await gate.settleTemplate(target, planned, SENT)).toEqual(expected);
    },
  );

  it('does not call another change certain while the permissions may still land', async () => {
    const planned = await plan();
    jellyfin.before = ({ method }) => (method === 'POST' ? 'lost' : undefined);
    expect(await gate.applyTemplate(step(), planned)).toMatchObject({ state: 'unknown' });
    // Meanwhile the owner turns the account off. The lost request would turn it on again.
    user.Policy!.IsDisabled = true;
    for (const at of [0, 1, 4.99]) {
      minutes(at);
      expect(await gate.settleTemplate(target, planned, SENT)).toEqual(result_unknown);
    }
    minutes(5);
    expect(await gate.settleTemplate(target, planned, SENT)).toEqual({
      state: 'not_done',
      refusal: changed(false),
    });
  });

  it('counts a layout that came back different', async () => {
    const planned = await plan();
    await gate.applyTemplate(step(), planned);
    jellyfin.layouts.set(user.Id, { ShowBackdrop: false, CustomPrefs: { homesection0: 'nextup' } });
    minutes(5);
    expect(await gate.settleTemplate(target, planned, SENT)).toEqual({
      state: 'not_done',
      refusal: changed(true),
    });
  });

  it.each([
    ['configuration', 1],
    ['layout', 2],
  ])('half a template, refused at the %s, is `changed`', async (_name, at) => {
    const planned = await plan();
    const refused = paths()[at];
    jellyfin.before = ({ method, path }) => (`${method} ${path}` === refused ? 403 : undefined);
    expect(await gate.applyTemplate(step(), planned)).toEqual({
      state: 'not_done',
      refusal: changed(true),
    });
    expect(jellyfin.wrote()).toEqual(paths().slice(0, at + 1));
    // Trying again finishes the same account.
    jellyfin.before = () => undefined;
    expect(await gate.applyTemplate(step(2), await plan())).toMatchObject({ state: 'done' });
  });

  it('a clear no to the first request is a refusal, and nothing more is sent', async () => {
    const planned = await plan();
    jellyfin.before = ({ method }) => (method === 'POST' ? 401 : undefined);
    expect(await gate.applyTemplate(step(), planned)).toEqual({
      state: 'refused',
      refusal: { code: 'media_refused', facts: { server: 'jellyfin' } },
    });
    expect(jellyfin.writes()).toHaveLength(1);
    expect(await gate.settleTemplate(target, planned, SENT)).toEqual(result_unknown);
    minutes(4.99);
    expect(await gate.settleTemplate(target, planned, SENT)).toEqual(result_unknown);
    minutes(5);
    expect(await gate.settleTemplate(target, planned, SENT)).toEqual(no_effect);
  });

  it('stops at an unclear answer and sends no later part', async () => {
    const planned = await plan();
    jellyfin.before = ({ method, path }) =>
      method === 'POST' && path.endsWith('/Configuration') ? 'lost_answer' : undefined;
    expect(await gate.applyTemplate(step(), planned)).toMatchObject({
      state: 'unknown',
      refusal: { code: 'media_offline' },
    });
    expect(jellyfin.wrote()).toEqual(paths().slice(0, 2));
  });

  it('sends no second part to an account that became an administrator, or on another server', async () => {
    for (const [attempt, arrange] of [
      () => void (user.Policy!.IsAdministrator = true),
      () => void (jellyfin.server_id = 'other'),
    ].entries()) {
      const planned = await plan();
      const before = jellyfin.writes().length;
      jellyfin.before = ({ method }) => {
        if (method === 'GET' && jellyfin.writes().length === before + 1) arrange();
      };
      const outcome = await gate.applyTemplate(step(attempt), planned);
      expect(['not_done', 'unknown']).toContain(outcome.state);
      expect(jellyfin.writes()).toHaveLength(before + 1);
      jellyfin.before = () => undefined;
      user.Policy!.IsAdministrator = false;
    }
  });

  it.each(NOT_WRITABLE)('gives nothing to an account that is %s', async (_name, arrange, code) => {
    const planned = await plan();
    arrange(jellyfin, user);
    expect(await gate.applyTemplate(step(), planned)).toMatchObject({
      state: 'not_sent',
      refusal: { code },
    });
    expect(jellyfin.writes()).toEqual([]);
  });

  it('gives nothing to the template itself, or to an account that somebody turned off', async () => {
    expect(await gate.planTemplate(targetOf('jellyfin', template))).toMatchObject({
      refusal: { code: 'protected_account' },
    });
    const planned = await plan();
    user.Policy!.IsDisabled = true;
    expect(await gate.applyTemplate(step(), planned)).toEqual({
      state: 'not_sent',
      refusal: changed(false),
    });
    expect(jellyfin.writes()).toEqual([]);
  });

  it.each([
    ['none is chosen', () => void (template_id = null), 'no_template'],
    ['it is off', () => void (template.Policy!.IsDisabled = true), 'template_unusable'],
    [
      'it is an administrator',
      () => void (template.Policy!.IsAdministrator = true),
      'template_unusable',
    ],
    ['it is gone', () => void jellyfin.users.delete(template.Id), 'template_unusable'],
    ['it has no permissions', () => void delete template.Policy, 'template_unusable'],
  ])('is refused when %s', async (_name, arrange, code) => {
    const planned = await plan();
    arrange();
    expect(await gate.planTemplate(target)).toMatchObject({ refusal: { code } });
    expect(await gate.applyTemplate(step(), planned)).toMatchObject({
      state: 'not_sent',
      refusal: { code },
    });
    expect(jellyfin.writes()).toEqual([]);
  });

  it('stops when the template or the account changed since the plan', async () => {
    for (const [attempt, arrange] of [
      () => void (template.Policy!.EnabledFolders = ['series']),
      () => void (user.Configuration!.SubtitleMode = 'Always'),
      () => void (template_id = jellyfin.add('second pattern').Id),
    ].entries()) {
      const planned = await plan();
      arrange();
      expect(await gate.applyTemplate(step(attempt), planned)).toEqual({
        state: 'not_sent',
        refusal: changed(true),
      });
    }
    expect(jellyfin.writes()).toEqual([]);
  });

  it('stays unknown while the template, the account or the server cannot be read', async () => {
    const planned = await plan();
    jellyfin.users.delete(template.Id);
    expect(await gate.settleTemplate(target, planned, SENT)).toMatchObject({ state: 'unknown' });
    jellyfin.users.set(template.Id, template);
    jellyfin.users.delete(user.Id);
    expect(await gate.settleTemplate(target, planned, SENT)).toMatchObject({ state: 'unknown' });
    jellyfin.before = () => 500;
    expect(await gate.settleTemplate(target, planned, SENT)).toMatchObject({
      state: 'unknown',
      refusal: { code: 'media_offline' },
    });
  });
});

describe('the client for a copy', () => {
  let user: StandInUser;
  let source: StandInUser;
  beforeEach(() => {
    user = jellyfin.add(NAME);
    source = emby.add(NAME);
  });
  const step = (attempt = 1) =>
    committed('copy', { from: targetOf('emby', source), to: targetOf('jellyfin', user) }, attempt);
  const open = async (attempt = 1): Promise<TransferClient> =>
    value(await gate.openTransfer(step(attempt), false));

  it('adds marks to its one account', async () => {
    const client = await open();
    expect(await client.recheck()).toEqual({ ok: true, value: undefined });
    await client.updateUserData(user.Id, 'title', { Played: true });
    await client.updateUserData(user.Id, 'title', { IsFavorite: true });
    expect(jellyfin.writes()).toMatchObject([
      { path: '/UserItems/title/UserData', user: user.Id, body: { Played: true } },
      { path: '/UserItems/title/UserData', user: user.Id, body: { IsFavorite: true } },
    ]);
    expect(jellyfin.marks.get(`${user.Id}/title`)).toEqual({ Played: true, IsFavorite: true });
  });

  it('works with the carried write loop', async () => {
    const client = await open();
    const target: MediaItem = { Id: 'title', Type: 'Movie', UserData: { Played: false } };
    const match = { source: { Id: 'e', Type: 'Movie', UserData: { Played: true } }, target };
    const count = await migrateItemState(
      client,
      user.Id,
      { matches: [match] } as never,
      migrationDetails(),
      () => {},
      () => {},
      { migration_scope: 'played_favorites' },
    );
    expect(count).toBe(1);
    expect(jellyfin.marks.get(`${user.Id}/title`)).toMatchObject({ Played: true });
  });

  it.each([
    [{ Played: false }],
    [{ IsFavorite: false }],
    [{ Played: true, IsFavorite: false }],
    [{ Played: null }],
    [{ Played: 'true' }],
    [{ PlaybackPositionTicks: 5 }],
    [{ Played: true, Likes: true }],
    [{ Played: true, PlayCount: 0 }],
    [{}],
  ])('never sends %j', async (marks) => {
    const client = await open();
    await client.recheck();
    await expect(
      client.updateUserData(user.Id, 'title', marks as unknown as MarksToAdd),
    ).rejects.toThrow('only add marks');
    expect(jellyfin.writes()).toEqual([]);
  });

  it('refuses any other account', async () => {
    const client = await open();
    const other = jellyfin.add('other');
    await expect(client.updateUserData(other.Id, 'title', { Played: true })).rejects.toThrow();
    await expect(client.destinationItems(other.Id, [])).rejects.toThrow();
    const probe = { serverId: jellyfin.server_id, userId: other.Id, itemId: 'title' };
    await expect(client.migrationCapabilities(probe)).rejects.toThrow();
    await expect(
      client.migrationCapabilities({ ...probe, userId: user.Id, serverId: 'other' }),
    ).rejects.toThrow();
    expect(jellyfin.writes()).toEqual([]);
  });

  it.each(NOT_WRITABLE)('is not given for an account that is %s', async (_name, arrange, code) => {
    const copy = step();
    arrange(jellyfin, user);
    expect(await gate.openTransfer(copy, false)).toMatchObject({ ok: false, refusal: { code } });
    expect(jellyfin.writes()).toEqual([]);
  });

  it('is not given for the template', async () => {
    template_id = user.Id;
    expect(await gate.openTransfer(step(), true)).toMatchObject({
      refusal: { code: 'protected_account' },
    });
  });

  it('is given for an account that is off only for the last copy', async () => {
    user.Policy!.IsDisabled = true;
    expect(await gate.openTransfer(step(), false)).toEqual({
      ok: false,
      refusal: { code: 'jellyfin_not_ready', facts: { pair: null, reason: 'jellyfin_off' } },
    });
    const client = value(await gate.openTransfer(step(), true));
    await client.updateUserData(user.Id, 'title', { Played: true });
    expect(jellyfin.writes()).toHaveLength(1);
  });

  it.each([
    ...NOT_WRITABLE,
    [
      'given another permission',
      (_: StandIn, account: StandInUser) => void (account.Policy!.EnabledFolders = ['series']),
      'changed',
    ] as const,
    [
      'turned off',
      (_: StandIn, account: StandInUser) => void (account.Policy!.IsDisabled = true),
      'changed',
    ] as const,
  ])('stops for good when the account is %s', async (_name, arrange, code) => {
    const client = await open();
    await client.updateUserData(user.Id, 'first', { Played: true });
    const policy = structuredClone(user.Policy);
    arrange(jellyfin, user);
    expect(await client.recheck()).toMatchObject({ ok: false, refusal: { code } });
    // Also when everything is as it was again.
    user.Policy = policy;
    user.Name = NAME;
    jellyfin.users.set(user.Id, user);
    jellyfin.server_id = linkedIds.jellyfin;
    await expect(client.updateUserData(user.Id, 'second', { Played: true })).rejects.toThrow(
      MarkRefusedError,
    );
    expect(jellyfin.writes()).toHaveLength(1);
  });

  it('checks before the first mark and every 100, also if nobody asks for it', async () => {
    const client = await open();
    const checks = () =>
      jellyfin.requests.filter(({ path }) => path === `/Users/${user.Id}`).length;
    const opening = checks();
    await Promise.all(
      Array.from({ length: 100 }, (_, index) =>
        client.updateUserData(user.Id, `t${index}`, { Played: true }),
      ),
    );
    expect(checks()).toBe(opening + 1);
    user.Policy!.IsAdministrator = true;
    await expect(client.updateUserData(user.Id, 'last', { Played: true })).rejects.toThrow(
      'protected_account',
    );
    expect(jellyfin.writes()).toHaveLength(100);
  });

  it('sends no mark while the check cannot be read, and goes on when it can', async () => {
    const client = await open();
    jellyfin.before = () => 'lost';
    await expect(client.updateUserData(user.Id, 'title', { Played: true })).rejects.toThrow(
      'media_offline',
    );
    expect(jellyfin.writes()).toEqual([]);
    jellyfin.before = () => undefined;
    await client.updateUserData(user.Id, 'title', { Played: true });
    expect(jellyfin.writes()).toHaveLength(1);
  });

  it('stops when Jellyfin is disconnected or set to another address', async () => {
    const client = await open();
    connected.jellyfin = false;
    expect(await client.recheck()).toMatchObject({ refusal: { code: 'not_connected' } });
    connected.jellyfin = true;
    const second = await open(2);
    const moved = jellyfin.url;
    jellyfin.url = emby.url;
    expect(await second.recheck()).toMatchObject({ refusal: { code: 'changed' } });
    jellyfin.url = moved;
  });

  it('is not given again once a mark went out, but is while none did', async () => {
    const first = await open();
    const second = await open();
    await expect(first.updateUserData(user.Id, 'title', { Played: true })).rejects.toThrow(
      StepSentTwiceError,
    );
    jellyfin.before = ({ method }) => (method === 'POST' ? 'lost_answer' : undefined);
    await expect(second.updateUserData(user.Id, 'title', { Played: true })).rejects.toThrow();
    await expect(gate.openTransfer(step(), false)).rejects.toThrow(StepSentTwiceError);
    expect(jellyfin.writes()).toHaveLength(1);
  });

  describe('while the API description is read before the first mark', () => {
    /** Runs `then` between the check of the gate and the request with the mark. */
    const during = (then: () => Promise<unknown>) => {
      jellyfin.before = async ({ path }) => {
        if (path.startsWith('/api-docs')) await then();
      };
    };

    it('a check that refuses still stops the mark', async () => {
      const client = await open();
      during(async () => {
        user.Policy!.EnabledFolders = ['series'];
        expect(await client.recheck()).toMatchObject({ refusal: { code: 'changed' } });
      });
      const error = await client.updateUserData(user.Id, 'title', { Played: true }).catch((e) => e);
      const refused: GateRefused = error as MarkRefusedError;
      expect(error).toBeInstanceOf(MarkRefusedError);
      expect(refused.refusal).toEqual(changed(true));
      expect(jellyfin.writes()).toEqual([]);
    });

    it('a newer client of the same step still stops the mark', async () => {
      const first = await open();
      let second: TransferClient | undefined;
      during(async () => {
        second ??= await open();
      });
      await expect(first.updateUserData(user.Id, 'title', { Played: true })).rejects.toThrow(
        StepSentTwiceError,
      );
      expect(jellyfin.writes()).toEqual([]);
      await second!.updateUserData(user.Id, 'title', { Played: true });
      expect(jellyfin.writes()).toHaveLength(1);
    });
  });

  describe('gives errors of the server on as the carried client threw them', () => {
    const title: MediaItem = { Id: 'title', Type: 'Movie' };
    const readers = async () => [
      await open(),
      value(await gate.openTransferReader(targetOf('jellyfin', user))),
    ];

    it('a changed catalog', async () => {
      const candidate = {
        ...title,
        JellyportLibraryIds: ['f'.repeat(32)],
        JellyportLibraryConfigHash: '0'.repeat(64),
      };
      for (const reader of await readers()) {
        const error = await reader.destinationItems(user.Id, [candidate]).catch((e) => e);
        expect(error).toBeInstanceOf(CatalogChangedError);
      }
    });

    it.each([401, 403, 500])('a %i, for a read and for a mark', async (status) => {
      const [client, reader] = (await readers()) as [TransferClient, TransferReader];
      await client.migrationCapabilities();
      await client.recheck();
      jellyfin.before = () => status;
      for (const run of [
        () => client.destinationItems(user.Id, [title]),
        () => reader.destinationItems(user.Id, [title]),
        () => client.updateUserData(user.Id, 'title', { Played: true }),
      ]) {
        const error = await run().then(
          () => null,
          (e: unknown) => e,
        );
        expect(error).toBeInstanceOf(MediaError);
        expect(error).toHaveProperty('statusCode', status);
      }
    });
  });

  it('reads flags to settle a copy, also of an account that was renamed', async () => {
    const target = targetOf('jellyfin', user);
    user.Name = 'renamed';
    const title: MediaItem = { Id: 'title', Type: 'Movie' };
    jellyfin.items = [title];
    jellyfin.marks.set(`${user.Id}/title`, { Played: true });
    const reader = value(await gate.openTransferReader(target));
    expect(reader).not.toHaveProperty('updateUserData');
    expect(await reader.destinationItems(user.Id, [title])).toMatchObject([
      { Id: 'title', UserData: { Played: true } },
    ]);
    await expect(reader.destinationItems('another', [title])).rejects.toThrow();
    jellyfin.server_id = 'other';
    expect(await gate.openTransferReader(target)).toMatchObject({
      refusal: { code: 'wrong_server' },
    });
  });

  it('says whether single marks are safe before anything is made', async () => {
    expect(await gate.marksSafe()).toEqual({ ok: true, value: undefined });
    const unsafe = { code: 'marks_not_safe', facts: { pair: null, copy: null } };
    jellyfin.contract = { paths: {} };
    expect(await gate.marksSafe()).toEqual({ ok: false, refusal: unsafe });
    jellyfin.before = ({ path }) => (path.startsWith('/api-docs') ? 403 : undefined);
    expect(await gate.marksSafe()).toEqual({ ok: false, refusal: unsafe });
    jellyfin.before = ({ path }) => (path.startsWith('/api-docs') ? 'lost' : undefined);
    expect(await gate.marksSafe()).toMatchObject({ refusal: { code: 'media_offline' } });
  });
});

describe('an observe-only start', () => {
  it('reads, and lets no write through', async () => {
    const user = jellyfin.add(NAME, { password: PASSWORD });
    const target = targetOf('jellyfin', user);
    const plan = await planned(target, false);
    const template = value(await gate.planTemplate(target));
    const free = value(await gate.nameFree(1, 'new', false));
    recorded = { name: 'new', password: PASSWORD };
    const observing = makeGate({ observe_only: true });
    const refused = { state: 'not_sent', refusal: { code: 'observe_only', facts: {} } };
    expect(await observing.accounts('jellyfin')).toMatchObject({ whole: true });
    expect(await observing.marksSafe()).toMatchObject({ ok: true });
    expect(await observing.switchAccount(committed('turn_off', target), plan)).toEqual(refused);
    expect(await observing.applyTemplate(committed('apply_template', target), template)).toEqual(
      refused,
    );
    expect(
      await observing.makeAccount(committed('make_account', makeTarget('new')), free, recorded),
    ).toEqual(refused);
    const client = value(
      await observing.openTransfer(
        committed('copy', { from: targetOf('emby', emby.add(NAME)), to: target }),
        false,
      ),
    );
    expect(await client.recheck()).toMatchObject({ refusal: { code: 'observe_only' } });
    await expect(client.updateUserData(user.Id, 'title', { Played: true })).rejects.toThrow(
      'observe_only',
    );
    expect([...jellyfin.writes(), ...emby.writes()]).toEqual([]);
  });

  it('sends no proof by signing in, so a make stays unknown', async () => {
    jellyfin.add(NAME, { password: PASSWORD });
    const observing = makeGate({ observe_only: true });
    const { outcome } = await observing.settleMake(
      makeTarget(),
      { name: NAME, password: PASSWORD },
      '2026-10-01T11:00:00.000Z',
      null,
    );
    expect(outcome).toMatchObject({ state: 'unknown', refusal: { code: 'result_unknown' } });
    expect(jellyfin.writes()).toEqual([]);
  });
});

describe('clients that do not use the transport of the gate, as in the demo', () => {
  const client_factory: ClientFactory = (url, key, kind) => new MediaClient(url, key, kind);

  it('are held to the same rules', async () => {
    const pretend = makeGate({ client_factory });
    const target = targetOf('emby', emby.add(NAME));
    const plan = await planned(target, false, pretend);
    const step = committed('turn_off', target);
    expect(await pretend.switchAccount(step, plan)).toMatchObject({ state: 'done' });
    await expect(pretend.switchAccount(step, plan)).rejects.toThrow(StepSentTwiceError);

    const user = jellyfin.add(NAME, { password: PASSWORD });
    const copy = committed(
      'copy',
      { from: target, to: targetOf('jellyfin', user) } as StepTargets['copy'],
      2,
    );
    const client = value(await pretend.openTransfer(copy, false));
    await client.updateUserData(user.Id, 'title', { Played: true });
    await expect(pretend.openTransfer(copy, false)).rejects.toThrow(StepSentTwiceError);

    const settle = (password: string) =>
      pretend.settleMake(
        makeTarget(),
        { name: NAME, password: secret(password) },
        '2026-10-01T11:00:00.000Z',
        null,
      );
    expect((await settle(PASSWORD)).outcome.state).toBe('done');
    expect((await settle('wrong')).outcome).toMatchObject({ refusal: { code: 'name_appeared' } });
  });

  it('write nothing in an observe-only start, the sign-in proof included', async () => {
    const user = jellyfin.add(NAME, { password: PASSWORD });
    const target = targetOf('jellyfin', user);
    const plan = await planned(target, false);
    const observing = makeGate({ client_factory, observe_only: true });
    expect(await observing.switchAccount(committed('turn_off', target), plan)).toMatchObject({
      refusal: { code: 'observe_only' },
    });
    const { outcome } = await observing.settleMake(
      makeTarget(),
      { name: NAME, password: PASSWORD },
      '2026-10-01T11:00:00.000Z',
      null,
    );
    expect(outcome.state).toBe('unknown');
    expect(jellyfin.writes()).toEqual([]);
  });
});

describe('Jellyport was linked to another server after the step was committed', () => {
  /** A copy of the old server: the same accounts and names, another ID, the same address. */
  const relink = () => {
    for (const [name, server] of [
      ['jellyfin', jellyfin],
      ['emby', emby],
    ] as const)
      server.server_id = linkedIds[name] = `new-${name}`;
  };
  const refused = (server: MediaServer) => ({
    refusal: { code: 'wrong_server', facts: { server } },
  });

  it('no write goes to it', async () => {
    const river = targetOf('jellyfin', jellyfin.add(NAME));
    const source = targetOf('emby', emby.add(NAME));
    const off = await planned(river, false);
    const emby_off = await planned(source, false);
    const plan = value(await gate.planTemplate(river));
    const free = value(await gate.nameFree(1, 'new', false));
    recorded = { name: 'new', password: PASSWORD };
    relink();
    const not_sent = (server: MediaServer) => ({ state: 'not_sent', ...refused(server) });
    expect(await gate.switchAccount(committed('turn_off', river, 1), off)).toEqual(
      not_sent('jellyfin'),
    );
    expect(await gate.switchAccount(committed('turn_off', source, 2), emby_off)).toEqual(
      not_sent('emby'),
    );
    expect(await gate.applyTemplate(committed('apply_template', river, 3), plan)).toEqual(
      not_sent('jellyfin'),
    );
    const old = { ...makeTarget('new'), server_id: river.server_id };
    expect(await gate.makeAccount(committed('make_account', old, 4), free, recorded)).toEqual(
      not_sent('jellyfin'),
    );
    expect(
      await gate.openTransfer(committed('copy', { from: source, to: river }, 5), false),
    ).toEqual({ ok: false, ...refused('jellyfin') });
    expect([...jellyfin.writes(), ...emby.writes()]).toEqual([]);
  });

  it('nothing is settled by reading it', async () => {
    const account = jellyfin.add(NAME, { password: PASSWORD });
    const river = targetOf('jellyfin', account);
    const make = makeTarget();
    const off = await planned(river, false);
    const plan = value(await gate.planTemplate(river));
    expect(await gate.applyTemplate(committed('apply_template', river), plan)).toMatchObject({
      state: 'done',
    });
    const before = jellyfin.writes().length;
    relink();
    minutes(60);
    expect(await gate.settleTemplate(river, plan, SENT)).toEqual(result_unknown);
    expect(await gate.settleSwitch(river, off, SENT)).toEqual(result_unknown);
    const login = { name: NAME, password: PASSWORD };
    expect((await gate.settleMake(make, login, SENT, null)).outcome).toEqual(result_unknown);
    expect(await gate.openTransferReader(river)).toEqual({ ok: false, ...refused('jellyfin') });
    expect(jellyfin.writes()).toHaveLength(before);
  });
});
