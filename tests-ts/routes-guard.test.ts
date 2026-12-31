// What holds for every route together: the list of routes, the sign-in, `seen`, an observe-only
// start, and the limits of the server (task 3.2, decisions E and J, safeguard 1 of 4.1).
import { readdirSync, readFileSync } from 'node:fs';
import { request, type Server as HttpServer } from 'node:http';
import { Server } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MINUTE, startRoutes, uuid, type Routes, type RoutesOptions } from './fixtures/routes.js';
import { MediaClient } from '../server/media.js';
import { ROUTES, SEEN_ROUTES, type Route, type SeenRoute } from '../server/http/answers.js';

let t: Routes;
const start = async (options: RoutesOptions = {}) => {
  t = await startRoutes(options);
  await t.open();
};
afterEach(async () => {
  await t.close();
});
const split = (route: string) => route.split(' ') as [string, string];

/** Starts the app again and returns the server that listens for it. */
async function webServer(): Promise<HttpServer> {
  const servers = new Set<Server>();
  const listen = Server.prototype.listen;
  const spy = vi.spyOn(Server.prototype, 'listen').mockImplementation(function (
    this: Server,
    ...given: unknown[]
  ) {
    servers.add(this);
    return Reflect.apply(listen, this, given) as Server;
  } as typeof listen);
  try {
    await t.joined.restart();
  } finally {
    spy.mockRestore();
  }
  const { port } = new URL(t.url);
  const web = [...servers].filter((server) => {
    const address = server.address();
    return typeof address === 'object' && address?.port === Number(port);
  });
  expect(web).toHaveLength(1);
  return web[0] as HttpServer;
}

