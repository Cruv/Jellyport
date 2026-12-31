import { createRequire } from 'node:module';
import { setTimeout as pause } from 'node:timers/promises';
import { Client } from 'discord.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  Discord,
  DiscordConnection,
  Login,
  MessageTarget,
  StepRef,
} from '../server/contracts.js';
import { makeDiscord } from '../server/discord/index.js';
import type { DiscordId, Secret } from '../server/http/answers.js';
import { startTap, type Tap } from './fixtures/discord-tap.js';
import { startGateway } from './fixtures/gateway.js';

// Machine load must not end a test before its own waiting does.
vi.setConfig({ testTimeout: 30_000 });

type Gateway = Awaited<ReturnType<typeof startGateway>>;
let gateway: Gateway, tap: Tap, discord: Discord;

const id = (value: string) => value as DiscordId;
const PUBLIC = 'https://watch.example.test';
const password = 'aBC23Def45GH';
const login = { name: 'firstmate', password } as unknown as Login;
const MESSAGE = /^\/channels\/\d+\/messages$/;
const CHANNEL = /^\/users\/@me\/channels$/;
const COMMANDS = /\/commands$/;
const LIST = /\/members\?/;
const ONE = /\/members\/\d+$/;

/** The one place in this file that forges a proof: a step as `server/db/` would commit it. */
const step = (discord_id: string, name = 'firstmate') =>
  ({
    target: {
      discord_id,
      account: { server: 'jellyfin', name },
    } as unknown as MessageTarget,
  }) as unknown as StepRef<'send_login'> & StepRef<'send_emby_off'>;

async function start(observe_only = false) {
  gateway = await startGateway();
  tap = await startTap();
  discord = makeDiscord({ observe_only });
}
const saved = (changes: Partial<DiscordConnection> = {}): DiscordConnection => ({
  on: true,
  token: gateway.token as Secret,
  application_id: id(gateway.ids.bot),
  server_id: id(gateway.ids.guild),
  ...changes,
});
async function connect(observe_only = false) {
  await start(observe_only);
  expect(await discord.apply(saved())).toEqual({ ok: true, value: undefined });
}
/** Takes over the time limits of this length. */
function limits(ms: number) {
  const stop = new AbortController();
  const real = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((asked) =>
    asked === ms ? stop.signal : real(asked),
  );
  return () => stop.abort(new DOMException('Too late', 'TimeoutError'));
}
const until = (check: () => void) => vi.waitFor(check, { timeout: 12_000, interval: 20 });
const partial = (code: string) => ({
  state: 'partial',
  refusal: expect.objectContaining({ code }),
});
const notKnown = (code: string) => ({
  state: 'not_known',
  refusal: expect.objectContaining({ code }),
});
const notSent = (code: string) => ({
  state: 'not_sent',
  refusal: expect.objectContaining({ code }),
});
const UNKNOWN = { state: 'unknown', refusal: { code: 'result_unknown', facts: {} } };
const REFUSED = { state: 'refused', refusal: { code: 'message_refused', facts: {} } };

afterEach(async () => {
  vi.restoreAllMocks();
  try {
    await discord?.close();
    await tap?.close();
  } finally {
    // Fails if anything asked for an address other than 127.0.0.1.
    await gateway?.close();
  }
});

