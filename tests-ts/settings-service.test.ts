/**
 * Setup, through the real records, and the real gate, sign-in client and Discord module against the
 * test world. The world fails a test that wrote anything, and each test looks at that list too.
 */
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AccountRead,
  DiscordConnection,
  MediaGate,
  NewWork,
  Occasion,
  PersonRead,
  Reading,
  Records,
  SessionStillGood,
  SettingValues,
  StepTargets,
  WorkProgress,
} from '../server/contracts.js';
import { openRecords } from '../server/db/index.js';
import { makeDiscord } from '../server/discord/index.js';
import type {
  BackupStatus,
  DiscordId,
  PersonId,
  PlanId,
  PlanSettings,
  RouteBodies,
  Secret,
  ServerAccountId,
  ServerId,
  Slot,
  Switch,
} from '../server/http/answers.js';
import { Refused } from '../server/http/errors.js';
import { createMediaGate } from '../server/media-gate.js';
import { MediaWorkload } from '../server/media-workload.js';
import { smallerPlan } from '../server/people/facts.js';
import { matches } from '../server/people/matches.js';
import { lossOf, needsOf, situationOf, worldOf } from '../server/people/questions.js';
import { seenOfPerson, seenOfSetting, type SeenSetting } from '../server/people/seen.js';
import { refuse } from '../server/refuse.js';
import {
  SETTINGS_BODIES,
  SettingsService,
  type SettingsOptions,
} from '../server/settings-service.js';
import { startMediaServer } from './fixtures/media-stand-in.js';
import { backups, CURRENT } from './fixtures/people-input.js';
import { startWorld, type World } from './fixtures/world.js';

const START = Date.parse('2026-10-01T12:00:00.000Z');
const BEFORE = new Date(START - 3_600_000).toISOString();
const NEW_KEY = 'invented-replacement-key';
const OLD_TOKEN = 'invented-earlier-token' as Secret;
const OLD_SERVER = '900000000000000001' as DiscordId;
const STATUS = { helper: true, folder: true } as BackupStatus;

let world: World;
/** The same pretend servers, at other addresses. */
let moved: Record<'emby' | 'jellyfin', string>;
let records: Records;
let gate: MediaGate;
let discord: ReturnType<typeof makeDiscord>;
let service: SettingsService;
let clock: number;
let unanswered: number;
/** Empty for every test but one. */
let expected_writes: string[];
let run_reading: ReturnType<typeof vi.fn<SettingsOptions['run_reading']>>;
let apply: ReturnType<typeof vi.fn<SettingsOptions['discord']['apply']>>;
const good: SessionStillGood = async () => ({ ok: true, value: undefined });