describe('without preparation', () => {
  beforeEach(() => start());

  it('has exactly the routes of the design', () => {
    const own = t.app.routes.filter((route) => !route.startsWith('HEAD '));
    const pages = ['GET /', 'GET /*'];
    expect([...own].sort()).toEqual([...ROUTES, ...pages].sort());
    // A HEAD stands beside a GET and nothing else.
    for (const head of t.app.routes.filter((route) => route.startsWith('HEAD ')))
      expect(own).toContain(head.replace('HEAD', 'GET'));
  });

  it('asks for a sign-in on every route but the open ones, and gives nothing out', async () => {
    const anyone: Route[] = [
      'GET /api/session',
      'POST /api/login',
      'POST /api/logout',
      'GET /health',
    ];
    await t.session();
    for (const route of ROUTES) {
      if (anyone.includes(route) || route.includes('/setup')) continue;
      const answer = await t.refused(route, split(route)[0] === 'GET' ? undefined : {}, { id: 1 });
      expect([route, answer.status, answer.code]).toEqual([route, 401, 'signed_out']);
    }
    expect(t.writes()).toEqual([]);
  });

  it('refuses a change without the token, from another page, and by another host', async () => {
    await t.signIn();
    const saved = t.saved();
    const body = { request_id: uuid(), name: 'grandpa_joe' };
    const add = (headers: Record<string, string>) =>
      t.send('POST', '/api/people', {
        headers: { ...t.mine(), 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      });
    for (const headers of <Record<string, string>[]>[
      { 'x-csrf-token': '' },
      { 'x-csrf-token': 'x'.repeat(43) },
      { origin: 'https://other.example.test' },
      { 'sec-fetch-site': 'cross-site' },
    ])
      expect((await add(headers)).status).toBe(403);
    expect(t.saved()).toEqual(saved);
    // Headers of a proxy are not believed: neither the host, nor the address, nor the protocol.
    const told = await t.send('GET', '/api/session', {
      headers: {
        'x-forwarded-host': 'other.example.test',
        'x-forwarded-for': '198.51.100.7',
        'x-forwarded-proto': 'https',
      },
    });
    expect(told.status).toBe(200);
    expect(told.headers.getSetCookie().join()).not.toMatch(/secure/i);
    const { port } = new URL(t.url);
    const other = await new Promise<number>((resolve, reject) =>
      request(
        { host: '127.0.0.1', port, path: '/api/session', headers: { host: 'other.example.test' } },
        (response) => {
          response.resume();
          resolve(response.statusCode!);
        },
      )
        .on('error', reject)
        .end(),
    );
    expect(other).toBeGreaterThanOrEqual(400);
  });

  it('refuses a request of more than 64 KiB, and answers it with a code', async () => {
    await t.signIn();
    const name = 'x'.repeat(64 * 1024);
    const big = await t.refused('POST /api/people', { request_id: uuid(), name });
    expect(big).toMatchObject({ status: 413 });
    expect(JSON.stringify(big)).not.toContain('xxx');
    const fits = await t.refused('POST /api/people', {
      request_id: uuid(),
      name: 'x'.repeat(60_000),
    });
    expect(fits).toMatchObject({ status: 400, code: 'bad_request' });
  });

  it('answers what is not a route with a code, not with a sentence or a page', async () => {
    for (const path of ['/', '/index.html', '/api/none', '/api/state/1', '/../server/main.ts']) {
      const { status, body } = await t.send('GET', path);
      expect([path, status >= 400]).toEqual([path, true]);
      expect(Object.keys(body as object).sort()).toEqual(['code', 'facts']);
    }
    const { body } = await t.send('GET', '/health');
    expect(body).toEqual({ status: 'ok' });
  });

  it('counts tries by the real address, whatever a header says it is', async () => {
    await t.signIn();
    const look = (n: number) =>
      t.send('POST', '/api/settings/discord/look', {
        headers: {
          ...t.mine(),
          'content-type': 'application/json',
          'x-forwarded-for': `198.51.100.${n}`,
          forwarded: `for=198.51.100.${n}`,
          'x-real-ip': `198.51.100.${n}`,
        },
        body: JSON.stringify({ token: null, server_id: t.world.discord.server_id }),
      });
    const statuses: number[] = [];
    for (let n = 1; n <= 21; n++) statuses.push((await look(n)).status);
    expect(statuses.slice(0, 20)).not.toContain(429);
    expect(statuses[20]).toBe(429);
    // Fastify is told not to believe them either, and nobody asks it who somebody is.
    const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
    expect(read('../server/main.ts')).toMatch(/trustProxy: false,/);
    for (const folder of ['../server/http/', '../server/http/routes/'])
      for (const name of readdirSync(new URL(folder, import.meta.url)))
        if (name.endsWith('.ts'))
          expect(read(folder + name)).not.toMatch(/request\.(ips?|host|hostname|protocol)\b/);
  }, 30_000);

  it('gives a request 30 seconds to arrive and a connection 75 seconds of silence', async () => {
    expect(await webServer()).toMatchObject({ requestTimeout: 30_000, timeout: 75_000 });
  });

  it('has no hook before the guard, so that nothing is done for somebody who may not be let in', () => {
    const folder = new URL('../server/http/routes/', import.meta.url);
    const files = readdirSync(folder).map((name) => readFileSync(new URL(name, folder), 'utf8'));
    for (const source of files) expect(source).not.toMatch(/addHook/);
    const main = readFileSync(new URL('../server/main.ts', import.meta.url), 'utf8');
    const hooks = [...main.matchAll(/addHook\(\s*'(\w+)'/g)].map(([, name]) => name);
    expect(hooks).toEqual(['onRoute', 'preHandler']);
    expect(main.indexOf('installGuard(web')).toBeLessThan(main.indexOf("addHook('preHandler'"));
    expect(main.indexOf('installGuard(web')).toBeLessThan(main.indexOf('addRoutes(web'));
  });
});

describe('a server that takes the connection and says nothing', () => {
  // Every second is a twentieth here: the patience with the servers and the limit of the running
  // server are both divided, so that the one is still compared with the other.
  const FASTER = 20;
  const { timeoutMs: patience } = new MediaClient(
    'http://127.0.0.1:1',
    'key',
    'emby',
  ) as unknown as {
    readonly timeoutMs: number;
  };
  const silent = (call?: 'set_policy') =>
    t.world.inject({ service: 'emby', ...(call && { call }), times: 99, fault: { kind: 'hold' } });

  const startFaster = async (options: RoutesOptions = {}) => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => timeout(ms / FASTER));
    await start({ timeoutMs: patience / FASTER, ...options });
    (await webServer()).timeout /= FASTER;
    await t.signIn();
    await t.everybody();
  };
  afterEach(() => vi.restoreAllMocks());

  /** The answer, which must come after the whole wait and not before it. */
  async function waited<T>(asked: Promise<T>): Promise<T> {
    const from = performance.now();
    const answer = await asked;
    expect(performance.now() - from).toBeGreaterThan((patience / FASTER) * 0.9);
    return answer;
  }

  it('is told to the owner who saves its connection', async () => {
    await startFaster();
    const { emby } = (await t.ask('GET /api/settings')).body;
    const held = silent();
    const body = { seen: emby.seen, url: t.world.emby.url, key: t.world.emby.key };
    expect(await waited(t.refused('PUT /api/settings/emby', body))).toMatchObject({
      status: 502,
      code: 'media_offline',
    });
    held.remove();
  });

  it('is told to the owner who asks for a backup', async () => {
    // Only with a helper that could read it is Emby asked for anything.
    await startFaster({ helper: true });
    const status = async () => (await t.ask('GET /api/settings')).body.backups.status;
    await t.until(async () => {
      const { helper, jellyfin, emby_history } = await status();
      return helper && !jellyfin.running && !emby_history.running;
    }, 20_000);
    const held = silent();
    const run = t.refused('POST /api/backups/run', { file: 'emby_history' });
    expect(await waited(run)).toMatchObject({ status: 502, code: 'media_offline' });
    held.remove();
  }, 40_000);

  it('is told to the owner who checks a request without a result', async () => {
    await startFaster();
    const lost = silent('set_policy');
    const accounts = [t.account('emby', 'fenwick').id];
    const off = await t.tap('POST /api/people/:id/turn-off', 'fenwick', { accounts });
    await lost.met;
    const held = silent();
    const { id } = off.body;
    await t.until(() => t.work(id).state === 'checking');
    // The engine looks once by itself, and whoever asks meanwhile shares the end of that look. Only
    // after it does the answer take the whole wait.
    const looks = () => t.world.calls.filter(({ service, state }) => service === 'emby' && state);
    await t.until(() => held.hits > 0 && looks().every(({ state }) => state !== 'open'));
    t.later(31 * MINUTE);
    const body = { seen: t.seen('fenwick') };
    expect(await waited(t.ask('POST /api/work/:id/check', body, { id }))).toMatchObject({
      status: 202,
      body: {
        state: 'checking',
        steps: [{ state: 'unknown', refusal: { code: 'media_offline' } }],
      },
    });
    lost.remove();
    held.remove();
  });
});

