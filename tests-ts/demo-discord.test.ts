/**
 * The pretend Discord of a demo (3.3) answers like the real one (1.5), call by call and failure by
 * failure, and can reach nothing. The real one talks to the stand-in gateway of its own tests.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  Discord,
  DiscordConnection,
  Login,
  MessageTarget,
  StepRef,
} from '../server/contracts.js';
import { PRETEND_ROLES, type PretendPerson } from '../server/demo.js';
import { DEMO_DISCORD, demoRole, makeDemoDiscord } from '../server/discord/demo.js';
import { makeDiscord } from '../server/discord/index.js';
import type { DiscordId, Secret } from '../server/http/answers.js';
import { startTap, type Tap } from './fixtures/discord-tap.js';
import { startGateway } from './fixtures/gateway.js';

vi.setConfig({ testTimeout: 30_000 });

const SOURCE = resolve(import.meta.dirname, '../server/discord/demo.ts');

const JOINED = '2026-02-15T10:20:30.000Z';
const who = (username: string, rest: Partial<PretendPerson> = {}): PretendPerson => ({
  username,
  nickname: null,
  display_name: null,
  in_server: true,
  joined_days_ago: 1,
  roles: ['sloop', 'verified'],
  refuses_messages: false,
  emby: [],
  jellyfin: [],
  ...rest,
});
const PEOPLE = [
  who('firstmate', { nickname: 'First Mate' }),
  who('passenger', { roles: [] }),
  who('shut_door', { refuses_messages: true }),
  who('fog_bank'),
  who('lost_echo'),
];

describe('the pretend Discord', () => {
  it('imports nothing that knows Discord or opens a connection, however far one looks', () => {
    const outside = new Set<string>();
    const files = new Set([SOURCE]);
    for (const file of files) {
      const source = readFileSync(file, 'utf8');
      for (const [, from] of source.matchAll(
        /^(?:import|export)(?! type)(?:[^;'"]*\bfrom)?\s*'([^']+)'/gm,
      ))
        if (from!.startsWith('.')) files.add(resolve(dirname(file), from!.replace(/js$/, 'ts')));
        else outside.add(from!);
      // Nor by another way than an import.
      expect(source).not.toMatch(
        /\bimport\s*\(|\brequire\b|\bfetch\b|\bWebSocket\b|\bEventSource\b|\bglobalThis\b|\bprocess\b/,
      );
    }
    expect([...outside]).toEqual(['node:crypto']);
    expect([...files].map((file) => file.split('/server/')[1]).sort()).toEqual([
      'credential-message.ts',
      'discord/demo.ts',
      'discord/ids.ts',
      'refuse.ts',
    ]);
  });
});

describe('the members who join later', () => {
  const NEW = ['paper_crane', 'rope_ladder', 'salt_lamp', 'tin_whistle'];
  async function community(known: ReadonlyMap<DiscordId | null, string | null> = new Map()) {
    let joining = false;
    const discord = makeDemoDiscord({
      people: PEOPLE,
      roles: PRETEND_ROLES,
      known,
      joining: () => joining,
      night: () => {},
    })({ observe_only: false });
    await discord.apply({
      ...DEMO_DISCORD,
      on: true,
      token: DEMO_DISCORD.token as string as Secret,
    });
    let heard = 0;
    discord.onChange(() => heard++);
    const members = async () => {
      const reading = await discord.readMembers([]);
      return reading.state === 'whole' ? reading.members : [];
    };
    const newcomers = async () => (await members()).filter(({ name }) => NEW.includes(name));
    return { newcomers, members, let: (on: boolean) => (joining = on), heard: () => heard };
  }

  it('join together, once and with an event, when they may; and stay when they no longer may', async () => {
    const t = await community();
    expect([await t.newcomers(), t.heard()]).toEqual([[], 0]);
    t.let(true);
    const joined = await t.newcomers();
    expect(joined.map(({ name }) => name)).toEqual(NEW);
    expect(t.heard()).toBe(1);
    t.let(false);
    expect([await t.newcomers(), t.heard()]).toEqual([joined, 1]);
  });

  it('are there from the start when the records know them, since the same moment', async () => {
    const first = await community();
    first.let(true);
    const id = (await first.newcomers())[0]!.discord_id;
    const again = await community(new Map([[id, JOINED]]));
    expect((await again.newcomers()).map(({ joined_at }) => joined_at)[0]).toBe(JOINED);
    expect(again.heard()).toBe(0);
  });

  it('and nobody else has an ID that a real person can have before the year 2100', async () => {
    const t = await community();
    t.let(true);
    const ids = [
      DEMO_DISCORD.server_id,
      DEMO_DISCORD.application_id,
      ...Object.keys(PRETEND_ROLES).map((role) => demoRole(role as 'sloop')),
      ...(await t.members()).map(({ discord_id }) => discord_id),
    ];
    expect(new Set(ids).size).toBe(2 + 5 + PEOPLE.length + NEW.length);
    // An ID holds the time it was made, in milliseconds since the start of 2015.
    for (const id of ids)
      expect(new Date(Number(BigInt(id) >> 22n) + 1_420_070_400_000).getFullYear()).toBeGreaterThan(
        2100,
      );
  });
});

// --- the same call to both ------------------------------------------------------------------------

const PUBLIC = 'https://watch.example.test';
const STRANGER = '700001' as DiscordId;
const login = { name: 'firstmate', password: 'aBC23Def45GH' } as unknown as Login;
const MESSAGE = /^\/channels\/\d+\/messages$/;
const ONE = /\/members\/\d+$/;

interface Side {
  readonly discord: Discord;
  readonly saved: DiscordConnection;
  readonly role: (name: 'sloop' | 'verified') => DiscordId;
  readonly member: (name: string) => DiscordId;
  /** What this side calls things, in the words of the test. */
  readonly names: ReadonlyMap<string, string>;
}
let gateway: Awaited<ReturnType<typeof startGateway>> | null = null;
let tap: Tap;
let real: Side, pretend: Side;