function make(more: Partial<SettingsOptions> = {}) {
  service = new SettingsService({
    records,
    gate,
    auth_client: world.authClient,
    discord: { apply, lookUp: discord.lookUp },
    run_reading,
    unanswered: () => unanswered,
    backup_status: async () => STATUS,
    role_name: () => null,
    demo: false,
    now: () => clock,
    ...more,
  });
}
const openGate = () => {
  gate = createMediaGate({
    records,
    observe_only: false,
    workload: new MediaWorkload(),
    client_factory: world.clientFactory,
    timeout_ms: 2_000,
  });
};
/** Another address of a pretend server: every request goes on to it as it came. */
async function otherAddress(server: 'emby' | 'jellyfin') {
  const door = createServer((request, response) => {
    const { method, headers, url } = request;
    const onward = httpRequest(world[server].url + url, { method, headers }, (answer) => {
      response.writeHead(answer.statusCode!, answer.headers);
      answer.pipe(response);
    });
    onward.on('error', () => response.destroy());
    request.pipe(onward);
  });
  await world.join(() => ({
    close: () => {
      door.closeAllConnections();
      door.close();
    },
  }));
  await new Promise<void>((resolve) => door.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(door.address() as AddressInfo).port}`;
}
beforeEach(async () => {
  world = await startWorld({ people: 1, movies: 4 });
  moved = { emby: await otherAddress('emby'), jellyfin: await otherAddress('jellyfin') };
  records = await openRecords({ data_dir: world.folders.data, observe_only: false });
  openGate();
  discord = makeDiscord({ observe_only: true });
  clock = START;
  unanswered = 0;
  expected_writes = [];
  run_reading = vi.fn(async () => ({ ok: true as const, value: { at: BEFORE } }));
  apply = vi.fn(async () => ({ ok: true as const, value: undefined }));
  make();
});
afterEach(async () => {
  await service.settled();
  const { writes } = world;
  gate.close();
  await discord.close();
  records.close();
  await world.close();
  expect(writes.map((write) => write.call)).toEqual(expected_writes);
});
async function restart() {
  await service.settled();
  records.close();
  records = await openRecords({ data_dir: world.folders.data, observe_only: false });
  gate.close();
  openGate();
  make();
}

// --- records to start from ---------------------------------------------------------------------

const save = <N extends Exclude<keyof SettingValues, 'first_start'>>(
  name: N,
  value: Partial<SettingValues[N]>,
) =>
  records.change((change) => {
    const next = Array.isArray(value) ? value : { ...change.setting(name), ...value };
    change.saveSetting(name, next as SettingValues[N]);
  });
const roleId = (role: keyof World['discord']['roles']) => world.discord.roles[role] as DiscordId;
const plansWith = (slots: readonly Slot[] = [1, 2, 3]): PlanSettings => ({
  required_role_ids: [roleId('verified'), roleId('tos')],
  plans: (['sloop', 'brigantine', 'galleon'] as const).map((id, i) => ({
    id: id as PlanId,
    name: id,
    role_id: roleId(id),
    slots: slots[i]!,
  })),
});
function pair() {
  save('signin', { state: 'configured' });
  save('jellyfin', {
    state: 'connected',
    url: world.jellyfin.url,
    key: world.jellyfin.key as Secret,
    server_id: world.jellyfin.state.id as ServerId<'jellyfin'>,
    key_name: 'invented',
    public_url: 'https://watch.test',
    template_id: world.jellyfin.template_id as ServerAccountId<'jellyfin'>,
  });
}
const connectEmby = () =>
  save('emby', {
    state: 'connected',
    url: world.emby.url,
    key: world.emby.key as Secret,
    server_id: world.emby.state.id as ServerId<'emby'>,
  });
/** As the first start leaves an old connection whose server never told its ID. */
const carryEmby = () =>
  save('emby', {
    state: 'not_connected',
    url: world.emby.url,
    key: world.emby.key as Secret,
    server_id: null,
  });
const connectDiscord = (more: Partial<DiscordConnection> = {}) =>
  save('discord', {
    on: true,
    token: world.discord.token as Secret,
    application_id: world.discord.application_id as DiscordId,
    server_id: world.discord.server_id as DiscordId,
    ...more,
  });
const readDiscord = (minutes_ago = 1, more: object = {}) =>
  records.change((change) => {
    const at = new Date(clock - minutes_ago * 60_000).toISOString();
    change.saveReading({
      service: 'discord',
      scope: 'scope-1',
      started_at: at,
      finished_at: at,
      baseline_at: BEFORE,
      first_at: BEFORE,
      code: null,
      ...more,
    });
  });
/** The accounts of a media server were read, or the reason why not. */
const readMedia = (server: 'emby' | 'jellyfin', at: string | null, code: Reading['code'] = null) =>
  records.change((change) =>
    change.saveReading({
      service: server,
      scope: null,
      started_at: at,
      finished_at: at,
      baseline_at: null,
      first_at: null,
      code,
    }),
  );
const bothOn = () =>
  save('switches', {
    make: { on_since: BEFORE, ever_on: true },
    turn_off: { on_since: BEFORE, ever_on: true },
  });
/** Everything connected and read, and both switches on. */
function everything() {
  pair();
  connectEmby();
  connectDiscord();
  save('plans', plansWith());
  save('folders', world.folder_pairs);
  readDiscord();
  readMedia('emby', BEFORE);
  readMedia('jellyfin', BEFORE);
  bothOn();
}
/** An ID of Jellyfin as it can also be written. */
const dashed = (id: string) =>
  id.replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-').toUpperCase();
let members = 0;
type Member = Partial<Omit<PersonRead, 'discord_id'>>;
const person = (more: Member = {}): PersonId =>
  records.change((change) =>
    change.readPerson({
      discord_id: String(800_000 + ++members) as DiscordId,
      name: `member-${members}`,
      nickname: null,
      display_name: null,
      joined_at: BEFORE,
      name_changed_at: null,
      in_server: true,
      roles: [],
      plan: null,
      plan_was: null,
      plan_smaller: false,
      plan_smaller_accounts: null,
      plan_changed_at: null,
      qualifies: false,
      qualifies_changed_at: null,
      ever_qualified: false,
      ...more,
    }),
  );
const account = (server: 'emby' | 'jellyfin', owner: PersonId, slot: Slot) =>
  records.change((change) => {
    const id = change.readAccount({
      server,
      server_id: world[server].state.id,
      account_id: `account-${owner}-${slot}`,
      name: `account-${owner}-${slot}`,
      protected: false,
      last_seen_at: BEFORE,
      missing_since: null,
      is_on: true,
    } as AccountRead);
    change.linkAccount(id, owner, slot);
    return id;
  });
function automatic(kind: Switch, held = false) {
  const both = {
    person_id: person(),
    by: 'automatic',
    occasion: BEFORE as Occasion,
    held,
  } as const;
  const work: NewWork =
    kind === 'make'
      ? { ...both, kind, asked: { accounts: [] } }
      : { ...both, kind, asked: { accounts: [], because: 'plan' } };
  const made = records.change((change) => change.createWork(work));
  if (made.how !== 'created') throw new Error(made.how);
  return made.work.id;
}
const move = (id: ReturnType<typeof automatic>, state: 'running' | 'waiting') =>
  records.change((change) =>
    change.moveWork(id, { state, waits_for: null, code: null, finished_at: null } as Extract<
      WorkProgress,
      { finished_at: null }
    >),
  );
/** Waiting work of which one request went out. */
function partlySent() {
  const id = automatic('turn_off');
  const key = { work_id: id, n: 0, attempt: 1 };
  const facts = { item: 0, planned: null, is_on: null };
  const target: StepTargets['turn_off'] = {
    server: 'jellyfin',
    server_id: 'jellyfin-1' as ServerId<'jellyfin'>,
    account_id: 'account-1' as ServerAccountId<'jellyfin'>,
    name: 'account-1',
  };
  move(id, 'running');
  records.change((change) => {
    change.addStep(key, 'turn_off', facts);
    change.markSent({ key, action: 'turn_off', target, facts, login: null });
    change.settleStep<'turn_off'>(key, { state: 'done', value: facts });
  });
  move(id, 'waiting');
  return id;
}

// --- calling ------------------------------------------------------------------------------------

const seen = (name: SeenSetting) => seenOfSetting(name, records.setting(name));
type Fields<R extends keyof typeof SETTINGS_BODIES> = Omit<RouteBodies[R], 'seen'>;
/** As the route does it: the body is read first. */
const body = <R extends keyof typeof SETTINGS_BODIES>(
  route: R,
  name: SeenSetting,
  fields: object,
) => SETTINGS_BODIES[route]({ seen: seen(name), ...fields });

const jellyfin = (more: object = {}, still = good) => {
  const { url, public_url, template_id } = records.setting('jellyfin');
  const fields = { url, key: null, public_url, template_id, ...more };
  return service.saveJellyfin(body('PUT /api/settings/jellyfin', 'jellyfin', fields), still);
};
const emby = (more: object = {}, still = good) =>
  service.saveEmby(
    body('PUT /api/settings/emby', 'emby', { url: world.emby.url, key: null, ...more }),
    still,
  );
const chat = (more: object = {}, still = good) => {
  const { on, server_id } = records.setting('discord');
  const fields = { on, server_id, token: null, ...more };
  return service.saveDiscord(body('PUT /api/settings/discord', 'discord', fields), still);
};
const plans = (value: PlanSettings, still = good) =>
  service.savePlans(body('PUT /api/settings/plans', 'plans', value), still);
const flip = (which: Switch, on: boolean) =>
  service.setSwitch(body('PUT /api/settings/switches', 'switches', { switch: which, on }));
const disconnect = () =>
  service.disconnectEmby(body('POST /api/settings/emby/disconnect', 'emby', {}));
const forget = (server_id: string = world.emby.state.id) =>
  service.forgetEmby(body('POST /api/settings/emby/forget', 'emby', { server_id }));

const YES = { ok: true, value: undefined };
const refusal = (code: string, facts: object = {}) => ({ ok: false, refusal: { code, facts } });
const all = () =>
  (['jellyfin', 'emby', 'discord', 'plans', 'switches', 'backups', 'folders'] as const).map(
    (name) => records.setting(name),
  );
const history = () =>
  records
    .history({ before: null, person_id: null, find: null, limit: 100 })
    .map(({ code, facts, person_id }) => ({ code, facts, person_id }))
    .reverse();
const isOn = () => {
  const switches = records.setting('switches');
  return { make: switches.make.on_since, turn_off: switches.turn_off.on_since };
};
const OFF = { make: null, turn_off: null };
const ON = { make: BEFORE, turn_off: BEFORE };
const baseline = () => records.view().readings.discord?.baseline_at ?? null;

// ================================================================================================

describe('what a request may bring', () => {
  const ROLE = '700001';
  const PLAN = { id: 'sloop', name: 'Sloop', role_id: ROLE, slots: 1 };
  const TIMES = { jellyfin: { hour: 3, minute: 0 }, emby_history: { hour: 5, minute: 0 }, keep: 7 };
  const GOOD = {
    'PUT /api/settings/jellyfin': {
      url: 'http://jellyfin.test',
      key: null,
      public_url: null,
      template_id: null,
    },
    'PUT /api/settings/emby': { url: 'http://emby.test', key: null },
    'PUT /api/settings/discord': { on: true, token: null, server_id: null },
    'PUT /api/settings/plans': { required_role_ids: [], plans: [PLAN] },
    'PUT /api/settings/backups': TIMES,
    'PUT /api/settings/switches': { switch: 'make', on: true },
    'POST /api/settings/emby/disconnect': {},
    'POST /api/settings/emby/forget': { server_id: 'old-server' },
    'POST /api/settings/discord/look': { token: null, server_id: null },
  } satisfies { [R in keyof typeof SETTINGS_BODIES]: Fields<R> | object };
  const routes = Object.keys(GOOD) as (keyof typeof GOOD)[];
  const read = (route: keyof typeof GOOD, value: unknown) => {
    try {
      return SETTINGS_BODIES[route](value);
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      return error.refusal;
    }
  };
  const BAD = { code: 'bad_request', facts: {} };

  it.each(routes)('%s takes exactly its own fields', (route) => {
    const value = {
      ...(route === 'POST /api/settings/discord/look' ? {} : { seen: 'seen' }),
      ...GOOD[route],
    };
    expect(read(route, value)).toEqual(value);
    for (const name of Object.keys(value))
      expect(
        read(route, Object.fromEntries(Object.entries(value).filter(([key]) => key !== name))),
      ).toEqual(BAD);
    for (const extra of ['on_since', 'constructor', 'password'])
      expect(read(route, { ...value, [extra]: 'invented-secret-text' })).toEqual(BAD);
    expect(read(route, JSON.parse('{"__proto__":{},"seen":"seen"}'))).toEqual(BAD);
    expect(read(route, null)).toEqual(BAD);
  });

  it.each<[keyof typeof GOOD, object]>([
    ['PUT /api/settings/jellyfin', { url: 'http://user:pass@jellyfin.test' }],
    ['PUT /api/settings/jellyfin', { url: '' }],
    ['PUT /api/settings/jellyfin', { public_url: 'ftp://watch.test' }],
    ['PUT /api/settings/jellyfin', { key: false }],
    ['PUT /api/settings/jellyfin', { key: '' }],
    ['PUT /api/settings/emby', { url: 'http://emby.test/?key=invented' }],
    ['PUT /api/settings/discord', { on: 'true' }],
    ['PUT /api/settings/discord', { server_id: 700001 }],
    ['PUT /api/settings/switches', { switch: 'toString' }],
    ['PUT /api/settings/switches', { on: 1 }],
    ...[0, 4, 1.5, '1', null].map(
      (slots) =>
        ['PUT /api/settings/plans', { plans: [{ ...PLAN, slots }] }] as [keyof typeof GOOD, object],
    ),
    ['PUT /api/settings/plans', { plans: [{ ...PLAN, billing: true }] }],
    ['PUT /api/settings/plans', { plans: [{ ...PLAN, name: '' }] }],
    ['PUT /api/settings/plans', { required_role_ids: ['everyone'] }],
    ...[-1, 24, 1.5, '3', null].map(
      (hour) =>
        ['PUT /api/settings/backups', { jellyfin: { hour, minute: 0 } }] as [
          keyof typeof GOOD,
          object,
        ],
    ),
    ...[-1, 60, '15'].map(
      (minute) =>
        ['PUT /api/settings/backups', { emby_history: { hour: 1, minute } }] as [
          keyof typeof GOOD,
          object,
        ],
    ),
    ...[0, -1, 1.5, '7', 366].map(
      (keep) => ['PUT /api/settings/backups', { keep }] as [keyof typeof GOOD, object],
    ),
  ])('%s refuses %j', (route, wrong) => {
    expect(read(route, { seen: 'seen', ...GOOD[route], ...wrong })).toEqual(BAD);
  });
});

describe('Emby', () => {
  it('is connected after a test, keeps the saved key when none is typed, and shows no key', async () => {
    pair();
    expect(await emby()).toEqual(refusal('bad_request'));
    expect(await emby({ key: world.emby.key })).toEqual(YES);
    expect(records.setting('emby')).toEqual({
      state: 'connected',
      url: world.emby.url,
      key: world.emby.key,
      server_id: world.emby.state.id,
    });
    expect(run_reading.mock.calls).toEqual([['emby']]);
    expect(await emby()).toEqual(YES);
    expect(records.setting('emby').key).toBe(world.emby.key);
    expect(history().at(0)).toEqual({
      person_id: null,
      code: 'settings_saved',
      facts: { setting: 'emby' },
    });
  });

  it.each([
    ['the same address', false, false],
    ['another address', true, false],
    ['the same address after a disconnect', false, true],
    ['another address after a disconnect', true, true],
  ])('a different server under %s is refused', async (_where, elsewhere, disconnected) => {
    everything();
    const owner = person();
    const id = account('emby', owner, 1);
    if (disconnected) expect(disconnect()).toEqual(YES);
    const before = all();
    world.emby.state.id = 'another-emby-server';
    expect(
      await emby({ url: elsewhere ? moved.emby : world.emby.url, key: world.emby.key }),
    ).toEqual(refusal('wrong_server', { server: 'emby' }));
    expect(all()).toEqual(before);
    expect(records.account(id)?.person_id).toBe(owner);
  });

  it.each([
    ['the saved key', null],
    ['a typed key', NEW_KEY],
  ])('%s is not sent to a different server at a new address', async (_which, key) => {
    everything();
    const before = all();
    const stranger = await startMediaServer('emby');
    try {
      expect(await emby({ url: stranger.url, key })).toEqual(
        refusal('wrong_server', { server: 'emby' }),
      );
      // It was asked who it is, and nothing it received holds a key.
      expect(stranger.requests.map((request) => request.path)).toEqual(['/System/Info/Public']);
      const received = JSON.stringify(stranger.requests);
      expect(received).not.toContain(world.emby.key);
      expect(received).not.toContain(NEW_KEY);
      expect(all()).toEqual(before);

      // The right server at that address is saved, and gets the key.
      stranger.server_id = world.emby.state.id;
      expect(await emby({ url: stranger.url, key })).toEqual(YES);
      expect(records.setting('emby')).toEqual({
        state: 'connected',
        url: stranger.url,
        key: key ?? world.emby.key,
        server_id: world.emby.state.id,
      });
      expect(JSON.stringify(stranger.requests)).toContain(key ?? world.emby.key);
    } finally {
      await service.settled();
      await stranger.close();
    }
  });

  it('without a saved server ID, the saved key goes to no other address', async () => {
    pair();
    carryEmby();
    const before = all();
    const other = await startMediaServer('emby');
    try {
      expect(await emby({ url: other.url })).toEqual(refusal('bad_request'));
      expect(other.requests).toEqual([]);
      expect(all()).toEqual(before);
      // With the key typed again it is the owner who says where it goes.
      expect(await emby({ url: other.url, key: NEW_KEY })).toEqual(YES);
      expect(records.setting('emby')).toMatchObject({ url: other.url, key: NEW_KEY });
    } finally {
      await service.settled();
      await other.close();
    }
  });

  it('without a saved server ID, the same address is saved and gets its ID', async () => {
    pair();
    carryEmby();
    expect(await emby()).toEqual(YES);
    expect(records.setting('emby')).toEqual({
      state: 'connected',
      url: world.emby.url,
      key: world.emby.key,
      server_id: world.emby.state.id,
    });
  });

  it('a reading that throws at once does not fail a save', async () => {
    everything();
    save('folders', []);
    run_reading.mockImplementation(() => {
      throw new Error('private');
    });
    expect(await emby({ url: moved.emby })).toEqual(YES);
    expect(records.setting('emby').url).toBe(moved.emby);
    await service.settled();
    expect(run_reading.mock.calls).toEqual([['emby']]);
    expect(records.setting('folders')).toEqual(world.folder_pairs);
  });

  it('our own Jellyfin is not taken for an Emby', async () => {
    pair();
    world.emby.state.id = world.jellyfin.state.id;
    expect(await emby({ key: world.emby.key })).toEqual(
      refusal('wrong_server', { server: 'emby' }),
    );
    expect(records.setting('emby').state).toBe('not_connected');
  });

  it('the same server at a new address keeps people, links, work and switches, also after moves and restarts', async () => {
    everything();
    const id = account('emby', person(), 1);
    const work = automatic('turn_off');
    const link = records.account(id);
    for (const url of [moved.emby, world.emby.url, moved.emby]) {
      expect(await emby({ url })).toEqual(YES);
      await restart();
      expect(records.setting('emby')).toMatchObject({ url, server_id: world.emby.state.id });
    }
    expect(records.account(id)).toEqual(link);
    expect(records.work(work)?.state).toBe('waiting');
    expect(isOn()).toEqual(ON);
  });

  it.each([
    ['gone', 'media_offline'],
    ['refuses the key', 'media_refused'],
    ['fails with a text', 'media_offline'],
  ])('a server that is %s leaves everything as it was', async (how, code) => {
    everything();
    const before = all();
    if (how === 'gone') await world.emby.stop();
    if (how === 'fails with a text')
      world.inject({
        service: 'emby',
        call: 'info',
        times: Infinity,
        fault: { kind: 'status', status: 503, body: { message: 'private-text-of-the-server' } },
      });
    const key = how === 'refuses the key' ? NEW_KEY : world.emby.key;
    const result = await emby({ url: moved.emby, key });
    expect(result).toEqual(refusal(code, { server: 'emby' }));
    expect(JSON.stringify(result)).not.toMatch(/private|invented/);
    expect(all()).toEqual(before);
    expect(run_reading).not.toHaveBeenCalled();
  });

  it('what was saved during a slow test stays: another group is kept, the same one is `changed`', async () => {
    everything();
    const during = (then: () => void) =>
      world.inject({
        service: 'emby',
        call: 'info',
        fault: { kind: 'meanwhile', when: 'after', do: then },
      });
    during(() => save('backups', { keep: 9 }));
    expect(await emby({ url: moved.emby })).toEqual(YES);
    expect(records.setting('backups').keep).toBe(9);
    during(() => save('emby', { key: NEW_KEY as Secret }));
    const result = await emby({ url: world.emby.url });
    expect(result).toEqual(refusal('changed', { seen: seen('emby'), account: null, is_on: null }));
    expect(records.setting('emby')).toMatchObject({ url: moved.emby, key: NEW_KEY });
  });

  it('an old page is refused before anything is asked', async () => {
    everything();
    const old = body('PUT /api/settings/emby', 'emby', { url: moved.emby, key: null });
    save('emby', { url: moved.emby });
    const asked = world.calls.length;
    expect(await service.saveEmby(old, good)).toMatchObject(refusal('changed'));
    expect(world.calls).toHaveLength(asked);
  });
});

describe('a session that ended while the test ran', () => {
  const ended: SessionStillGood = async () => ({ ok: false, refusal: refuse('signed_out') });
  it('saves nothing', async () => {
    everything();
    const before = all();
    const other = plansWith();
    const swapped = {
      ...other,
      required_role_ids: [world.discord.gateway.ids.admin as DiscordId],
    };
    const lines = history();
    for (const attempt of [
      () => emby({ url: moved.emby }, ended),
      () => jellyfin({ url: moved.jellyfin }, ended),
      () => chat({}, ended),
      () => plans(swapped, ended),
    ])
      expect(await attempt()).toEqual(refusal('signed_out'));
    expect(all()).toEqual(before);
    expect(history()).toEqual(lines);
    expect(run_reading).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
  });
});

describe('Jellyfin', () => {
  it('saves a new address, public address and key, and keeps what is not typed', async () => {
    everything();
    world.jellyfin.state.keys.set(NEW_KEY, 'Second key');
    expect(await jellyfin({ url: moved.jellyfin, key: NEW_KEY, public_url: null })).toEqual(YES);
    expect(records.setting('jellyfin')).toEqual({
      state: 'connected',
      url: moved.jellyfin,
      key: NEW_KEY,
      server_id: world.jellyfin.state.id,
      key_name: 'Second key',
      public_url: null,
      template_id: world.jellyfin.template_id,
    });
    expect(await jellyfin({ public_url: 'https://watch.test' })).toEqual(YES);
    expect(records.setting('jellyfin')).toMatchObject({
      key: NEW_KEY,
      public_url: 'https://watch.test',
    });
    expect(isOn()).toEqual(ON);
    expect(run_reading).toHaveBeenCalledWith('jellyfin');
  });

  it('a different server, a wrong key and an outage leave everything as it was', async () => {
    everything();
    const before = all();
    expect(await jellyfin({ key: NEW_KEY })).toEqual(
      refusal('media_refused', { server: 'jellyfin' }),
    );
    const real = world.jellyfin.state.id;
    world.jellyfin.state.id = 'another-jellyfin-server';
    const asked = world.calls.length;
    expect(await jellyfin()).toEqual(refusal('wrong_server', { server: 'jellyfin' }));
    // The saved key was not sent to it.
    expect(world.calls.slice(asked).map((call) => call.call)).toEqual(['public_info']);
    world.jellyfin.state.id = real;
    await world.jellyfin.stop();
    expect(await jellyfin()).toEqual(refusal('media_offline', { server: 'jellyfin' }));
    expect(all()).toEqual(before);
  });

  it('a new template must be usable on this server; one that was saved before does not block', async () => {
    everything();
    const { state, template_id } = world.jellyfin;
    const others = [...state.accounts.values()].filter((one) => one.id !== template_id);
    const admin = others.find((one) => one.policy.IsAdministrator)!;
    const plain = others.find((one) => !one.policy.IsAdministrator)!;
    plain.policy.IsDisabled = true;
    for (const id of ['nobody', admin.id, plain.id])
      expect(await jellyfin({ template_id: id })).toEqual(refusal('template_unusable'));
    expect(records.setting('jellyfin').template_id).toBe(template_id);
    plain.policy.IsDisabled = false;
    expect(await jellyfin({ template_id: plain.id })).toEqual(YES);
    plain.policy.IsDisabled = true;
    expect(await jellyfin({ public_url: null })).toEqual(YES);
    expect((await service.answer()).facts).toContainEqual({ code: 'template_unusable' });
  });

  it('a server that is swapped between the test and the list of templates is refused', async () => {
    everything();
    const { state, template_id } = world.jellyfin;
    const other = [...state.accounts.values()].find(
      (one) => one.id !== template_id && !one.policy.IsAdministrator && !one.policy.IsDisabled,
    )!;
    const before = all();
    world.inject({
      service: 'jellyfin',
      call: 'keys',
      fault: {
        kind: 'meanwhile',
        when: 'after',
        do: () => (state.id = 'another-jellyfin-server'),
      },
    });
    expect(await jellyfin({ template_id: other.id })).toEqual(
      refusal('wrong_server', { server: 'jellyfin' }),
    );
    expect(all()).toEqual(before);
  });

  it('a template ID with dashes is the same as one without', async () => {
    everything();
    const { state, template_id } = world.jellyfin;
    expect(dashed(template_id)).not.toBe(template_id);
    save('jellyfin', { template_id: dashed(template_id) as ServerAccountId<'jellyfin'> });
    expect((await service.answer()).facts).toEqual([]);
    const other = [...state.accounts.values()].find(
      (one) => one.id !== template_id && !one.policy.IsAdministrator && !one.policy.IsDisabled,
    )!;
    expect(await jellyfin({ template_id: dashed(other.id) })).toEqual(YES);
    // It is saved as Jellyfin lists it, whatever form was given: the make and the gate ask the
    // server for the template by the saved ID, and compare it as it is.
    expect(records.setting('jellyfin').template_id).toBe(other.id);
    // The same one, written otherwise, is no new choice.
    other.policy.IsDisabled = true;
    expect(await jellyfin({ template_id: other.id })).toEqual(YES);
    expect(await jellyfin({ template_id: dashed(other.id) })).toEqual(YES);
    expect(records.setting('jellyfin').template_id).toBe(other.id);
  });

  it('a library scan is no failed test', async () => {
    everything();
    world.jellyfin.state.tasks = [{ Key: 'RefreshLibrary', State: 'Running' }];
    expect(await jellyfin()).toEqual(YES);
  });

  it('is not paired from here', async () => {
    expect(await jellyfin({ url: world.jellyfin.url, key: world.jellyfin.key })).toEqual(
      refusal('setup_needed'),
    );
  });
});

describe('Discord', () => {
  it('is checked with its token and server before it is saved', async () => {
    connectDiscord({ on: false, token: OLD_TOKEN, application_id: null });
    const before = all();
    const token = world.discord.token;
    expect(await chat({ on: true })).toEqual(refusal('discord_refused'));
    expect(await chat({ on: true, token, server_id: OLD_SERVER })).toEqual(
      refusal('discord_refused'),
    );
    expect(await chat({ on: true, token, server_id: null })).toEqual(refusal('bad_request'));
    await world.discord.stop();
    expect(await chat({ on: true, token })).toEqual(refusal('discord_offline'));
    expect(all()).toEqual(before);
    expect(apply).not.toHaveBeenCalled();
    await world.discord.start();
    expect(await chat({ on: true, token })).toEqual(YES);
    const saved = records.setting('discord');
    expect(saved).toEqual({
      on: true,
      token,
      application_id: world.discord.application_id,
      server_id: world.discord.server_id,
    });
    await service.settled();
    expect(apply.mock.calls).toEqual([[saved]]);
    expect(run_reading.mock.calls).toEqual([['discord']]);
  });

  it('another server turns both switches off in the same save, passes over unsent work and needs a new baseline, also back again', async () => {
    everything();
    const held = automatic('turn_off', true);
    const other = { on: false, server_id: OLD_SERVER };
    expect(await chat(other)).toEqual(YES);
    expect(isOn()).toEqual(OFF);
    expect(records.setting('switches').make.ever_on).toBe(true);
    expect(records.work(held)).toMatchObject({ state: 'done', code: 'changed' });
    expect(records.view().readings.discord).toEqual({
      service: 'discord',
      scope: null,
      started_at: null,
      finished_at: null,
      baseline_at: null,
      first_at: null,
      code: null,
    });
    expect(history()).toEqual([
      { person_id: null, code: 'switch_changed', facts: off('make', 'discord_changed') },
      { person_id: null, code: 'switch_changed', facts: off('turn_off', 'discord_changed') },
      {
        person_id: records.work(held)!.person_id,
        code: 'work_ended',
        facts: { kind: 'turn_off', state: 'done', code: 'changed' },
      },
      { person_id: null, code: 'settings_saved', facts: { setting: 'discord' } },
    ]);
    expect(await chat({ on: true, server_id: world.discord.server_id })).toEqual(YES);
    expect(isOn()).toEqual(OFF);
    expect(flip('make', true)).toEqual(refusal('no_baseline'));
    expect(flip('turn_off', true)).toEqual(refusal('no_baseline'));
  });

  it('another bot token alone, or the same connection again, leaves both switches and their times', async () => {
    everything();
    const work = automatic('make');
    const reading = records.view().readings.discord;
    const switches = records.setting('switches');
    expect(await chat()).toEqual(YES);
    connectDiscord({ token: OLD_TOKEN });
    clock += 60_000;
    expect(await chat({ token: world.discord.token })).toEqual(YES);
    expect(records.setting('discord').token).toBe(world.discord.token);
    expect(records.setting('switches')).toEqual(switches);
    expect(isOn()).toEqual(ON);
    expect(records.view().readings.discord).toEqual(reading);
    expect(records.work(work)?.state).toBe('waiting');
  });

  it('another bot token together with another server or role turns both switches off', async () => {
    everything();
    connectDiscord({ token: OLD_TOKEN, server_id: OLD_SERVER });
    const { token, server_id } = world.discord;
    expect(await chat({ token, server_id })).toEqual(YES);
    expect(isOn()).toEqual(OFF);
    expect(baseline()).toBeNull();

    readDiscord();
    bothOn();
    connectDiscord({ token: OLD_TOKEN });
    expect(await chat({ token })).toEqual(YES);
    expect(isOn()).toEqual(ON);
    expect(await plans({ ...plansWith(), required_role_ids: [roleId('verified')] })).toEqual(YES);
    expect(isOn()).toEqual(OFF);
    expect(baseline()).toBeNull();
  });

  it('switched off, it asks nobody, keeps the token, and no switch can be turned on', async () => {
    everything();
    const asked = world.calls.length;
    expect(await chat({ on: false })).toEqual(YES);
    expect(world.calls).toHaveLength(asked);
    expect(records.setting('discord')).toMatchObject({ on: false, token: world.discord.token });
    expect(isOn()).toEqual(ON);
    await service.settled();
    expect(apply).toHaveBeenCalledOnce();
    expect(run_reading).not.toHaveBeenCalled();
    flip('make', false);
    expect(flip('make', true)).toEqual(refusal('no_baseline'));
  });

  it('really connects after the save, and a failure there does not reach the owner', async () => {
    connectDiscord({ on: false });
    make({ discord });
    run_reading.mockRejectedValue(new Error('private'));
    expect(await chat({ on: true })).toEqual(YES);
    await service.settled();
    expect(world.discord.gateway.traffic.connections).toBe(1);
    expect(run_reading).toHaveBeenCalledOnce();
  });

  it.each([
    ['did not come up', async () => ({ ok: false as const, refusal: refuse('discord_offline') })],
    ['failed in an unknown way', () => Promise.reject(new Error('private'))],
  ])(
    'a connection that %s is followed by a reading, which tells the reason',
    async (_n, answer) => {
      connectDiscord({ on: false });
      readDiscord();
      apply.mockImplementation(answer);
      run_reading.mockImplementation(async () => {
        readDiscord(1, { code: 'discord_refused' });
        return { ok: false, refusal: refuse('discord_refused') };
      });
      expect(await chat({ on: true })).toEqual(YES);
      await service.settled();
      expect(run_reading.mock.calls).toEqual([['discord']]);
      expect((await service.answer()).discord.status.refusal).toEqual(refuse('discord_refused'));
    },
  );

  it('a normal start writes one thing after the save: the empty command list', async () => {
    everything();
    await discord.close();
    discord = makeDiscord({ observe_only: false });
    make({ discord });
    expect(await chat()).toEqual(YES);
    await service.settled();
    expect(world.takeWrites()).toMatchObject([
      { service: 'discord', call: 'set_commands', method: 'PUT', body: [], applied: true },
    ]);
    expected_writes = ['set_commands'];
  });

  it('another token typed while it is off drops the application of the old one', async () => {
    connectDiscord({ on: false });
    expect(await chat()).toEqual(YES);
    expect(records.setting('discord').application_id).toBe(world.discord.application_id);
    expect(await chat({ token: OLD_TOKEN })).toEqual(YES);
    expect(records.setting('discord')).toMatchObject({ token: OLD_TOKEN, application_id: null });
  });

  it('is looked up with a typed or the saved token, without saving anything', async () => {
    const look = (token: string | null, server_id: string | null) =>
      service.look(SETTINGS_BODIES['POST /api/settings/discord/look']({ token, server_id }));
    expect(await look(null, null)).toEqual(refusal('not_connected', { service: 'discord' }));
    const before = all();
    const { token, server_id, application_id, gateway, roles } = world.discord;
    const typed = await look(token, null);
    expect(typed).toMatchObject({
      ok: true,
      value: { application_id, servers: [{ id: server_id }], roles: [] },
    });
    expect(all()).toEqual(before);
    connectDiscord();
    gateway.faults.administratorRole = roles.sloop;
    const found = await look(null, server_id);
    const ids = found.ok ? found.value.roles.map((role) => role.id) : [];
    expect(ids).toContain(roles.brigantine);
    expect(ids).not.toContain(roles.sloop);
    expect(JSON.stringify(found)).not.toContain(token);
  });
});

const off = (which: Switch, because: string) => ({ switch: which, on: false, because });

describe('plans and roles', () => {
  const swap = (change: Partial<PlanSettings>) => ({ ...plansWith(), ...change });
  const withRole = (role_id: DiscordId | null): PlanSettings =>
    swap({
      plans: plansWith().plans.map((plan) => (plan.id === 'sloop' ? { ...plan, role_id } : plan)),
    });

  it('a new role that is missing, an administrator’s or chosen twice is refused', async () => {
    everything();
    const admin = world.discord.gateway.ids.admin as DiscordId;
    world.discord.gateway.faults.administratorRole = admin;
    const before = all();
    for (const role_id of [admin, OLD_SERVER, world.discord.server_id as DiscordId])
      expect(await plans(withRole(role_id))).toEqual(
        refusal('role_missing', { role_ids: [role_id] }),
      );
    expect(await plans(withRole(roleId('galleon')))).toEqual(refusal('bad_request'));
    expect(await plans(withRole(roleId('tos')))).toEqual(refusal('bad_request'));
    const twice = [roleId('tos'), roleId('tos')];
    expect(await plans(swap({ required_role_ids: twice }))).toEqual(refusal('bad_request'));
    expect(all()).toEqual(before);
  });

  it('a list that is empty, names a plan twice or holds odd text is refused', async () => {
    everything();
    const before = all();
    const [one, two] = plansWith().plans;
    for (const list of [
      [],
      [one!, { ...two!, id: 'SLOOP' as PlanId }],
      [one!, { ...two!, name: 'SLOOP' }],
      [{ ...one!, name: ' Sloop' }],
      [{ ...one!, name: 'Slo\nop' }],
      [{ ...one!, id: 'sl/oop' as PlanId }],
    ])
      expect(await plans(swap({ plans: list }))).toEqual(refusal('bad_request'));
    expect(all()).toEqual(before);
  });

  it('a deleted role cannot be chosen, and without Discord none can', async () => {
    everything();
    save('plans', withRole(null));
    world.discord.deleteRole('sloop');
    expect(await plans(withRole(roleId('sloop')))).toEqual(
      refusal('role_missing', { role_ids: [roleId('sloop')] }),
    );
    connectDiscord({ on: false, token: null });
    expect(await plans(withRole(roleId('sloop')))).toEqual(
      refusal('not_connected', { service: 'discord' }),
    );
    // Taking a role away needs nobody.
    expect(await plans(swap({ required_role_ids: [], plans: withRole(null).plans }))).toEqual(YES);
  });

  it.each(['a plan role', 'a required role', 'two roles that change places'])(
    'another choice of %s turns both switches off and needs a new baseline, also back again',
    async (which) => {
      everything();
      const [sloop, brigantine, galleon] = plansWith().plans;
      const next =
        which === 'a plan role'
          ? withRole(world.discord.gateway.ids.admin as DiscordId)
          : which === 'a required role'
            ? swap({ required_role_ids: [roleId('verified')] })
            : swap({
                plans: [
                  { ...sloop!, role_id: brigantine!.role_id },
                  { ...brigantine!, role_id: sloop!.role_id },
                  galleon!,
                ],
              });
      const waiting = automatic('make');
      const held = automatic('make', true);
      const sent = partlySent();
      const running = automatic('turn_off');
      move(running, 'running');
      expect(await plans(next)).toEqual(YES);
      expect(records.setting('plans')).toEqual(next);
      expect(isOn()).toEqual(OFF);
      expect(baseline()).toBeNull();
      // The first reading of this server, and when it was last read, are still true.
      expect(records.view().readings.discord).toMatchObject({ first_at: BEFORE, scope: null });
      for (const id of [waiting, held])
        expect(records.work(id)).toMatchObject({ state: 'done', code: 'changed' });
      expect(records.work(sent)?.state).toBe('waiting');
      expect(records.work(running)?.state).toBe('running');
      expect(run_reading).toHaveBeenCalledWith('discord');
      expect(await plans(plansWith())).toEqual(YES);
      expect(isOn()).toEqual(OFF);
      expect(flip('turn_off', true)).toEqual(refusal('no_baseline'));
    },
  );

  it('leaves the owner’s own work, and passes over what is held for a switch that is off already', async () => {
    everything();
    const person_id = person();
    const made = records.change((change) =>
      change.createWork({
        person_id,
        kind: 'turn_off',
        asked: { accounts: [], because: 'owner' },
        by: 'owner',
        request_id: 'request-1',
      }),
    );
    save('switches', {
      make: { on_since: null, ever_on: true },
      turn_off: { on_since: null, ever_on: true },
    });
    const held = automatic('turn_off', true);
    expect(await plans(swap({ required_role_ids: [roleId('verified')] }))).toEqual(YES);
    expect(records.work(held)).toMatchObject({ state: 'done', code: 'changed' });
    expect(made.how === 'created' && records.work(made.work.id)?.state).toBe('waiting');
    expect(history().filter((line) => line.code === 'switch_changed')).toEqual([]);
  });

  it('a saved role that became an administrator’s stays when something else is saved', async () => {
    everything();
    world.discord.gateway.faults.administratorRole = roleId('sloop');
    const next = swap({
      required_role_ids: [
        ...plansWith().required_role_ids,
        world.discord.gateway.ids.admin as never,
      ],
    });
    expect(await plans(next)).toEqual(YES);
    expect(records.setting('plans').plans[0]!.role_id).toBe(roleId('sloop'));
  });

  it('a changed number changes nobody and gives the count', async () => {
    everything();
    save('plans', plansWith([1, 3, 3]));
    const pays = () =>
      person({
        roles: [roleId('brigantine')],
        plan: 'brigantine' as PlanId,
        plan_was: 'sloop' as PlanId,
        qualifies: true,
        ever_qualified: true,
      });
    const three = pays();
    for (const slot of [1, 2, 3] as const) account('jellyfin', three, slot);
    const two = pays();
    for (const slot of [1, 2] as const) account('jellyfin', two, slot);
    account('emby', two, 2);
    const free = pays();
    for (const slot of [1, 2, 3] as const) account('jellyfin', free, slot);
    records.change((change) => change.setKeep(free, 'free'));
    const lost = person();
    account('jellyfin', lost, 1);
    const held = automatic('turn_off', true);
    const { people, accounts, work, readings } = records.view();
    const above = async () => (await service.answer()).plans.people_above;
    expect(await above()).toBe(0);
    const asked = world.calls.length;
    expect(await plans(plansWith([1, 2, 3]))).toEqual(YES);
    expect(world.calls).toHaveLength(asked);
    expect(await above()).toBe(1);
    expect(await plans(plansWith([1, 1, 3]))).toEqual(YES);
    expect(await above()).toBe(2);
    expect(records.view()).toMatchObject({ people, accounts, work, readings });
    expect(records.view().people.every((one) => !one.plan_smaller)).toBe(true);
    expect(records.work(held)?.state).toBe('held');
    expect(isOn()).toEqual(ON);
    expect(run_reading).not.toHaveBeenCalled();
  });

  describe('a changed number, and what an old decrease left uncovered', () => {
    /** Somebody who came from a Galleon, with an account in each slot. */
    const decreased = (plan: string, ...uncovered: Slot[]) => {
      const facts: Member = {
        roles: [...plansWith().required_role_ids, roleId(plan as 'sloop')],
        plan: plan as PlanId,
        plan_was: 'galleon' as PlanId,
        plan_smaller: true,
        plan_changed_at: BEFORE as Occasion,
        qualifies: true,
        ever_qualified: true,
      };
      const id = person({ ...facts, plan_smaller_accounts: [] });
      const ids = ([1, 2, 3] as const).map((slot) => account('jellyfin', id, slot));
      const listed = uncovered.map((slot) => ids[slot - 1]!);
      const { discord_id } = records.person(id)!;
      records.change((change) =>
        change.readPerson({
          ...records.person(id)!,
          discord_id: discord_id!,
          plan_smaller_accounts: listed,
        }),
      );
      return { id, listed };
    };
    const list = (id: PersonId) => records.person(id)!.plan_smaller_accounts;
    const named = (id: PersonId) =>
      smallerPlan(
        records.person(id)!,
        records.view().accounts,
        records.setting('plans'),
      ).accounts.map((one) => one.id);
    beforeEach(() => {
      everything();
    });

    it('raised and lowered with no reading between, it brings nothing back', async () => {
      const { id, listed } = decreased('brigantine', 3);
      const free = decreased('brigantine', 3);
      records.change((change) => change.setKeep(free.id, 'free'));
      const other = decreased('sloop', 2, 3);
      expect(named(id)).toEqual(listed);
      const before = records.person(id);
      const seen_before = seenOfPerson(records.view(), records.person(id)!);
      expect(await plans(plansWith([1, 3, 3]))).toEqual(YES);
      expect([list(id), list(free.id)]).toEqual([[], []]);
      expect(await plans(plansWith([1, 2, 3]))).toEqual(YES);
      expect([list(id), named(id)]).toEqual([[], []]);
      // Nothing else about them is another, and the number is as it was.
      expect(records.person(id)).toEqual({ ...before, plan_smaller_accounts: [] });
      expect(seenOfPerson(records.view(), records.person(id)!)).not.toBe(seen_before);
      expect(records.person(free.id)!.keep).toBe('free');
      // Whoever has another plan keeps the list.
      expect([list(other.id), named(other.id)]).toEqual([other.listed, other.listed]);
    });

    it('raised to cover one of two, it takes off only that one', async () => {
      const { id, listed } = decreased('sloop', 2, 3);
      expect(await plans(plansWith([2, 2, 3]))).toEqual(YES);
      expect(list(id)).toEqual([listed[1]]);
      expect(await plans(plansWith([1, 2, 3]))).toEqual(YES);
      expect([list(id), named(id)]).toEqual([[listed[1]], [listed[1]]]);
    });

    it('lowered alone, it takes nothing off and adds nothing', async () => {
      const { id, listed } = decreased('brigantine', 3);
      expect(await plans(plansWith([1, 1, 3]))).toEqual(YES);
      expect([list(id), named(id)]).toEqual([listed, listed]);
    });

    it('lowered before a reading saw that a lower slot was emptied, it claims nothing', async () => {
      const { id, listed } = decreased('brigantine', 3);
      const first = records.view().accounts.find((one) => one.person_id === id && one.slot === 1)!;
      const claims = () => {
        const now = new Date(clock).toISOString();
        const view = records.view();
        const input = [view, matches(view, now), CURRENT, backups(), now] as const;
        const it = situationOf(worldOf(...input), records.person(id)!);
        return [
          lossOf(it)!.accounts.map((one) => one.id),
          needsOf(it).some(({ code }) => code === 'lost_plan'),
        ];
      };
      // The question can be asked, and is, until slot 1 is empty.
      save('switches', {
        make: { on_since: null, ever_on: true },
        turn_off: { on_since: null, ever_on: true },
      });
      expect(claims()).toEqual([listed, true]);
      records.change((change) => change.unlinkAccount(first.id));
      expect([list(id), named(id)]).toEqual([listed, []]);
      expect(await plans(plansWith([1, 1, 3]))).toEqual(YES);
      expect([list(id), named(id)]).toEqual([[], []]);
      expect(claims()).toEqual([[], false]);
    });

    it('is shortened in the commit of the save, so not when that is refused', async () => {
      const { id, listed } = decreased('brigantine', 3);
      const meanwhile = { ...plansWith(), plans: [...plansWith().plans].reverse() };
      world.inject({
        service: 'discord',
        call: 'roles',
        fault: { kind: 'meanwhile', when: 'after', do: () => save('plans', meanwhile) },
      });
      const raised = plansWith([1, 3, 3]);
      const new_role = world.discord.gateway.ids.admin as DiscordId;
      const next = {
        ...raised,
        plans: raised.plans.map((one) =>
          one.id === 'sloop' ? { ...one, role_id: new_role } : one,
        ),
      };
      expect(await plans(next)).toMatchObject(refusal('changed'));
      expect(records.setting('plans')).toEqual(meanwhile);
      expect([list(id), named(id)]).toEqual([listed, listed]);
    });

    it('is not saved when the save is refused', async () => {
      const { id, listed } = decreased('brigantine', 3);
      const old = body('PUT /api/settings/plans', 'plans', plansWith([1, 3, 3]));
      save('plans', { ...plansWith(), plans: [...plansWith().plans].reverse() });
      expect(await service.savePlans(old, good)).toMatchObject(refusal('changed'));
      expect(list(id)).toEqual(listed);
    });
  });

  it('another name or order is no other role', async () => {
    everything();
    const { plans: list, required_role_ids } = plansWith();
    const next = {
      required_role_ids: [...required_role_ids].reverse(),
      plans: list.map((plan) => ({ ...plan, name: `${plan.name} plan` })).reverse(),
    };
    expect(await plans(next)).toEqual(YES);
    expect(records.setting('plans')).toEqual(next);
    expect(isOn()).toEqual(ON);
    expect(baseline()).toBe(BEFORE);
  });

  it('roles read in a server that was changed meanwhile are not saved', async () => {
    everything();
    world.inject({
      service: 'discord',
      call: 'roles',
      fault: {
        kind: 'meanwhile',
        when: 'after',
        do: () => save('discord', { server_id: OLD_SERVER }),
      },
    });
    expect(await plans(withRole(world.discord.gateway.ids.admin as DiscordId))).toMatchObject(
      refusal('changed'),
    );
    expect(records.setting('plans')).toEqual(plansWith());
  });
});

describe('switches', () => {
  const ready = () => {
    everything();
    save('switches', {
      make: { on_since: null, ever_on: false },
      turn_off: { on_since: null, ever_on: false },
    });
  };

  it.each<[string, () => void]>([
    ['was never read', () => {}],
    ['has no baseline', () => readDiscord(1, { baseline_at: null })],
    ['was read 15 minutes ago', () => readDiscord(15)],
    ['was read in the future', () => readDiscord(-5)],
  ])('none is turned on when Discord %s', async (_name, prepare) => {
    pair();
    connectDiscord();
    prepare();
    const no = refusal('no_baseline');
    expect(flip('make', true)).toEqual(no);
    expect(flip('turn_off', true)).toEqual(no);
    expect(isOn()).toEqual(OFF);
    expect(history()).toEqual([]);
    const { refused } = (await service.answer()).switches;
    expect(refused).toEqual({ make: no.refusal, turn_off: no.refusal });
  });

  it('none is turned on while a chosen role is missing', () => {
    ready();
    readDiscord(1, { code: 'role_missing' });
    expect(flip('turn_off', true)).toEqual(refusal('role_missing', { role_ids: [] }));
    // The latest attempt failed for another reason: the last complete reading is recent enough.
    readDiscord(14, { code: 'discord_offline' });
    expect(flip('turn_off', true)).toEqual(YES);
  });

  it.each(['emby', 'jellyfin'] as const)(
    'switch 1 waits until a connected %s was read once; switch 2 does not',
    async (server) => {
      ready();
      readMedia(server, null, 'media_offline');
      expect(flip('make', true)).toEqual(refusal('no_baseline'));
      expect((await service.answer()).switches.refused).toEqual({
        make: refuse('no_baseline'),
        turn_off: null,
      });
      expect(flip('turn_off', true)).toEqual(YES);
      // One complete reading is enough, also when the latest attempt failed.
      readMedia(server, BEFORE, 'media_offline');
      expect(flip('make', true)).toEqual(YES);
    },
  );

  it('switch 1 does not wait for an Emby that is not connected', () => {
    ready();
    readMedia('emby', null);
    disconnect();
    expect(flip('make', true)).toEqual(YES);
  });

  it('switch 1 waits for the matching and for a template; switch 2 does not', () => {
    ready();
    unanswered = 3;
    expect(flip('make', true)).toEqual(refusal('matching_open', { unanswered: 3 }));
    expect(flip('turn_off', true)).toEqual(YES);
    unanswered = 0;
    save('jellyfin', { template_id: null });
    expect(flip('make', true)).toEqual(refusal('no_template'));
    save('jellyfin', { template_id: world.jellyfin.template_id as ServerAccountId<'jellyfin'> });
    records.change((change) =>
      change.readAccount({
        server: 'jellyfin',
        server_id: world.jellyfin.state.id,
        account_id: world.jellyfin.template_id,
        name: 'template',
        protected: true,
        last_seen_at: BEFORE,
        missing_since: null,
        is_on: false,
      } as AccountRead),
    );
    expect(flip('make', true)).toEqual(refusal('template_unusable'));
    const dashes = dashed(world.jellyfin.template_id) as ServerAccountId<'jellyfin'>;
    expect(dashes).not.toBe(world.jellyfin.template_id);
    save('jellyfin', { template_id: dashes });
    expect(flip('make', true)).toEqual(refusal('template_unusable'));
    expect(isOn().make).toBeNull();
  });

  it('the time is the server’s own, stays through restarts and other saves, and is new each time', async () => {
    ready();
    expect(flip('make', true)).toEqual(YES);
    const first = new Date(START).toISOString();
    expect(records.setting('switches')).toEqual({
      make: { on_since: first, ever_on: true },
      turn_off: { on_since: null, ever_on: false },
    });
    clock += 60_000;
    // On already: a second press does not move the time.
    expect(flip('make', true)).toEqual(YES);
    expect(await emby()).toEqual(YES);
    await restart();
    expect(isOn().make).toBe(first);
    expect(flip('make', false)).toEqual(YES);
    expect(records.setting('switches').make).toEqual({ on_since: null, ever_on: true });
    clock += 60_000;
    expect(flip('make', true)).toEqual(YES);
    expect(isOn().make).toBe(new Date(START + 120_000).toISOString());
    expect(history().filter((line) => line.code === 'switch_changed')).toEqual(
      [true, false, true].map((on) => ({
        person_id: null,
        code: 'switch_changed',
        facts: { switch: 'make', on, because: 'owner' },
      })),
    );
  });

  it('turning one off passes over its own unsent work only', () => {
    everything();
    const mine = [automatic('make'), automatic('make', true)];
    const other = automatic('turn_off', true);
    expect(flip('make', false)).toEqual(YES);
    for (const id of mine)
      expect(records.work(id)).toMatchObject({ state: 'done', code: 'changed' });
    expect(records.work(other)?.state).toBe('held');
    expect(isOn()).toEqual({ make: null, turn_off: BEFORE });
  });

  it('an old page changes no switch', () => {
    ready();
    const old = body('PUT /api/settings/switches', 'switches', { switch: 'make', on: true });
    expect(flip('turn_off', true)).toEqual(YES);
    expect(service.setSwitch(old)).toMatchObject(refusal('changed'));
    expect(isOn().make).toBeNull();
  });
});

describe('disconnecting and forgetting Emby', () => {
  it('disconnecting erases the key, keeps the server ID and all records, and stops automation', async () => {
    everything();
    const id = account('emby', person(), 1);
    const link = records.account(id);
    const unsent = [automatic('make'), automatic('turn_off', true)];
    const asked = world.calls.length;
    expect(disconnect()).toEqual(YES);
    expect(records.setting('emby')).toEqual({
      state: 'not_connected',
      url: world.emby.url,
      key: null,
      server_id: world.emby.state.id,
    });
    expect(records.account(id)).toEqual(link);
    expect(isOn()).toEqual(OFF);
    for (const work of unsent)
      expect(records.work(work)).toMatchObject({ state: 'done', code: 'changed' });
    const lines = history();
    expect(lines).toContainEqual({
      person_id: null,
      code: 'server_disconnected',
      facts: { server: 'emby' },
    });
    expect(lines).toContainEqual({
      person_id: null,
      code: 'switch_changed',
      facts: off('make', 'emby_disconnected'),
    });
    expect(world.calls).toHaveLength(asked);
    expect(disconnect()).toEqual(refusal('not_connected', { service: 'emby' }));
    await restart();
    expect(await emby({ key: world.emby.key })).toEqual(YES);
    expect(isOn()).toEqual(OFF);
    expect(records.account(id)).toEqual(link);
  });

  it('a key that was never verified can be erased too', () => {
    save('emby', { url: null, key: NEW_KEY as Secret });
    expect(disconnect()).toEqual(YES);
    expect(records.setting('emby').key).toBeNull();
  });

  it('forgetting needs the disconnect first', () => {
    everything();
    const id = account('emby', person(), 1);
    const before = all();
    expect(forget()).toEqual(refusal('still_connected'));
    expect(all()).toEqual(before);
    expect(records.account(id)).not.toBeNull();
  });

  it('forgetting removes the records of that server only, sends nothing, and lets another in', async () => {
    everything();
    const owner = person();
    const gone = account('emby', owner, 1);
    const kept = account('jellyfin', owner, 1);
    expect(disconnect()).toEqual(YES);
    // Held again by a later change: it names nothing that would be in the way.
    const held = automatic('turn_off', true);
    const people = records.view().people;
    const asked = world.calls.length;
    expect(forget('another-server')).toEqual(refusal('wrong_server', { server: 'emby' }));
    expect(forget()).toEqual(YES);
    expect(records.account(gone)).toBeNull();
    expect(records.account(kept)?.person_id).toBe(owner);
    expect(records.view().people).toEqual(people);
    expect(records.work(held)?.state).toBe('held');
    expect(records.setting('emby')).toMatchObject({ state: 'not_connected', server_id: null });
    expect(records.setting('jellyfin').server_id).toBe(world.jellyfin.state.id);
    expect(history().at(-1)).toEqual({
      person_id: null,
      code: 'server_forgotten',
      facts: { server: 'emby', accounts: 1 },
    });
    await service.settled();
    expect(world.calls).toHaveLength(asked);
    expect(run_reading).not.toHaveBeenCalled();
    world.emby.state.id = 'a-new-emby-server';
    expect(await emby({ key: world.emby.key })).toEqual(YES);
    expect(records.setting('emby').server_id).toBe('a-new-emby-server');
  });

  it('after a replaced server was forgotten, the new one is shown as never read', async () => {
    everything();
    readMedia('emby', BEFORE, 'wrong_server');
    expect((await service.answer()).facts).toEqual([{ code: 'wrong_server', server: 'emby' }]);
    const old = world.emby.state.id;
    world.emby.state.id = 'a-new-emby-server';
    expect(await emby()).toEqual(refusal('wrong_server', { server: 'emby' }));
    expect(disconnect()).toEqual(YES);
    expect(forget(old)).toEqual(YES);
    expect(await emby({ key: world.emby.key })).toEqual(YES);
    const answer = await service.answer();
    expect(answer.emby.status).toEqual({ connected: true, last_read_at: null, refusal: null });
    expect(answer.facts).toEqual([]);
    expect(flip('make', true)).toEqual(refusal('no_baseline'));
  });

  it('forgetting waits for open work', () => {
    everything();
    disconnect();
    const work = partlySent();
    expect(forget()).toEqual(refusal('busy', { work_id: work }));
    expect(records.setting('emby').server_id).toBe(world.emby.state.id);
  });

  it('an old page neither disconnects nor forgets', () => {
    everything();
    const old = seen('emby');
    save('emby', { url: moved.emby });
    expect(service.disconnectEmby({ seen: old })).toMatchObject(refusal('changed'));
    const server_id = world.emby.state.id as ServerId<'emby'>;
    expect(service.forgetEmby({ seen: old, server_id })).toMatchObject(refusal('changed'));
    expect(records.setting('emby')).toMatchObject({ state: 'connected', url: moved.emby });
  });
});

describe('times of the nightly files', () => {
  it('are saved, survive a restart, and touch nothing else', async () => {
    everything();
    const work = automatic('make');
    move(work, 'running');
    const [a, b, c, d, e, , g] = all();
    const next = {
      jellyfin: { hour: 1, minute: 15 },
      emby_history: { hour: 4, minute: 45 },
      keep: 14,
    };
    const old = body('PUT /api/settings/backups', 'backups', next);
    expect(service.saveBackups(old)).toEqual(YES);
    expect(service.saveBackups({ ...old, keep: 1 })).toMatchObject(refusal('changed'));
    await restart();
    expect(all()).toEqual([a, b, c, d, e, next, g]);
    expect(records.work(work)?.state).toBe('running');
    expect((await service.answer()).backups).toEqual({
      ...next,
      seen: seen('backups'),
      status: STATUS,
    });
  });
});

describe('folders', () => {
  it('are found once both servers are connected, and then left alone', async () => {
    pair();
    service.findFolders();
    await service.settled();
    expect(records.setting('folders')).toEqual([]);
    expect(await emby({ key: world.emby.key })).toEqual(YES);
    await service.settled();
    expect(records.setting('folders')).toEqual(world.folder_pairs);
    expect(history().at(-1)).toMatchObject({ facts: { setting: 'folders' } });
    expect((await service.answer()).folders).toEqual(world.folder_pairs);
    const mine = [{ source: '/mine', target: '/theirs' }];
    save('folders', mine);
    const asked = world.calls.length;
    service.findFolders();
    await service.settled();
    expect(records.setting('folders')).toEqual(mine);
    expect(world.calls).toHaveLength(asked);
  });

  it.each<[string, () => void]>([
    ['cannot be read', () => folderFault({ kind: 'status', status: 500 })],
    ['cannot be understood', () => folderFault({ kind: 'alter', answer: () => ({}) })],
    ['are of a server that was replaced meanwhile', () => folderFault(meanwhile(disconnect))],
  ])('that %s are not saved, and the connection is', async (_name, prepare) => {
    pair();
    prepare();
    expect(await emby({ key: world.emby.key })).toEqual(YES);
    await service.settled();
    expect(records.setting('emby').url).toBe(world.emby.url);
    expect(records.setting('folders')).toEqual([]);
  });
  it.each([
    ['Jellyfin', () => jellyfin()],
    ['Emby', () => emby()],
  ])('do not keep a save of %s waiting', async (_name, save_it) => {
    pair();
    connectEmby();
    const held = world.inject({ service: 'emby', call: 'folders', fault: { kind: 'hold' } });
    expect(await save_it()).toEqual(YES);
    // The answer was given while the folder list was still out.
    await held.met;
    expect(records.setting('folders')).toEqual([]);
    held.release();
    await service.settled();
    expect(records.setting('folders')).toEqual(world.folder_pairs);
  });

  it('cannot make a save fail', async () => {
    pair();
    connectEmby();
    const real = records.change.bind(records);
    let changes = 0;
    make({
      records: {
        setting: records.setting.bind(records),
        connections: records.connections.bind(records),
        view: records.view.bind(records),
        change: ((write: never) => {
          if (++changes === 2) throw new Error('disk full');
          return real(write);
        }) as Records['change'],
      },
    });
    expect(await emby()).toEqual(YES);
    await service.settled();
    expect(changes).toBe(2);
    expect(records.setting('folders')).toEqual([]);
  });

  it('that hold a saved key are left out, and those saved meanwhile stay', async () => {
    pair();
    connectEmby();
    type Listed = { Name: string; Locations: string[] };
    for (const secret of [world.jellyfin.key, world.emby.key, world.discord.token]) {
      connectDiscord();
      save('folders', []);
      folderFault({
        kind: 'alter',
        answer: (list) =>
          (list as Listed[]).map((one) =>
            one.Name === 'Movies' ? { ...one, Locations: [`/media/${secret}`] } : one,
          ),
      });
      service.findFolders();
      await service.settled();
      expect(records.setting('folders')).toEqual([
        world.folder_pairs.find(({ source }) => source.includes('tv')),
      ]);
    }
    const mine = [{ source: '/mine', target: '/theirs' }];
    save('folders', []);
    folderFault(meanwhile(() => save('folders', mine)));
    service.findFolders();
    await service.settled();
    expect(records.setting('folders')).toEqual(mine);
  });

  type Fault = Parameters<World['inject']>[0]['fault'];
  const meanwhile = (then: () => void): Fault => ({ kind: 'meanwhile', when: 'after', do: then });
  const folderFault = (fault: Fault) => world.inject({ service: 'emby', call: 'folders', fault });
});

describe('the answer', () => {
  it('holds no secret, and says what is set', async () => {
    everything();
    const answer = await service.answer();
    const text = JSON.stringify(answer);
    for (const secret of [world.emby.key, world.jellyfin.key, world.discord.token]) {
      expect(text).not.toContain(secret);
      expect(text).not.toContain(secret.slice(0, 6));
      expect(text).not.toContain(secret.slice(-6));
    }
    const names = new Set<string>();
    JSON.stringify(answer, (name, value: unknown) => {
      names.add(name);
      return value;
    });
    for (const name of ['key', 'token', 'key_name', 'password']) expect(names).not.toContain(name);
    expect(answer.jellyfin).toEqual({
      seen: seen('jellyfin'),
      status: { connected: true, last_read_at: BEFORE, refusal: null },
      url: world.jellyfin.url,
      key_is_set: true,
      server_id: world.jellyfin.state.id,
      public_url: 'https://watch.test',
      template_id: world.jellyfin.template_id,
      templates: expect.arrayContaining([
        { id: world.jellyfin.template_id, name: expect.any(String) },
      ]),
    });
    expect(answer.emby).toEqual({
      seen: seen('emby'),
      status: { connected: true, last_read_at: BEFORE, refusal: null },
      url: world.emby.url,
      key_is_set: true,
      server_id: world.emby.state.id,
    });
    expect(answer.discord).toEqual({
      seen: seen('discord'),
      status: {
        connected: true,
        last_read_at: new Date(START - 60_000).toISOString(),
        refusal: null,
      },
      on: true,
      token_is_set: true,
      application_id: world.discord.application_id,
      server_id: world.discord.server_id,
    });
    expect(answer.facts).toEqual([]);
  });

  it('no refusal repeats a secret that was typed or saved', async () => {
    everything();
    const results = [
      await emby({ key: NEW_KEY }),
      await jellyfin({ key: NEW_KEY }),
      await chat({ token: NEW_KEY }),
      await service.look({ token: NEW_KEY as Secret, server_id: null }),
    ];
    expect(results.every((result) => !result.ok)).toBe(true);
    const text = JSON.stringify(results);
    for (const secret of [NEW_KEY, world.emby.key, world.jellyfin.key, world.discord.token])
      expect(text).not.toContain(secret);
  });

  it('of a new installation names what is missing, and never the internal address', async () => {
    pair();
    save('jellyfin', { public_url: null, template_id: null });
    const answer = await service.answer();
    expect(answer.facts).toEqual([
      { code: 'first_time', switch: 'make' },
      { code: 'first_time', switch: 'turn_off' },
      { code: 'no_public_address' },
      { code: 'no_template' },
    ]);
    expect(answer.jellyfin.public_url).toBeNull();
    expect(answer.emby).toMatchObject({ key_is_set: false, url: null });
    expect(answer.discord).toMatchObject({ token_is_set: false, on: false });
    expect(answer.discord.status).toEqual({
      connected: false,
      last_read_at: null,
      refusal: null,
    });
  });

  it('says why the last reading failed, and works while the servers are down', async () => {
    everything();
    readDiscord(1, { code: 'role_missing' });
    readMedia('emby', null, 'wrong_server');
    readMedia('jellyfin', null, 'media_offline');
    await world.jellyfin.stop();
    const answer = await service.answer();
    expect(answer.emby.status.refusal).toEqual(refuse('wrong_server', { server: 'emby' }));
    expect(answer.jellyfin.status.refusal).toEqual(refuse('media_offline', { server: 'jellyfin' }));
    expect(answer.discord.status.refusal).toEqual(refuse('role_missing', { role_ids: [] }));
    expect(answer.jellyfin.templates).toEqual([]);
    // The chosen template was not read, which says nothing against it.
    expect(answer.facts).toEqual([
      { code: 'role_missing', role_ids: [] },
      { code: 'wrong_server', server: 'emby' },
    ]);
  });

  it('names what the first start carried over', async () => {
    pair();
    const real = records.setting.bind(records);
    vi.spyOn(records, 'setting').mockImplementation(((name: keyof SettingValues) =>
      name === 'first_start'
        ? {
            code: 'connections_carried',
            at: BEFORE,
            parts: {},
            emby_was_cleared: true,
            server_id_disagreed: true,
          }
        : real(name)) as never);
    const { facts } = await service.answer();
    expect(facts).toContainEqual({ code: 'server_id_disagreed' });
    expect(facts).toContainEqual({ code: 'emby_was_cleared' });
    vi.restoreAllMocks();
  });
});

it('a demo saves nothing but the two switches and sends no typed secret anywhere', async () => {
  everything();
  make({ demo: true });
  const before = all();
  const asked = world.calls.length;
  const no = refusal('demo');
  expect(await jellyfin({ key: NEW_KEY })).toEqual(no);
  expect(await emby({ key: NEW_KEY })).toEqual(no);
  expect(await chat({ token: NEW_KEY })).toEqual(no);
  expect(await plans(plansWith([1, 1, 1]))).toEqual(no);
  expect(await service.look({ token: NEW_KEY as Secret, server_id: null })).toEqual(no);
  expect(disconnect()).toEqual(no);
  expect(forget()).toEqual(no);
  const { jellyfin: at, emby_history, keep } = records.setting('backups');
  expect(service.saveBackups({ seen: seen('backups'), jellyfin: at, emby_history, keep })).toEqual(
    no,
  );
  save('folders', []);
  service.findFolders();
  await service.settled();
  expect(records.setting('folders')).toEqual([]);
  save('folders', world.folder_pairs);
  expect(all()).toEqual(before);
  expect(world.calls).toHaveLength(asked);
  expect((await service.answer()).emby.key_is_set).toBe(true);
});

it('a demo saves the two switches, by the same rules as everywhere', async () => {
  everything();
  save('switches', {
    make: { on_since: null, ever_on: false },
    turn_off: { on_since: null, ever_on: false },
  });
  make({ demo: true });
  unanswered = 2;
  expect(flip('make', true)).toEqual(refusal('matching_open', { unanswered: 2 }));
  expect(isOn()).toEqual(OFF);
  unanswered = 0;
  const old = seen('switches');
  for (const which of ['make', 'turn_off'] as const) {
    expect(flip(which, true)).toEqual(YES);
    expect(isOn()[which]).toBe(new Date(clock).toISOString());
    expect(flip(which, false)).toEqual(YES);
    expect(isOn()).toEqual(OFF);
  }
  expect(history().slice(-4)).toEqual(
    (['make', 'turn_off'] as const).flatMap((which) =>
      [true, false].map((on) => ({
        person_id: null,
        code: 'switch_changed',
        facts: { switch: which, on, because: 'owner' },
      })),
    ),
  );
  // A page that is out of date changes nothing here either.
  expect(service.setSwitch({ seen: old, switch: 'make', on: true })).toMatchObject({
    ok: false,
    refusal: { code: 'changed' },
  });
  expect(isOn()).toEqual(OFF);
});