describe('an old page', () => {
  beforeEach(async () => {
    await start();
    await t.signIn();
    await t.ask('POST /api/refresh');
  });

  /** A body that is right but for its `seen`, which is that of another page. */
  const bodies = (): Record<SeenRoute, [body: object, at?: { id: number }]> => {
    const { world } = t;
    const id = t.person('pepper_moth').id;
    const jellyfin = t.account('jellyfin', 'juniper').id;
    const emby = t.account('emby', 'juniper').id;
    const work = t.make({
      kind: 'make',
      asked: { accounts: [{ slot: 1, typed_name: null }] },
      person_id: id,
      by: 'owner',
      request_id: uuid(),
    } as unknown as Parameters<Routes['make']>[0]);
    const person = { id };
    const about = { id: work.id };
    const makes = { request_id: uuid() };
    const time = { hour: 3, minute: 0 };
    return {
      'POST /api/people/:id/make-accounts': [
        { ...makes, accounts: [{ slot: 1, typed_name: null }] },
        person,
      ],
      'POST /api/people/:id/move': [{ ...makes, pairs: [{ emby, jellyfin }] }, person],
      'POST /api/people/:id/end-emby': [{ ...makes, pairs: [{ emby, jellyfin }] }, person],
      'POST /api/people/:id/turn-off': [{ ...makes, accounts: [jellyfin] }, person],
      'POST /api/people/:id/turn-on': [{ ...makes, accounts: [jellyfin] }, person],
      'POST /api/people/:id/keep': [{ ...makes, keep: 'free' }, person],
      'POST /api/people/:id/leave': [{ question: 'accounts_owed' }, person],
      'POST /api/people/:id/not-theirs': [{ account: jellyfin }, person],
      'POST /api/people/:id/login/send': [{ ...makes, account: jellyfin }, person],
      'POST /api/people/:id/login/show': [{ account: jellyfin }, person],
      'POST /api/people/:id/login/received': [{ account: jellyfin }, person],
      'POST /api/work/:id/check': [{}, about],
      'POST /api/work/:id/again': [{ names: null }, about],
      'POST /api/work/:id/stop': [{}, about],
      'POST /api/group': [
        {
          ...makes,
          people: [{ person_id: id, seen: 'old' }],
          question: 'lost_plan',
          answer: 'leave',
        },
      ],
      'POST /api/matches/accept': [{ links: [{ account: emby, person_id: id, slot: 1 }] }],
      'POST /api/matches/no': [{ account: emby, person_id: id }],
      'POST /api/matches/not-in-discord': [{ accounts: [emby] }],
      'PUT /api/settings/jellyfin': [
        { url: world.jellyfin.url, key: null, public_url: null, template_id: null },
      ],
      'PUT /api/settings/emby': [{ url: world.emby.url, key: null }],
      'PUT /api/settings/discord': [{ on: false, token: null, server_id: null }],
      'PUT /api/settings/plans': [{ required_role_ids: [], plans: [] }],
      'PUT /api/settings/backups': [{ jellyfin: time, emby_history: time, keep: 3 }],
      'PUT /api/settings/switches': [{ switch: 'turn_off', on: true }],
      'POST /api/settings/emby/disconnect': [{}],
      'POST /api/settings/emby/forget': [{ server_id: world.emby.state.id }],
    };
  };

  it('is refused by every route that carries `seen`, and saves nothing', async () => {
    const all = bodies();
    expect(Object.keys(all).sort()).toEqual([...SEEN_ROUTES].sort());
    const saved = t.saved();
    for (const route of SEEN_ROUTES) {
      const [body, at] = all[route];
      if (route === 'POST /api/group') {
        const { results } = (await t.ask(route, body)).body;
        expect(results.map(({ refusal }) => refusal?.code)).toEqual(['changed']);
        continue;
      }
      const answer = await t.refused(route, { ...body, seen: 'old' }, at);
      expect([route, answer.status, answer.code]).toEqual([route, 409, 'changed']);
      // Without a `seen` at all it is not a request.
      expect([route, (await t.refused(route, body, at)).code]).toEqual([route, 'bad_request']);
    }
    expect(t.saved()).toEqual(saved);
    expect(t.writes()).toEqual([]);
  });
});