afterEach(async () => {
  await real?.discord.close();
  await pretend?.discord.close();
  if (!gateway) return;
  await tap.close();
  await gateway.close();
  gateway = null;
});

async function start(observe_only = false) {
  gateway = await startGateway();
  tap = await startTap();
  const { ids } = gateway;
  const joined = new Map(
    PEOPLE.map(({ username, nickname, roles }) => {
      const given = roles.map((role) => ids[role]);
      const options = { joined_at: JOINED, ...(nickname && { nick: nickname }) };
      return [username, gateway!.join(username, given, options) as DiscordId];
    }),
  );
  gateway.refused.add(joined.get('shut_door')!);
  real = {
    discord: makeDiscord({ observe_only }),
    saved: {
      on: true,
      token: gateway.token as Secret,
      application_id: ids.bot as DiscordId,
      server_id: ids.guild as DiscordId,
    },
    role: (name) => ids[name] as DiscordId,
    member: (name) => joined.get(name)!,
    names: new Map([
      [ids.guild, 'SERVER'],
      [ids.bot, 'BOT'],
      ['Synthetic Crew', 'SERVER NAME'],
      ...[...joined].map(([name, id]) => [id, name] as const),
      ...Object.keys(PRETEND_ROLES).map((role) => [ids[role as 'sloop'], role] as const),
    ]),
  };

  const community = {
    people: PEOPLE,
    roles: PRETEND_ROLES,
    joining: () => false,
    night: () => {},
  };
  // Read once without the dates, to learn the IDs.
  const first = makeDemoDiscord({ ...community, known: new Map([[null, null]]) })({ observe_only });
  const saved = { ...DEMO_DISCORD, on: true, token: DEMO_DISCORD.token as string as Secret };
  await first.apply(saved);
  const reading = await first.readMembers([]);
  if (reading.state !== 'whole') throw new Error('Not whole');
  const found = new Map(reading.members.map((member) => [member.name, member.discord_id]));
  const known = new Map(reading.members.map(({ discord_id }) => [discord_id, JOINED]));
  pretend = {
    discord: makeDemoDiscord({ ...community, known })({ observe_only }),
    saved,
    role: demoRole,
    member: (name) => found.get(name)!,
    names: new Map<string, string>([
      [DEMO_DISCORD.server_id, 'SERVER'],
      [DEMO_DISCORD.application_id, 'BOT'],
      [DEMO_DISCORD.server_name, 'SERVER NAME'],
      ...[...found].map(([name, id]) => [id, name] as const),
      ...Object.keys(PRETEND_ROLES).map((role) => [demoRole(role as 'sloop'), role] as const),
    ]),
  };
}

/** An answer without what has to differ: whose ID it is, the time, and the ID of a message. */
function plain({ names }: Side, answer: unknown): unknown {
  const told: string | undefined = JSON.stringify(answer, (key, value) => {
    if (['started_at', 'finished_at', 'read_at'].includes(key)) return 'TIME';
    if (key === 'message_id') return /^[1-9]\d{17,19}$/.test(value) ? 'MESSAGE' : value;
    // The gateway has one role more. It stands for nothing in a demo.
    if (key === 'roles' && Array.isArray(value))
      return value.filter((role) => role?.name !== 'Captain');
    if (key === 'members')
      return value.toSorted((a: { name: string }, b: { name: string }) =>
        a.name < b.name ? -1 : 1,
      );
    return typeof value === 'string' ? (names.get(value) ?? value) : value;
  });
  return told === undefined ? undefined : JSON.parse(told);
}
/** Both answer the same. Says what. */
async function same(call: (side: Side) => Promise<unknown>): Promise<unknown> {
  const theirs = plain(real, await call(real));
  expect(plain(pretend, await call(pretend))).toEqual(theirs);
  return theirs;
}
const step = (discord_id: DiscordId, name = 'firstmate') =>
  ({
    target: { discord_id, account: { server: 'jellyfin', name } } as unknown as MessageTarget,
  }) as unknown as StepRef<'send_login'> & StepRef<'send_emby_off'>;