describe('the connection', () => {
  it('asks for exactly the server and member intents', async () => {
    await connect();
    expect(tap.identified).toEqual([{ intents: 1 | 2 }]);
  });

  it('cannot reach any other address from a test', async () => {
    await start();
    const rest = createRequire(import.meta.url)('@discordjs/rest');
    const local = rest.DefaultRestOptions.api;
    rest.DefaultRestOptions.api = 'https://discord.example.test/api';
    try {
      const outside = new rest.REST({ retries: 0 }).setToken('synthetic').get('/gateway/bot');
      await expect(outside).rejects.toThrow(/was not allowed/);
      expect(await discord.apply(saved())).toMatchObject({ refusal: { code: 'discord_offline' } });
    } finally {
      rest.DefaultRestOptions.api = local;
    }
    expect(tap.requests).toEqual([]);
  });

  it('opens nothing when Discord is off or not set up', async () => {
    await start();
    for (const changes of [{ on: false }, { token: null }, { server_id: null }]) {
      expect(await discord.apply(saved(changes))).toEqual({ ok: true, value: undefined });
      expect(await discord.readMembers([])).toEqual(partial('not_connected'));
      expect(await discord.readMember(id(gateway.ids.bot))).toEqual(notKnown('not_connected'));
      expect(await discord.sendLogin(step('5'), login, null)).toEqual(notSent('not_connected'));
    }
    expect(tap.requests).toEqual([]);
    expect(tap.control.upgrades).toBe(0);
  });

  it('is usable when the first events arrive in one piece', async () => {
    await start();
    tap.control.together = true;
    expect(await discord.apply(saved())).toEqual({ ok: true, value: undefined });
    expect(tap.count('PUT', COMMANDS)).toBe(1);
    expect(await discord.readMembers([])).toMatchObject({ state: 'whole' });
  });

  it.each([
    ['resumed', true],
    ['begun anew', false],
  ])(
    'clears the command list also when the session is %s, and writes nothing else',
    async (_how, resume) => {
      await connect();
      tap.control.resume = resume;
      const clear = {
        method: 'PUT',
        path: `/applications/${gateway.ids.bot}/guilds/${gateway.ids.guild}/commands`,
        body: [],
      };
      const writes = () => tap.requests.filter((r) => r.method !== 'GET');
      expect(writes()).toEqual([clear]);
      // The library connects again by itself.
      gateway.disconnect();
      await until(() => expect(writes()).toEqual([clear, clear]));
      expect(tap.control.resumed).toBe(resume ? 1 : 0);
      expect(tap.identified).toHaveLength(resume ? 1 : 2);
      // Switched off and on in Setup.
      await discord.apply(saved({ on: false }));
      await discord.apply(saved());
      expect(writes()).toEqual([clear, clear, clear]);
    },
    30_000,
  );

  it('reads members although the command list could not be cleared', async () => {
    await start();
    tap.fault('PUT', COMMANDS, { status: 403, body: { message: 'Missing Access', code: 50001 } });
    expect(await discord.apply(saved())).toMatchObject({ ok: true });
    expect(await discord.readMembers([])).toMatchObject({ state: 'whole' });
  });

  it('only reads in an observe-only start, also after connecting twice', async () => {
    await connect(true);
    const owner = gateway.join('firstmate', []);
    await discord.apply(saved({ on: false }));
    expect(await discord.apply(saved())).toMatchObject({ ok: true });
    expect(gateway.traffic.connections).toBe(2);
    await until(async () => {
      const reading = await discord.readMembers([id(gateway.ids.sloop)]);
      expect(reading).toMatchObject({ state: 'whole', members: [{ name: 'firstmate' }] });
    });
    expect(await discord.readMember(id(owner))).toMatchObject({ state: 'member' });
    expect(await discord.sendLogin(step(owner), login, null)).toEqual(notSent('observe_only'));
    expect(await discord.sendEmbyOff(step(owner), null)).toEqual(notSent('observe_only'));
    expect(gateway.messages).toEqual([]);
    expect(tap.requests.filter((r) => r.method !== 'GET')).toEqual([]);
  }, 30_000);

  it('connects once for the same settings, also when asked twice at the same time', async () => {
    await start();
    const [first, second] = await Promise.all([discord.apply(saved()), discord.apply(saved())]);
    expect([first.ok, second.ok, (await discord.apply(saved())).ok]).toEqual([true, true, true]);
    expect(gateway.traffic.connections).toBe(1);
  });

  it.each([
    ['a refused token', { token: 'wrong.synthetic-token' as Secret }],
    ['a server the bot is not in', { server_id: '700001' as DiscordId }],
  ])('answers discord_refused for %s', async (_case, changes) => {
    await start();
    const result = await discord.apply(saved(changes));
    expect(result).toEqual({ ok: false, refusal: { code: 'discord_refused', facts: {} } });
    expect(await discord.readMember(id('700002'))).toEqual(notKnown('discord_refused'));
  });

  it.each([
    [4014, 'discord_refused'], // the member intent is not allowed for this bot
    [4004, 'discord_refused'],
    [4012, 'unexpected'],
  ])('stops when Discord ends the connection for good with %s', async (code, answer) => {
    await connect();
    tap.end(code);
    await until(async () =>
      expect(await discord.readMember(id(gateway.ids.bot))).toEqual(notKnown(answer)),
    );
    await pause(700);
    expect(tap.control.upgrades).toBe(1);
  });

  it('is made again by the next reading after it failed', async () => {
    await start();
    tap.fault('GET', /^\/gateway\/bot$/, { status: 503, body: {} });
    expect(await discord.apply(saved())).toMatchObject({ refusal: { code: 'discord_offline' } });
    expect(await discord.readMember(id(gateway.ids.bot))).toEqual(notKnown('discord_offline'));
    expect(await discord.readMembers([])).toMatchObject({ state: 'whole' });
    expect(gateway.traffic.connections).toBe(1);
  });

  it('is usable again after Discord resumes it, with one reason to read', async () => {
    await start();
    const seen = vi.fn();
    discord.onChange(seen);
    await discord.apply(saved());
    gateway.join('firstmate', []);
    await until(() => expect(seen).toHaveBeenCalledTimes(2));
    gateway.disconnect();
    await until(() => expect(tap.count('PUT', COMMANDS)).toBe(2));
    expect(tap.control.resumed).toBe(1);
    expect(await discord.readMembers([])).toMatchObject({
      state: 'whole',
      members: [{ name: 'firstmate' }],
    });
    expect(seen).toHaveBeenCalledTimes(3);
    expect(tap.identified).toHaveLength(1);
  });

  it('is made again by the next reading after Discord refused the token once', async () => {
    await connect();
    tap.fault('GET', ONE, { status: 401, body: { message: 'Unauthorized', code: 0 } });
    expect(await discord.readMember(id('700001'))).toEqual(notKnown('discord_refused'));
    expect(await discord.readMembers([])).toMatchObject({ state: 'whole' });
    expect(tap.identified).toHaveLength(2);
  });

  it('survives an error of the library', async () => {
    const seen: Client[] = [];
    const emit = Client.prototype.emit;
    vi.spyOn(Client.prototype, 'emit').mockImplementation(function (this: Client, ...args) {
      if (!seen.includes(this)) seen.push(this);
      return Reflect.apply(emit, this, args);
    });
    await connect();
    expect(seen).toHaveLength(1);
    // Without a listener this throws, and in the library nobody catches it.
    expect(() => seen[0]!.emit('error', new Error('synthetic'))).not.toThrow();
    expect(await discord.readMembers([])).toMatchObject({ state: 'whole' });
  });

  it('does not come back when it is closed while the library waits to connect again', async () => {
    await connect();
    tap.end(4000);
    await until(() => expect(tap.open).toBe(0));
    await discord.close();
    await pause(1200);
    expect(tap.control.upgrades).toBe(1);
    expect(await discord.apply(saved())).toMatchObject({ ok: true });
    expect(tap.control.upgrades).toBe(1);
  });

  it('leaves no socket open when it is closed while it connects', async () => {
    await start();
    tap.control.stallUpgrade = true;
    const applying = discord.apply(saved());
    await until(() => expect(tap.open).toBe(1));
    await discord.close();
    expect(await applying).toMatchObject({ ok: true });
    await until(() => expect(tap.open).toBe(0));
    await pause(700);
    expect(tap.control.upgrades).toBe(1);
  });

  // The library's own `destroy` never returns in this window.
  it.each(['after the closing', 'during the closing'])(
    'closes between the sign-in and READY, which arrives %s',
    async (when) => {
      await start();
      let changes = 0;
      discord.onChange(() => changes++);
      tap.control.holdReady = true;
      const applying = discord.apply(saved());
      await until(() => expect(tap.held).toBeGreaterThan(0));
      const asked = tap.requests.length;
      const began = performance.now();
      const closing = discord.close();
      if (when === 'during the closing') tap.release();
      await closing;
      // The limit is five seconds.
      expect(performance.now() - began).toBeLessThan(7000);
      expect(await applying).toMatchObject({ ok: true });
      tap.release();
      tap.event('GUILD_MEMBER_UPDATE', { guild_id: gateway.ids.guild, user: { id: '5' } });
      await pause(700);
      expect(await discord.sendLogin(step('5'), login, null)).toEqual(notSent('not_connected'));
      expect(changes).toBe(0);
      expect(tap.requests).toHaveLength(asked);
      expect(tap.control.upgrades).toBe(1);
      expect(tap.open).toBe(0);
    },
  );

  it('gives up connecting after a fixed time', async () => {
    await start();
    tap.control.stallUpgrade = true;
    const late = limits(30_000);
    const applying = discord.apply(saved());
    await until(() => expect(tap.open).toBe(1));
    late();
    expect(await applying).toMatchObject({ refusal: { code: 'discord_offline' } });
    await until(() => expect(tap.open).toBe(0));
  });
});

