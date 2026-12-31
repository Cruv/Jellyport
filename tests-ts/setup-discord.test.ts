import { afterEach, expect, it, vi } from 'vitest';
import type { Discord } from '../server/contracts.js';
import { makeDiscord } from '../server/discord/index.js';
import type { DiscordId, Secret } from '../server/http/answers.js';
import { startTap, type Tap } from './fixtures/discord-tap.js';
import { startGateway } from './fixtures/gateway.js';

const APPLICATION = '/applications/@me';
const SERVERS = '/users/@me/guilds?limit=200';
let gateway: Awaited<ReturnType<typeof startGateway>>, tap: Tap, discord: Discord;
let roles: string;

async function start(observe_only = false) {
  gateway = await startGateway();
  tap = await startTap();
  discord = makeDiscord({ observe_only });
  roles = `/guilds/${gateway.ids.guild}/roles`;
}
const look = (server: string | null = null, token = gateway.token) =>
  discord.lookUp(token as Secret, server as DiscordId | null);
const refusal = (code: string) => ({ ok: false, refusal: { code, facts: {} } });
const paths = () => tap.requests.map((r) => r.path);

afterEach(async () => {
  vi.restoreAllMocks();
  await discord?.close();
  await tap?.close();
  await gateway?.close();
});

it.each([false, true])(
  'finds the servers, then the ordinary roles of one, without connecting (observe-only %s)',
  async (observe_only) => {
    await start(observe_only);
    const { ids } = gateway;
    const servers = [{ id: ids.guild, name: 'Synthetic Crew' }];
    expect(await look()).toEqual({
      ok: true,
      value: { application_id: ids.bot, servers, roles: [] },
    });
    gateway.faults.administratorRole = ids.admin;
    tap.fault('GET', /\/roles$/, {
      change: (rows) => [
        ...rows,
        { ...rows[2], id: '700001' }, // a second "Sloop"
        { ...rows[2], id: '700002', managed: true, tags: { bot_id: '700003' } },
        { ...rows[2], id: '700004', managed: undefined },
      ],
    });
    const found = await look(ids.guild);
    expect(found).toEqual({
      ok: true,
      value: {
        application_id: ids.bot,
        servers,
        roles: [
          { id: ids.tos, name: 'Blackbeard ToS' },
          { id: ids.brigantine, name: 'Brigantine' },
          { id: ids.galleon, name: 'Galleon' },
          ...[ids.sloop, '700001']
            .sort((a, b) => a.localeCompare(b))
            .map((id) => ({
              id,
              name: 'Sloop',
            })),
          { id: ids.verified, name: 'Verified Crewmember' },
        ],
      },
    });
    expect(JSON.stringify(found)).not.toContain(gateway.token);
    expect(paths()).toEqual([APPLICATION, SERVERS, APPLICATION, SERVERS, roles]);
    expect(tap.requests.every((r) => r.method === 'GET')).toBe(true);
    expect(tap.control.upgrades).toBe(0);
  },
);

it('asks only fixed addresses, and only about a server the bot has joined', async () => {
  await start();
  for (const token of ['', 'fake\r\nheaders', 'with space'])
    expect(await look(null, token)).toEqual(refusal('discord_refused'));
  for (const server of ['../guilds', '0', '18446744073709551616'])
    expect(await look(server)).toEqual(refusal('discord_refused'));
  expect(paths()).toEqual([]);
  expect(await look('700001')).toEqual(refusal('discord_refused'));
  expect(paths()).toEqual([APPLICATION, SERVERS]);
});

it('reads the server list page by page, and never the member list', async () => {
  await start();
  const { guild } = gateway.ids;
  tap.fault('GET', /guilds\?limit=200$/, {
    status: 200,
    body: Array.from({ length: 200 }, (_, i) => ({ id: String(200000 + i), name: 'Other' })),
  });
  const found = await look(guild);
  expect(found.ok && found.value.servers).toHaveLength(201);
  expect(paths()).toEqual([APPLICATION, SERVERS, SERVERS + '&after=200199', roles]);
});

it('turns every failure into a code, without the token or a text of Discord', async () => {
  await start();
  const { token, ids } = gateway;
  expect(await look(null, 'wrong.synthetic-token')).toEqual(refusal('discord_refused'));
  for (const [fault, code] of [
    ['lose', 'discord_offline'],
    [{ status: 401, body: token }, 'discord_refused'],
    [{ status: 403, body: token }, 'discord_refused'],
    [{ status: 429, body: token }, 'discord_offline'],
    [{ status: 500, body: token }, 'discord_offline'],
    [
      { status: 302, body: '', headers: { location: 'https://other.example.test' } },
      'discord_offline',
    ],
    [{ status: 200, body: token }, 'unexpected'],
    [{ status: 200, body: token.repeat(50_000) }, 'unexpected'],
    [{ status: 200, body: { id: 700001 } }, 'unexpected'],
  ] as const) {
    tap.fault('GET', /^\/applications\/@me$/, fault);
    expect(await look()).toEqual(refusal(code));
  }
  const role = { id: '700001', name: 'Sloop', managed: false, permissions: '0' };
  for (const body of [
    [{ ...role, guild_id: '700009' }],
    [role, role],
    [{ ...role, name: token }],
    [{ ...role, name: '' }],
    [{ ...role, permissions: undefined }],
    { roles: [] },
  ]) {
    tap.fault('GET', /\/roles$/, { status: 200, body });
    expect(await look(ids.guild)).toEqual(refusal('unexpected'));
  }
});

it('ends after a fixed time, and when Discord is closed', async () => {
  await start();
  const late = new AbortController();
  const real = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) =>
    ms === 15_000 ? late.signal : real(ms),
  );
  tap.fault('GET', /^\/applications\/@me$/, 'hold', 2);
  const first = look();
  await vi.waitFor(() => expect(tap.held).toBe(1));
  late.abort();
  expect(await first).toEqual(refusal('discord_offline'));
  vi.restoreAllMocks();
  const second = look();
  await vi.waitFor(() => expect(tap.held).toBe(2));
  await discord.close();
  expect(await second).toEqual(refusal('discord_offline'));
  expect(await look()).toEqual(refusal('discord_offline'));
});