const connect = () => same(({ discord, saved }) => discord.apply(saved));

const refusal = (state: string, code: string) => ({
  state,
  refusal: expect.objectContaining({ code }),
});
/** The three kinds of call that depend on the connection all say this. */
async function everythingSays(code: string) {
  expect(await same(({ discord, role }) => discord.readMembers([role('sloop')]))).toEqual(
    refusal('partial', code),
  );
  const one = await same(({ discord, member }) => discord.readMember(member('firstmate')));
  expect(one).toEqual(refusal('not_known', code));
  for (const send of ['sendLogin', 'sendEmbyOff'] as const)
    expect(await same((side) => message(side, send))).toEqual(refusal('not_sent', code));
}
const message = (
  { discord, member }: Side,
  send: 'sendLogin' | 'sendEmbyOff' = 'sendLogin',
  to = 'firstmate',
) => {
  const target = step(member(to));
  return send === 'sendLogin'
    ? discord.sendLogin(target, login, PUBLIC)
    : discord.sendEmbyOff(target, PUBLIC);
};

describe('what the pretend Discord answers is what the real one answers', () => {
  it('for the members, one member and the roles', async () => {
    await start();
    expect(await connect()).toEqual({ ok: true });
    const whole = await same(({ discord, role }) =>
      discord.readMembers([role('sloop'), role('verified')]),
    );
    expect(whole).toMatchObject({ state: 'whole', server_id: 'SERVER' });
    expect((whole as { members: unknown[] }).members[0]).toEqual({
      discord_id: 'firstmate',
      name: 'firstmate',
      nickname: 'First Mate',
      display_name: null,
      joined_at: JOINED,
      roles: ['sloop', 'verified'],
    });
    for (const [asked, state] of [
      [({ member }: Side) => member('firstmate'), 'member'],
      [({ saved }: Side) => saved.application_id!, 'bot'],
      [() => STRANGER, 'not_a_member'],
    ] as const)
      expect(await same((side) => side.discord.readMember(asked(side)))).toMatchObject({ state });
    // A role that does not exist, and the one that everybody has.
    const missing = await same(({ discord, role, saved }) =>
      discord.readMembers([role('sloop'), STRANGER, saved.server_id!]),
    );
    expect(missing).toEqual({
      state: 'role_missing',
      refusal: { code: 'role_missing', facts: { role_ids: [STRANGER, 'SERVER'] } },
    });
  });

  it('for something that is no ID', async () => {
    await start();
    await connect();
    for (const wrong of ['0', '01', '../roles', '18446744073709551616', ''])
      expect(await same(({ discord }) => discord.readMember(wrong as DiscordId))).toEqual(
        refusal('not_known', 'unexpected'),
      );
  });

  it('while it is off or not set up, and after it was closed', async () => {
    await start();
    for (const less of [{ on: false }, { token: null }, { server_id: null }]) {
      const answer = await same(({ discord, saved }) => discord.apply({ ...saved, ...less }));
      expect(answer).toEqual({ ok: true });
      await everythingSays('not_connected');
    }
    await connect();
    await same(({ discord }) => discord.close());
    await everythingSays('not_connected');
    expect(await connect()).toEqual({ ok: true });
    await everythingSays('not_connected');
    // Whatever it is asked about, unless it is no token or no ID.
    for (const [token, server, code] of [
      [null, null, 'discord_offline'],
      ['wrong.synthetic-token', null, 'discord_offline'],
      [null, STRANGER, 'discord_offline'],
      ['not a token', null, 'discord_refused'],
      [null, 'not an ID', 'discord_refused'],
    ] as const)
      expect(
        await same(({ discord, saved }) =>
          discord.lookUp((token as Secret | null) ?? saved.token!, server as DiscordId | null),
        ),
      ).toMatchObject({ ok: false, refusal: { code } });
  });

  it.each<[string, { token?: Secret; server_id?: DiscordId }]>([
    ['another token', { token: 'wrong.synthetic-token' as Secret }],
    ['a server that the bot is not in', { server_id: STRANGER }],
  ])('discord_refused, with %s', async (_what, other) => {
    await start();
    const answer = await same(({ discord, saved }) => discord.apply({ ...saved, ...other }));
    expect(answer).toEqual({ ok: false, refusal: { code: 'discord_refused', facts: {} } });
    await everythingSays('discord_refused');
    const look = await same(({ discord, saved }) =>
      discord.lookUp(other.token ?? saved.token!, other.server_id ?? null),
    );
    expect(look).toEqual({ ok: false, refusal: { code: 'discord_refused', facts: {} } });
  });

  it('discord_offline, about somebody of whom Discord says nothing', async () => {
    await start();
    await connect();
    tap.fault('GET', ONE, 'lose');
    expect(await same(({ discord, member }) => discord.readMember(member('fog_bank')))).toEqual(
      refusal('not_known', 'discord_offline'),
    );
    for (const send of ['sendLogin', 'sendEmbyOff'] as const) {
      tap.fault('GET', ONE, 'lose');
      expect(await same((side) => message(side, send, 'fog_bank'))).toEqual(
        refusal('not_sent', 'discord_offline'),
      );
    }
  });

  it.each(['sendLogin', 'sendEmbyOff'] as const)('for a message, %s', async (send) => {
    await start();
    await connect();
    expect(await same((side) => message(side, send))).toEqual({
      state: 'done',
      value: { message_id: 'MESSAGE' },
    });
    expect(await same((side) => message(side, send, 'shut_door'))).toEqual(
      refusal('refused', 'message_refused'),
    );
    tap.fault('POST', MESSAGE, 'lose');
    expect(await same((side) => message(side, send, 'lost_echo'))).toEqual(
      refusal('unknown', 'result_unknown'),
    );
    const to = (side: Side, id: DiscordId, name?: string, url = PUBLIC) =>
      send === 'sendLogin'
        ? side.discord.sendLogin(step(id, name), { ...login, name: name ?? login.name }, url)
        : side.discord.sendEmbyOff(step(id, name), url);
    // Somebody who left, and a bot.
    for (const id of [() => STRANGER, ({ saved }: Side) => saved.application_id!])
      expect(await same((side) => to(side, id(side)))).toEqual(refusal('not_sent', 'not_a_member'));
    // What cannot be written safely, also when nobody could be asked about the member.
    const mate = ({ member }: Side) => member('firstmate');
    for (const [name, url] of [
      ['mate\nPassword: other', PUBLIC],
      ['firstmate', 'https://a:b@watch.example.test'],
      ['firstmate', 'ftp://watch.example.test'],
      ['firstmate', 'https://watch.example.test/<b>'],
    ] as const)
      expect(await same((side) => to(side, mate(side), name, url))).toEqual(
        refusal('not_sent', 'unexpected'),
      );
    if (send === 'sendLogin')
      expect(
        await same((side) => side.discord.sendLogin(step(mate(side), 'mate_2'), login, null)),
      ).toEqual(refusal('not_sent', 'unexpected'));
  });

  it('in an observe-only start, which reads and sends nothing', async () => {
    await start(true);
    for (const _ of ['before', 'after']) {
      for (const send of ['sendLogin', 'sendEmbyOff'] as const)
        expect(await same((side) => message(side, send))).toEqual(
          refusal('not_sent', 'observe_only'),
        );
      await connect();
    }
    expect(await same(({ discord }) => discord.readMembers([]))).toMatchObject({ state: 'whole' });
  });

  it('for a look at the servers of a token, and calls its own one a demo', async () => {
    await start();
    const servers = [{ id: 'SERVER', name: 'SERVER NAME' }];
    expect(await same(({ discord, saved }) => discord.lookUp(saved.token!, null))).toEqual({
      ok: true,
      value: { application_id: 'BOT', servers, roles: [] },
    });
    const both = await same(({ discord, saved }) => discord.lookUp(saved.token!, saved.server_id));
    expect((both as { value: { roles: unknown[] } }).value.roles).toHaveLength(5);
    expect(await same(({ discord }) => discord.lookUp('not a token' as Secret, null))).toEqual({
      ok: false,
      refusal: { code: 'discord_refused', facts: {} },
    });
    expect(DEMO_DISCORD.server_name).toMatch(/demo/i);
  });

  it('and both say when they are connected, once, whatever a listener does', async () => {
    await start();
    const heard = new Map<Side, number>([
      [real, 0],
      [pretend, 0],
    ]);
    for (const side of [real, pretend]) {
      side.discord.onChange(() => {
        throw new Error('A listener that fails.');
      });
      side.discord.onChange(() => heard.set(side, heard.get(side)! + 1));
    }
    await connect();
    await connect();
    expect([...heard.values()]).toEqual([1, 1]);
  });
});