describe('an observe-only start', () => {
  beforeEach(async () => {
    await start({ app: { observeOnly: true } });
    await t.signIn();
    await t.ask('POST /api/refresh');
  });
  const REFUSED = [
    'POST /api/people/:id/make-accounts',
    'POST /api/people/:id/move',
    'POST /api/people/:id/end-emby',
    'POST /api/people/:id/turn-off',
    'POST /api/people/:id/turn-on',
    'POST /api/people/:id/keep',
    'POST /api/people/:id/login/send',
    'POST /api/people',
    'POST /api/group',
    'POST /api/work/:id/check',
    'POST /api/work/:id/again',
  ] as const satisfies Route[];

  it.each(REFUSED)('refuses %s and saves nothing', async (route) => {
    const id = t.person('pepper_moth').id;
    const seen = t.seen('pepper_moth');
    const jellyfin = t.account('jellyfin', 'juniper').id;
    const emby = t.account('emby', 'juniper').id;
    const makes = { seen, request_id: uuid() };
    const body: Record<(typeof REFUSED)[number], object> = {
      'POST /api/people/:id/make-accounts': { ...makes, accounts: [{ slot: 1, typed_name: null }] },
      'POST /api/people/:id/move': { ...makes, pairs: [{ emby, jellyfin }] },
      'POST /api/people/:id/end-emby': { ...makes, pairs: [{ emby, jellyfin }] },
      'POST /api/people/:id/turn-off': { ...makes, accounts: [jellyfin] },
      'POST /api/people/:id/turn-on': { ...makes, accounts: [jellyfin] },
      'POST /api/people/:id/keep': { ...makes, keep: 'free' },
      'POST /api/people/:id/login/send': { ...makes, account: jellyfin },
      'POST /api/people': { request_id: uuid(), name: 'grandpa_joe' },
      'POST /api/group': {
        request_id: uuid(),
        people: [{ person_id: id, seen }],
        question: 'lost_plan',
        answer: 'turn_off',
      },
      'POST /api/work/:id/check': { seen },
      'POST /api/work/:id/again': { seen, names: null },
    };
    const saved = t.saved();
    // Also a later answer than the refusal would show in the records.
    const answer = await t.refused(route, body[route], { id: route.includes('/work/') ? 1 : id });
    expect(answer).toMatchObject({ status: 403, code: 'observe_only' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(t.saved()).toEqual(saved);
    expect(t.writes()).toEqual([]);
  });

  it('still reads, and links accounts, which is saved with us alone', async () => {
    const { seen } = (await t.ask('GET /api/matches')).body;
    const links = [
      { account: t.account('emby', 'juniper').id, person_id: t.person('juniper').id, slot: 1 },
    ];
    expect((await t.ask('POST /api/matches/accept', { seen, links })).status).toBe(200);
    expect(t.account('emby', 'juniper').person_id).not.toBeNull();
    expect(t.writes()).toEqual([]);
  });
});