describe('events', () => {
  it('are a reason to read and nothing more; bots and other servers are none', async () => {
    await connect();
    const seen = vi.fn();
    discord.onChange(() => {
      throw new Error('a listener that fails');
    });
    discord.onChange(seen);
    const member = (user: object, guild_id = gateway.ids.guild) => ({
      guild_id,
      user: { id: '700001', username: 'nobody', discriminator: '0', ...user },
      roles: [gateway.ids.sloop],
      joined_at: new Date().toISOString(),
    });
    tap.event('GUILD_MEMBER_UPDATE', member({ bot: true }));
    tap.event('GUILD_MEMBER_UPDATE', member({}, '700009'));
    tap.event('GUILD_MEMBER_UPDATE', member({ id: 700001 }));
    tap.event('MESSAGE_CREATE', { guild_id: gateway.ids.guild, id: '700003' });
    tap.event('GUILD_MEMBER_UPDATE', member({}));
    await until(() => expect(seen).toHaveBeenCalled());
    expect(seen).toHaveBeenCalledExactlyOnceWith();
    // The event named somebody who is not in the server.
    expect(await discord.readMember(id('700001'))).toMatchObject({ state: 'not_a_member' });
    expect(await discord.readMembers([])).toMatchObject({ state: 'whole', members: [] });
  });

  it('are given when the chosen server appears, and not for another one', async () => {
    await connect();
    const seen = vi.fn();
    discord.onChange(seen);
    tap.event('GUILD_CREATE', { id: '700001', unavailable: true });
    tap.event('GUILD_CREATE', { id: gateway.ids.guild, unavailable: true });
    await until(() => expect(seen).toHaveBeenCalled());
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it('are given for a join, a role and each new connection', async () => {
    await start();
    const seen = vi.fn();
    discord.onChange(seen);
    await discord.apply(saved());
    expect(seen).toHaveBeenCalledTimes(1);
    const owner = gateway.join('firstmate', []);
    await until(() => expect(seen).toHaveBeenCalledTimes(2));
    gateway.update(owner, [gateway.ids.sloop]);
    await until(() => expect(seen).toHaveBeenCalledTimes(3));
    gateway.disconnect();
    await until(() => expect(seen).toHaveBeenCalledTimes(4));
    await discord.close();
    gateway.join('late', []);
    await pause(50);
    expect(seen).toHaveBeenCalledTimes(4);
  }, 30_000);
});

describe('the member list', () => {
  it('holds every human with all names, roles and the join date, and only that', async () => {
    await start();
    const { sloop, verified, guild } = gateway.ids;
    const a = gateway.join('firstmate', [sloop, verified], {
      nick: 'First Mate',
      joined_at: '2026-02-15T10:20:30.123456+00:00',
    });
    const b = gateway.join('passenger', [], { joined_at: '' });
    await discord.apply(saved());
    tap.fault('GET', LIST, {
      change: (rows) =>
        rows.map((row: any) =>
          row.user.id === a ? { ...row, user: { ...row.user, global_name: 'Mate' } } : row,
        ),
    });
    const before = new Date().toISOString();
    const reading = await discord.readMembers([id(sloop), id(verified)]);
    expect(reading).toEqual({
      state: 'whole',
      server_id: guild,
      started_at: expect.any(String),
      finished_at: expect.any(String),
      roles: [
        { id: sloop, name: 'Sloop' },
        { id: verified, name: 'Verified Crewmember' },
      ],
      members: [
        {
          discord_id: a,
          name: 'firstmate',
          nickname: 'First Mate',
          display_name: 'Mate',
          joined_at: '2026-02-15T10:20:30.123Z',
          roles: [sloop, verified],
        },
        {
          discord_id: b,
          name: 'passenger',
          nickname: null,
          display_name: null,
          joined_at: null,
          roles: [],
        },
      ],
    });
    if (reading.state !== 'whole') throw Error('not whole');
    expect(before <= reading.started_at && reading.started_at <= reading.finished_at).toBe(true);
  });

  it('is refused as a whole when the number of members does not fit', async () => {
    await start();
    gateway.join('firstmate', []);
    await discord.apply(saved());
    gateway.faults.incompleteRoster = true;
    expect(await discord.readMembers([])).toEqual(partial('discord_offline'));
    gateway.faults.incompleteRoster = false;
    expect(await discord.readMembers([])).toMatchObject({ state: 'whole' });
  });

  it.each(['join', 'leave'])(
    'is whole again after two readings that a lost %s spoiled, at most once in 30 minutes',
    async (event) => {
      await connect();
      const lose = () => {
        if (event === 'join') gateway.join('unseen', [], { silent: true });
        else gateway.members.delete([...gateway.members.keys()].at(-1)!);
      };
      for (const name of ['a', 'b', 'c']) gateway.join(name, []);
      await until(async () =>
        expect(await discord.readMembers([])).toMatchObject({ members: { length: 3 } }),
      );
      const misfit = async () =>
        expect(await discord.readMembers([])).toEqual(partial('discord_offline'));
      lose();
      await misfit();
      expect(await discord.readMember(id(gateway.ids.bot))).toMatchObject({ state: 'bot' });
      await misfit();
      expect(await discord.readMembers([])).toMatchObject({
        state: 'whole',
        members: { length: event === 'join' ? 4 : 2 },
      });
      expect(tap.identified).toHaveLength(2);

      // It happens again. Discord limits new sessions, so this has to wait.
      lose();
      for (let i = 0; i < 4; i++) await misfit();
      expect(tap.identified).toHaveLength(2);
      const real = performance.now.bind(performance);
      vi.spyOn(performance, 'now').mockImplementation(() => real() + 30 * 60_000);
      await misfit();
      expect(await discord.readMembers([])).toMatchObject({ state: 'whole' });
      expect(tap.identified).toHaveLength(3);
    },
  );

  it('lets the messages asked for so far go before it is counted anew', async () => {
    await connect();
    const owner = gateway.join('owner', []);
    const other = gateway.join('other', []);
    await until(async () =>
      expect(await discord.readMembers([])).toMatchObject({ members: { length: 2 } }),
    );
    gateway.join('unseen', [], { silent: true });
    tap.fault('POST', MESSAGE, 'hold');
    const sending = [owner, other].map((to) => discord.sendLogin(step(to), login, null));
    await until(() => expect(tap.held).toBe(1));
    for (let i = 0; i < 2; i++)
      expect(await discord.readMembers([])).toEqual(partial('discord_offline'));
    tap.release();
    expect(await Promise.all(sending)).toMatchObject([{ state: 'done' }, { state: 'done' }]);
    expect(tap.count('POST', MESSAGE)).toBe(2);
    expect(await discord.readMembers([])).toMatchObject({ state: 'whole' });
    expect(tap.identified).toHaveLength(2);
  });

  it('is counted anew once a message without an answer has reached its own limit', async () => {
    await connect();
    const owner = gateway.join('owner', []);
    await until(async () =>
      expect(await discord.readMembers([])).toMatchObject({ members: { length: 1 } }),
    );
    gateway.join('unseen', [], { silent: true });
    const late = limits(20_000);
    tap.fault('POST', MESSAGE, 'hold');
    const sending = discord.sendLogin(step(owner), login, null);
    await until(() => expect(tap.held).toBe(1));
    for (let i = 0; i < 3; i++)
      expect(await discord.readMembers([])).toEqual(partial('discord_offline'));
    expect(tap.identified).toHaveLength(1);
    late();
    expect(await sending).toEqual(UNKNOWN);
    vi.restoreAllMocks();
    expect(await discord.readMembers([])).toMatchObject({ state: 'whole' });
    expect(tap.identified).toHaveLength(2);
  });

  it('that is not whole for another reason does not make a new connection', async () => {
    await connect();
    for (let i = 0; i < 4; i++) {
      tap.fault('GET', LIST, 'lose');
      expect(await discord.readMembers([])).toEqual(partial('discord_offline'));
    }
    // One misfit, another failure, one misfit: not two in a row.
    gateway.join('unseen', [], { silent: true });
    expect(await discord.readMembers([])).toEqual(partial('discord_offline'));
    tap.fault('GET', LIST, 'lose');
    expect(await discord.readMembers([])).toEqual(partial('discord_offline'));
    expect(await discord.readMembers([])).toEqual(partial('discord_offline'));
    expect(await discord.readMember(id(gateway.ids.bot))).toMatchObject({ state: 'bot' });
    expect(tap.identified).toHaveLength(1);
  });

  it('is not read while Discord calls the server unavailable', async () => {
    await connect();
    tap.event('GUILD_DELETE', { id: gateway.ids.guild, unavailable: true });
    await until(async () =>
      expect(await discord.readMember(id(gateway.ids.bot))).toEqual(notKnown('discord_offline')),
    );
    const before = tap.requests.length;
    expect(await discord.readMembers([])).toEqual(partial('discord_offline'));
    expect(tap.requests).toHaveLength(before);
  });

  it('does not count when a chosen role is deleted while it is read', async () => {
    await connect();
    const { sloop } = gateway.ids;
    tap.fault('GET', LIST, 'hold');
    const reading = discord.readMembers([id(sloop)]);
    await until(() => expect(tap.held).toBe(1));
    tap.fault('GET', /\/roles$/, { change: (roles) => roles.filter((r: any) => r.id !== sloop) });
    tap.release();
    expect(await reading).toEqual({
      state: 'role_missing',
      refusal: { code: 'role_missing', facts: { role_ids: [sloop] } },
    });
  });

  it.each([
    [{ status: 403, body: { message: 'Missing Access', code: 50001 } }, 'discord_refused'],
    [{ status: 401, body: { message: 'Unauthorized', code: 0 } }, 'discord_refused'],
    [{ status: 502, body: '' }, 'discord_offline'],
    [{ status: 200, body: 'not json' }, 'unexpected'],
    ['lose', 'discord_offline'],
  ] as const)('is refused as a whole when its second page fails (%j)', async (fault, code) => {
    await start();
    for (let i = 0; i < 1000; i++) gateway.join('mate' + i, []);
    await discord.apply(saved());
    expect(await discord.readMembers([])).toMatchObject({
      state: 'whole',
      members: { length: 1000 },
    });
    tap.fault('GET', /\/members\?after=(?!0&)/, fault);
    expect(await discord.readMembers([])).toEqual(partial(code));
  });

  it('is not read when a chosen role is missing, also if another has its name', async () => {
    await connect();
    const { sloop, verified, guild } = gateway.ids;
    const gone = id('700001');
    tap.fault('GET', /\/roles$/, {
      change: (roles) => [...roles, { ...roles[2], id: '700002' }].filter((r) => r.id !== sloop),
    });
    expect(await discord.readMembers([id(sloop), id(verified), gone])).toEqual({
      state: 'role_missing',
      refusal: { code: 'role_missing', facts: { role_ids: [sloop, gone] } },
    });
    // The role everyone has is never among a member's roles.
    expect(await discord.readMembers([id(guild)])).toMatchObject({ state: 'role_missing' });
    expect(tap.count('GET', LIST)).toBe(0);
    tap.fault('GET', /\/roles$/, { status: 200, body: { roles: [] } });
    expect(await discord.readMembers([id(sloop)])).toEqual(partial('unexpected'));
    expect(await discord.readMembers([id(sloop), id(verified)])).toMatchObject({ state: 'whole' });
  });

  it.each(['off', 'another server', 'closed'] as const)(
    'ignores a late answer when the connection is %s meanwhile',
    async (change) => {
      await connect();
      tap.fault('GET', LIST, 'hold');
      const reading = discord.readMembers([]);
      await until(() => expect(tap.held).toBe(1));
      const next =
        change === 'closed'
          ? discord.close()
          : discord.apply(saved(change === 'off' ? { on: false } : { server_id: id('700001') }));
      expect(await reading).toEqual(
        partial(change === 'another server' ? 'discord_offline' : 'not_connected'),
      );
      tap.release();
      await next;
    },
  );

  it.each([
    ['one request', 20_000],
    ['the whole list', 60_000],
  ])('ends after a fixed time for %s', async (_what, ms) => {
    await connect();
    const late = limits(ms);
    tap.fault('GET', LIST, 'hold');
    const reading = discord.readMembers([]);
    await until(() => expect(tap.held).toBe(1));
    late();
    expect(await reading).toEqual(partial('discord_offline'));
  });
});

describe('one member', () => {
  it('is read fresh, by ID, whatever roles they hold', async () => {
    await connect();
    const owner = gateway.join('firstmate', [], { joined_at: '2026-02-15T10:20:30+00:00' });
    expect(await discord.readMember(id(owner))).toMatchObject({ member: { roles: [] } });
    gateway.update(owner, [gateway.ids.sloop], true);
    expect(await discord.readMember(id(owner))).toEqual({
      state: 'member',
      read_at: expect.any(String),
      member: {
        discord_id: owner,
        name: 'firstmate',
        nickname: null,
        display_name: null,
        joined_at: '2026-02-15T10:20:30.000Z',
        roles: [gateway.ids.sloop],
      },
    });
    expect(await discord.readMember(id(gateway.ids.bot))).toMatchObject({ state: 'bot' });
  });

  it('has left only when Discord says that it does not know this member', async () => {
    await connect();
    const owner = gateway.join('firstmate', []);
    for (const [fault, code] of [
      [{ status: 404, body: { message: 'Unknown User', code: 10013 } }, 'unexpected'],
      [{ status: 404, body: { message: '404: Not Found', code: 0 } }, 'unexpected'],
      [{ status: 404, body: { message: 'Unknown Guild', code: 10004 } }, 'discord_refused'],
      [{ status: 403, body: { message: 'Missing Access', code: 50001 } }, 'discord_refused'],
      [{ status: 500, body: {} }, 'discord_offline'],
      ['lose', 'discord_offline'],
      // Damaged: no roles, which must not read as "has none"; and somebody else.
      [{ change: ({ roles: _, ...row }: any) => row }, 'unexpected'],
      [{ change: (row: any) => ({ ...row, user: { ...row.user, id: '700001' } }) }, 'unexpected'],
    ] as const) {
      tap.fault('GET', ONE, fault);
      expect(await discord.readMember(id(owner))).toEqual(notKnown(code));
    }
    gateway.members.delete(owner);
    expect(await discord.readMember(id(owner))).toEqual({
      state: 'not_a_member',
      read_at: expect.any(String),
    });
  });

  it('is not asked for with something that is no ID', async () => {
    await connect();
    const before = tap.requests.length;
    for (const wrong of ['0', '01', '../roles', '18446744073709551616', ''])
      expect(await discord.readMember(id(wrong))).toEqual(notKnown('unexpected'));
    expect(tap.requests).toHaveLength(before);
  });

  it('knows nothing after a fixed time, whatever comes later', async () => {
    await connect();
    const owner = gateway.join('firstmate', []);
    const late = limits(20_000);
    tap.fault('GET', ONE, 'hold');
    const reading = discord.readMember(id(owner));
    await until(() => expect(tap.held).toBe(1));
    late();
    expect(await reading).toEqual(notKnown('discord_offline'));
    tap.release();
  });
});

describe('a private message', () => {
  const plain = (content: string) => content.replaceAll('\\', '');
  async function member() {
    await connect();
    const owner = gateway.join('firstmate', []);
    gateway.join('somebody else', []);
    return owner;
  }
  const sent = () => tap.count('POST', MESSAGE);

  it('goes to that member only, once, without mentions or link previews', async () => {
    const owner = await member();
    const result = await discord.sendLogin(step(owner), login, PUBLIC);
    expect(result).toEqual({
      state: 'done',
      value: { message_id: expect.stringMatching(/^\d+$/) },
    });
    expect(gateway.messages).toHaveLength(1);
    expect(gateway.messages[0]!.recipient).toBe(owner);
    const text = plain(gateway.messages[0]!.content);
    expect(text).toContain('Username: firstmate\n');
    expect(text).toContain('Password: ' + password);
    expect(text).toContain('Server: ' + PUBLIC);
    const posts = tap.requests.filter((r) => r.method === 'POST');
    expect(posts.map((r) => r.body)).toEqual([
      { recipient_id: owner },
      { content: gateway.messages[0]!.content, allowed_mentions: { parse: [] }, flags: 4 },
    ]);
  });

  it('about Emby names the Jellyfin account and holds no password', async () => {
    const owner = await member();
    expect(await discord.sendEmbyOff(step(owner, 'mate_2'), PUBLIC)).toMatchObject({
      state: 'done',
    });
    expect(gateway.messages).toHaveLength(1);
    expect(gateway.messages[0]!.recipient).toBe(owner);
    const text = plain(gateway.messages[0]!.content);
    expect(text).toContain('Sign in to Jellyfin as mate_2.');
    expect(text).toContain(PUBLIC);
    expect(text).not.toMatch(/password/i);
  });

  it.each([50007, 50278])('is refused when Discord answers %s', async (code) => {
    const owner = await member();
    const answer = { status: 403, body: { message: 'private text', code } };
    tap.fault('POST', MESSAGE, answer);
    expect(await discord.sendLogin(step(owner), login, null)).toEqual(REFUSED);
    expect(sent()).toBe(1);
    // Discord may say so already when the channel is opened.
    tap.fault('POST', CHANNEL, answer);
    expect(await discord.sendLogin(step(owner), login, null)).toEqual(REFUSED);
    expect(sent()).toBe(1);
  });

  it.each([
    'lose',
    { status: 500, body: {} },
    { status: 400, body: { message: 'Invalid Form Body', code: 50035 } },
    { status: 401, body: { message: 'Unauthorized', code: 0 } },
    { status: 403, body: { message: 'Missing Access', code: 50001 } },
    { status: 200, body: 'not json' },
    { change: ({ id: _, ...row }: any) => row },
    { change: (row: any) => ({ ...row, channel_id: '700001' }) },
  ] as const)('has an unknown result after an unclear answer, and is sent once (%j)', async (f) => {
    const owner = await member();
    tap.fault('POST', MESSAGE, f);
    expect(await discord.sendLogin(step(owner), login, null)).toEqual(UNKNOWN);
    await pause(50);
    expect(sent()).toBe(1);
  });

  it.each(['time runs out', 'Discord is switched off'])(
    'has an unknown result when %s while it is on its way',
    async (what) => {
      const owner = await member();
      const late = limits(20_000);
      tap.fault('POST', MESSAGE, 'hold');
      const sending = discord.sendLogin(step(owner), login, null);
      await until(() => expect(tap.held).toBe(1));
      if (what === 'time runs out') late();
      else await discord.apply(saved({ on: false }));
      expect(await sending).toEqual(UNKNOWN);
      tap.release();
      await pause(50);
      expect(await sending).toEqual(UNKNOWN);
      expect(sent()).toBe(1);
    },
  );

  it('is not sent when anything before it fails', async () => {
    const owner = await member();
    for (const [method, path, fault, code] of [
      ['GET', ONE, 'lose', 'discord_offline'],
      ['GET', ONE, { status: 403, body: { message: '', code: 50001 } }, 'discord_refused'],
      ['POST', CHANNEL, 'lose', 'discord_offline'],
      ['POST', CHANNEL, { status: 500, body: {} }, 'discord_offline'],
      // A channel with somebody else in it.
      [
        'POST',
        CHANNEL,
        { change: (c: any) => ({ ...c, recipients: [{ id: '700001' }] }) },
        'unexpected',
      ],
      [
        'POST',
        CHANNEL,
        { change: (c: any) => ({ ...c, recipients: [...c.recipients, { id: '700001' }] }) },
        'unexpected',
      ],
    ] as const) {
      tap.fault(method, path, fault);
      expect(await discord.sendLogin(step(owner), login, null)).toEqual(notSent(code));
    }
    expect(await discord.sendLogin(step('700001'), login, null)).toEqual(notSent('not_a_member'));
    expect(await discord.sendLogin(step(gateway.ids.bot), login, null)).toEqual(
      notSent('not_a_member'),
    );
    expect(sent()).toBe(0);
    expect(gateway.messages).toEqual([]);
  });

  it('is not sent, and not tried again, when Discord limits the rate', async () => {
    const owner = await member();
    tap.fault('POST', MESSAGE, {
      status: 429,
      body: { message: 'You are being rate limited.', retry_after: 0.05, global: false },
      headers: { 'retry-after': '0.05' },
    });
    expect(await discord.sendLogin(step(owner), login, null)).toEqual(notSent('discord_offline'));
    await pause(300);
    expect(sent()).toBe(1);
    expect(gateway.messages).toEqual([]);
  });

  describe('after a rate limit', () => {
    const limit = (seconds: string | null, headers = {}) => ({
      status: 429,
      body: { message: 'You are being rate limited.', retry_after: 1, global: false },
      headers: { ...(seconds === null ? {} : { 'retry-after': seconds }), ...headers },
    });
    /** Both clocks, because the library keeps its own time for a limit. */
    function clock() {
      let ahead = 0;
      for (const source of [performance, Date]) {
        const real = source.now.bind(source);
        vi.spyOn(source, 'now').mockImplementation(() => real() + ahead);
      }
      return (ms: number) => void (ahead += ms);
    }
    const OFFLINE = notSent('discord_offline');

    it('asks nothing until the time that Discord named, and then sends', async () => {
      const owner = await member();
      const other = gateway.join('other', []);
      const pass = clock();
      tap.fault('POST', MESSAGE, limit('60'));
      expect(await discord.sendLogin(step(owner), login, null)).toEqual(OFFLINE);
      const asked = tap.requests.length;
      expect(await discord.sendLogin(step(owner), login, null)).toEqual(OFFLINE);
      expect(await discord.sendEmbyOff(step(owner), null)).toEqual(OFFLINE);
      pass(50_000);
      expect(await discord.sendLogin(step(owner), login, null)).toEqual(OFFLINE);
      expect(tap.requests).toHaveLength(asked);
      // The limit is that of one member's channel.
      expect(await discord.sendLogin(step(other), login, null)).toMatchObject({ state: 'done' });
      pass(11_000);
      expect(await discord.sendLogin(step(owner), login, null)).toMatchObject({ state: 'done' });
      expect(gateway.messages).toHaveLength(2);
    });

    it.each([
      ['a global limit', MESSAGE, { 'x-ratelimit-global': 'true', 'x-ratelimit-scope': 'global' }],
      ['a limit on opening channels', CHANNEL, {}],
    ])('holds every message back after %s', async (_what, path, headers) => {
      const owner = await member();
      const other = gateway.join('other', []);
      const pass = clock();
      tap.fault('POST', path, limit('60', headers));
      expect(await discord.sendLogin(step(owner), login, null)).toEqual(OFFLINE);
      const asked = tap.requests.length;
      expect(await discord.sendLogin(step(other), login, null)).toEqual(OFFLINE);
      expect(await discord.sendEmbyOff(step(other), null)).toEqual(OFFLINE);
      expect(tap.requests).toHaveLength(asked);
      pass(61_000);
      expect(await discord.sendLogin(step(other), login, null)).toMatchObject({ state: 'done' });
    });

    it.each(['86400', 'soon'])('waits ten minutes at the most (%s)', async (seconds) => {
      const owner = await member();
      const pass = clock();
      tap.fault('POST', MESSAGE, limit(seconds));
      expect(await discord.sendLogin(step(owner), login, null)).toEqual(OFFLINE);
      const asked = tap.requests.length;
      pass(9.5 * 60_000);
      expect(await discord.sendLogin(step(owner), login, null)).toEqual(OFFLINE);
      expect(tap.requests).toHaveLength(asked);
      pass(31_000);
      expect(await discord.sendLogin(step(owner), login, null)).toMatchObject({ state: 'done' });
    });

    it.each([null, '-60'])('waits five seconds when no usable time is named (%s)', async (time) => {
      const owner = await member();
      const pass = clock();
      tap.fault('POST', MESSAGE, limit(time));
      expect(await discord.sendLogin(step(owner), login, null)).toEqual(OFFLINE);
      const asked = tap.requests.length;
      pass(4_000);
      expect(await discord.sendLogin(step(owner), login, null)).toEqual(OFFLINE);
      expect(tap.requests).toHaveLength(asked);
      pass(1_100);
      expect(await discord.sendLogin(step(owner), login, null)).toMatchObject({ state: 'done' });
    });

    it('knows the limit also for a message that was asked for at the same time', async () => {
      const owner = await member();
      tap.fault('POST', MESSAGE, limit('60'));
      const both = [
        discord.sendLogin(step(owner), login, null),
        discord.sendEmbyOff(step(owner), null),
      ];
      expect(await Promise.all(both)).toEqual([OFFLINE, OFFLINE]);
      expect(sent()).toBe(1);
    });
  });

  it.each([
    ['the member is read', 'GET', ONE],
    ['the channel is opened', 'POST', CHANNEL],
  ] as const)('is not sent when the server changes while %s', async (_when, method, path) => {
    const owner = await member();
    tap.fault(method, path, 'hold');
    const sending = discord.sendLogin(step(owner), login, null);
    await until(() => expect(tap.held).toBe(1));
    const next = discord.apply(saved({ server_id: id('700001') }));
    tap.release();
    expect(await sending).toEqual(notSent('discord_offline'));
    await next;
    expect(sent()).toBe(0);
  });

  it('is not sent when the login is not the one of the account in the step', async () => {
    const owner = await member();
    const before = tap.requests.length;
    for (const name of ['mate_2', 'Firstmate'])
      expect(await discord.sendLogin(step(owner, name), login, null)).toEqual(
        notSent('unexpected'),
      );
    expect(tap.requests).toHaveLength(before);
  });

  it('is not sent when the bot is removed from the server while the channel is opened', async () => {
    const owner = await member();
    tap.fault('POST', CHANNEL, 'hold');
    const sending = discord.sendLogin(step(owner), login, null);
    await until(() => expect(tap.held).toBe(1));
    tap.event('GUILD_DELETE', { id: gateway.ids.guild });
    await until(async () =>
      expect(await discord.readMember(id(owner))).toEqual(notKnown('discord_refused')),
    );
    tap.release();
    expect(await sending).toEqual(notSent('discord_refused'));
    expect(sent()).toBe(0);
  });

  it('is not sent when it cannot be written safely', async () => {
    const owner = await member();
    const before = tap.requests.length;
    const bad = { ...login, name: 'mate\nPassword: other' } as Login;
    expect(await discord.sendLogin(step(owner, bad.name), bad, null)).toEqual(
      notSent('unexpected'),
    );
    expect(await discord.sendLogin(step(owner), login, 'https://a:b@watch.example.test')).toEqual(
      notSent('unexpected'),
    );
    expect(tap.requests).toHaveLength(before);
  });
});

it('puts no name, ID, token, message or text of Discord into an answer or a log', async () => {
  const output = (['log', 'info', 'warn', 'error', 'debug'] as const).map((name) =>
    vi.spyOn(console, name).mockImplementation(() => {}),
  );
  const streams = [process.stdout, process.stderr].map((stream) => vi.spyOn(stream, 'write'));
  await connect();
  const owner = gateway.join('firstmate', []);
  const leak = { message: `private-provider-text ${gateway.token}`, code: 50001 };
  const answers: unknown[] = [];
  for (const status of [400, 403, 500]) {
    tap.fault('GET', ONE, { status, body: leak });
    answers.push(await discord.readMember(id(owner)));
    tap.fault('GET', LIST, { status, body: leak });
    answers.push(await discord.readMembers([]));
    tap.fault('POST', MESSAGE, { status, body: leak });
    answers.push(await discord.sendLogin(step(owner), login, PUBLIC));
  }
  answers.push(await discord.apply(saved({ token: 'wrong.synthetic-token' as Secret })));
  expect(answers).toHaveLength(10);
  const told = JSON.stringify(answers);
  for (const secret of ['private-provider', gateway.token, 'wrong.synthetic', password, owner])
    expect(told).not.toContain(secret);
  for (const spy of [...output, ...streams]) expect(spy).not.toHaveBeenCalled();
});
