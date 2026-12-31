/**
 * The two smoke scripts (3.3), each run as CI runs it, against the app in this process. The first
 * one also counts that a demo shows every question and every offer there is.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BY_HAND_CODES, NEXT_CODES, QUESTION_CODES } from '../server/http/codes.js';
import { OPEN_ROUTES } from '../server/http/guard.js';
import { createApp, type AppOptions } from '../server/main.js';

vi.setConfig({ testTimeout: 120_000 });

const SCRIPTS = join(import.meta.dirname, '../scripts');
/** The commit that a build says it was made from. */
const REVISION = 'a'.repeat(40);
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const undo of cleanups.splice(0).reverse()) await undo();
});

/** Runs a script and waits for its end. The app answers it from this process meanwhile. */
async function run(script: string, ...args: string[]) {
  const child = spawn(process.execPath, [join(SCRIPTS, script), ...args]);
  cleanups.push(() => child.kill('SIGKILL'));
  let output = '';
  for (const stream of [child.stdout, child.stderr])
    stream.setEncoding('utf8').on('data', (text: string) => (output += text));
  const status = await new Promise<number | null>((resolve) => child.on('close', resolve));
  return { status, output };
}
/** The app on a free port, with a page that stands for the built one. */
async function start(options: AppOptions) {
  const folder = mkdtempSync(join(tmpdir(), 'jellyport-smoke-'));
  cleanups.push(() => rmSync(folder, { recursive: true, force: true }));
  const staticDir = join(folder, 'client');
  mkdirSync(staticDir);
  writeFileSync(join(staticDir, 'index.html'), '<script type="module" src="/app.js"></script>');
  writeFileSync(join(staticDir, 'app.js'), 'export {};');
  const app = await createApp({
    dataDir: join(folder, 'data'),
    staticDir,
    secureCookie: false,
    allowedHosts: [],
    log: () => {},
    ...options,
  });
  cleanups.push(() => app.close());
  return { app, url: await app.listen({ host: '127.0.0.1', port: 0 }) };
}
/** A server on this machine that is asked for nothing if all goes well. */
async function listener(answer?: Parameters<typeof createServer>[1]) {
  let asked = 0;
  const server: Server = createServer((request, response) => {
    asked++;
    if (answer) return void answer(request, response);
    response.end('{}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise((resolve) => server.close(resolve)));
  return { port: (server.address() as AddressInfo).port, asked: () => asked };
}

interface Passed {
  status: number;
  headers: Record<string, string>;
  cookies: string[];
  body: string;
}
interface Asked {
  readonly method: string;
  /** As it was written, not decoded. */
  readonly path: string;
  readonly has_token: boolean;
}
interface Owner {
  readonly cookie: string;
  readonly token: string;
}
/**
 * A stand-in in front of the real app, which spoils one thing in one answer. `secrets` is every
 * cookie value, token and password that it gave. `before` may lead what follows to another app, with
 * the session of an owner who signed in there.
 */
async function between(
  url: string,
  spoil: (asked: Asked, answer: Passed) => void,
  before?: (asked: Asked) => Promise<{ url: string; owner: Owner } | undefined>,
) {
  const secrets = new Set<string>();
  let owner: Owner | null = null;
  const pass = async (request: IncomingMessage, response: ServerResponse) => {
    const sent: Buffer[] = [];
    for await (const chunk of request) sent.push(chunk as Buffer);
    const { cookie, 'x-csrf-token': token, 'content-type': type } = request.headers;
    const asked = { method: request.method!, path: request.url!, has_token: token !== undefined };
    const other = await before?.(asked);
    if (other) ({ url, owner } = other);
    const real = await fetch(url + asked.path, {
      method: asked.method,
      redirect: 'manual',
      headers: {
        ...(cookie && { cookie: owner?.cookie ?? cookie }),
        ...(token && { 'x-csrf-token': owner?.token ?? String(token) }),
        ...(type && { 'content-type': type }),
      },
      ...(sent.length && { body: Buffer.concat(sent) }),
    });
    const answer: Passed = {
      status: real.status,
      headers: Object.fromEntries(
        [...real.headers].filter(([name]) => /^content-(?:type|security-policy)$/.test(name)),
      ),
      cookies: real.headers.getSetCookie(),
      body: await real.text(),
    };
    // What the app gave, and what the script gets instead.
    const note = () => {
      for (const line of answer.cookies) secrets.add(line.split(';')[0]!.split('=')[1]!);
      for (const [, secret] of answer.body.matchAll(/"(?:token|password)":"([^"]+)"/g))
        secrets.add(secret!);
    };
    note();
    spoil(asked, answer);
    note();
    response.writeHead(answer.status, { ...answer.headers, 'set-cookie': answer.cookies });
    response.end(answer.body);
  };
  const { port } = await listener((request, response) => {
    pass(request, response).catch(() => response.destroy());
  });
  return { url: `http://127.0.0.1:${port}`, secrets };
}
/** No eight characters of a secret that follow each other, wherever they are. */
function holdsNothingOf(output: string, secrets: ReadonlySet<string>) {
  for (const secret of secrets)
    for (let at = 0; at + 8 <= secret.length; at++)
      expect(output.includes(secret.slice(at, at + 8))).toBe(false);
}
type Spoil = Parameters<typeof between>[1];
/** Changes the JSON of the answers to one route that have this status. */
const changed =
  (route: string, change: (body: Record<string, any>) => object, status = 200): Spoil =>
  ({ method, path }, answer) => {
    if (`${method} ${path}` === route && answer.status === status)
      answer.body = JSON.stringify(change(JSON.parse(answer.body)));
  };
const answered =
  (is: (asked: Asked, answer: Passed) => boolean, status: number): Spoil =>
  (asked, answer) => {
    if (!is(asked, answer)) return;
    answer.status = status;
    if (status === 200) answer.body = '{}';
  };
/** The last character is missing, as when a connection ends early. */
const cutShort =
  (end: string): Spoil =>
  ({ path }, answer) => {
    if (path.endsWith(end) && answer.status === 200) answer.body = answer.body.slice(0, -1);
  };
const cookies =
  (change: (line: string) => string): Spoil =>
  (_asked, answer) => {
    answer.cookies = answer.cookies.map(change);
  };
/** What both scripts have to notice. The sentence is what they say then. */
const SPOILED: readonly [what: string, spoil: Spoil, sentence: string][] = [
  ['a cookie without HttpOnly', cookies((c) => c.replace(/; HttpOnly/i, '')), 'be HttpOnly'],
  ['a cookie for other sites', cookies((c) => c.replace(/Strict/i, 'Lax')), 'be SameSite=Strict'],
  ['a cookie for another path', cookies((c) => c.replace(/Path=[^;]+/i, 'Path=/x')), 'the path /'],
  ['a cookie for a whole domain', cookies((c) => c + '; Domain=a.test'), 'for this host only'],
  [
    'a script that is not there',
    answered(({ path }) => path === '/app.js', 404),
    'The script of the page must be served.',
  ],
  [
    'a route that is open under another spelling',
    answered(({ path }) => path.startsWith('/%61pi/'), 200),
    'must need a session, asked for as /%61pi/',
  ],
  [
    'a route that tells a visitor more',
    changed('GET /api/people/1', (body) => ({ ...body, name: 'somebody' }), 401),
    'that he is signed out, and no more',
  ],
  [
    'a session that is cut short',
    cutShort('/api/session'),
    'GET /api/session: HTTP 200, and no whole JSON',
  ],
  [
    'a session with a token that no header can hold',
    changed('GET /api/session', (body) => ({ ...body, token: `${body.token}\0x` })),
    ': no answer (TypeError)',
  ],
];

describe('scripts/smoke.mjs', () => {
  it('passes on a new demo, which shows every question and every offer', async () => {
    const { url } = await start({ demo: true });
    const { status, output } = await run('smoke.mjs', url);
    expect(output).toContain('Smoke passed');
    expect(status).toBe(0);
    for (const [name, codes] of Object.entries({ QUESTION_CODES, NEXT_CODES, BY_HAND_CODES })) {
      const line = output.split('\n').find((each) => each.startsWith(`${name}: `));
      expect([name, line?.split(' ').slice(1)]).toEqual([name, [...codes].sort()]);
    }
  });

  it('passes when the app was built from the revision that is expected', async () => {
    const { url } = await start({ demo: true, buildRevision: REVISION });
    const { status, output } = await run('smoke.mjs', url, REVISION);
    expect(output).toContain('Smoke passed');
    expect(status).toBe(0);
  });

  it.each([
    ['another one', 'b'.repeat(40)],
    ['none', null],
  ])('fails when a revision is expected and the app says %s', async (_what, buildRevision) => {
    const { url } = await start({ demo: true, buildRevision });
    const { status, output } = await run('smoke.mjs', url, REVISION);
    expect(output).toContain('The revision of the running build');
    expect(status).not.toBe(0);
  });

  it.each(['latest', 'a'.repeat(39), 'A'.repeat(40), ''])(
    'refuses %j as a revision, before it asks anybody',
    async (revision) => {
      const { port, asked } = await listener();
      const { status, output } = await run('smoke.mjs', `http://127.0.0.1:${port}`, revision);
      expect(output).toContain('the full name of a commit');
      expect(status).not.toBe(0);
      expect(asked()).toBe(0);
    },
  );

  it.each([
    ...SPOILED,
    [
      'a visitor who is told the revision',
      changed('GET /api/session', (body) => ({ ...body, build_revision: REVISION })),
      'The revision is only for the owner.',
    ],
    [
      'a visitor whose session has the token in signed_in',
      changed('GET /api/session', (body) => ({ ...body, signed_in: body.token })),
      'signed_in must be false for a visitor.',
    ],
    [
      'an owner whose session has the token in signed_in',
      changed('GET /api/session', (body) => ({
        ...body,
        signed_in: body.signed_in && body.token,
      })),
      'signed_in must be true after the sign-in.',
    ],
    [
      'a login that is cut short',
      cutShort('/login/show'),
      '/login/show: HTTP 200, and no whole JSON',
    ],
    [
      'a login that has the password for its name',
      (({ path }, answer) => {
        if (path.endsWith('/login/show') && answer.status === 200)
          answer.body = answer.body.replace(/("name":)"[^"]*"(.*"password":("[^"]*"))/, '$1$3$2');
      }) as Spoil,
      'The name of the login must be that of the account.',
    ],
    [
      'a refusal that has the password for its code',
      (({ path }, answer) => {
        if (!path.endsWith('/login/show') || answer.status !== 200) return;
        answer.status = 500;
        answer.body = JSON.stringify({ code: JSON.parse(answer.body).password });
      }) as Spoil,
      '/login/show: HTTP 500 with no code',
    ],
    [
      'a sign-in with a wrong password',
      answered(({ path }, { status }) => path === '/api/login' && status === 401, 200),
      'A wrong password must be refused.',
    ],
    [
      'settings that say no key is saved',
      changed('GET /api/settings', (body) => ({
        ...body,
        jellyfin: { ...body.jellyfin, key_is_set: false },
      })),
      'that both keys and the token are saved',
    ],
    [
      'settings that say the token of Discord is not saved',
      changed('GET /api/settings', (body) => ({
        ...body,
        discord: { ...body.discord, token_is_set: false },
      })),
      'that both keys and the token are saved',
    ],
    [
      'settings that tell a key',
      changed('GET /api/settings', (body) => ({ ...body, more: 'demo-jellyfin-key' })),
      'must hold no key and no token',
    ],
    [
      'a first switch that is on already',
      changed('GET /api/settings', (body) => ({
        ...body,
        switches: { ...body.switches, make: { on_since: '2026-01-01T00:00:00.000Z' } },
      })),
      'Both switches must be off in a new demo.',
    ],
    [
      'a first switch that does not wait for the accounts',
      answered(({ path }, { status }) => path.endsWith('/switches') && status !== 401, 200),
      'The first switch must wait for the accounts.',
    ],
    [
      'a sign-out without the token',
      answered(({ path, has_token }) => path === '/api/logout' && !has_token, 200),
      'A change needs the token.',
    ],
  ] as const)('fails on %s, and prints no secret', async (what, spoil, sentence) => {
    const { url } = await start({ demo: true });
    const spoiled = await between(url, spoil);
    const { status, output } = await run('smoke.mjs', spoiled.url);
    expect(output).toContain(sentence);
    expect(status).not.toBe(0);
    if (/cookie|session/.test(what)) expect(spoiled.secrets.size).toBeGreaterThan(0);
    holdsNothingOf(output, spoiled.secrets);
  });

  it('prints no token that is told as the revision', async () => {
    const { url } = await start({ demo: true, buildRevision: REVISION });
    const spoiled = await between(
      url,
      changed('GET /api/session', (body) => ({
        ...body,
        build_revision: body.signed_in ? body.token : null,
      })),
    );
    const { status, output } = await run('smoke.mjs', spoiled.url, REVISION);
    expect(output).toContain('The revision of the running build');
    expect(status).not.toBe(0);
    expect(spoiled.secrets.size).toBeGreaterThan(0);
    holdsNothingOf(output, spoiled.secrets);
  });

  it('passes while the demo is started again at three points of it', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'jellyport-smoke-'));
    cleanups.push(() => rmSync(folder, { recursive: true, force: true }));
    const demo = () => start({ demo: true, dataDir: join(folder, 'data') });
    let now = await demo();
    const signIn = async (url: string): Promise<Owner> => {
      const visitor = await fetch(url + '/api/session');
      const { token } = (await visitor.json()) as { token: string };
      const login = await fetch(url + '/api/login', {
        method: 'POST',
        headers: {
          cookie: visitor.headers.getSetCookie()[0]!.split(';')[0]!,
          'x-csrf-token': token,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ name: 'admin', password: 'demo-jellyport' }),
      });
      const cookie = login.headers
        .getSetCookie()
        .map((line) => line.split(';')[0]!)
        .find((pair) => !pair.endsWith('='))!;
      return { cookie, token: ((await login.json()) as { token: string }).token };
    };
    // The first switch is on and nobody has joined; making is held; a last copy waits.
    const points = ['POST /api/refresh', 'POST /api/group', 'POST /api/refresh'];
    const { url } = await between(
      now.url,
      () => {},
      async ({ method, path, has_token }) => {
        // A visitor asks for every route first.
        if (!has_token || `${method} ${path}` !== points[0]) return;
        points.shift();
        await now.app.close();
        now = await demo();
        return { url: now.url, owner: await signIn(now.url) };
      },
    );
    const { status, output } = await run('smoke.mjs', url);
    expect(output).toContain('Smoke passed');
    expect(status).toBe(0);
    expect(points).toEqual([]);
  });

  it('fails on a start that is no demo', async () => {
    const { url } = await start({ demo: false });
    const { status, output } = await run('smoke.mjs', url);
    expect(output).toContain('JELLYPORT_DEMO');
    expect(status).not.toBe(0);
  });

  it('asks every route of the app that needs a session for its 401', async () => {
    const { app } = await start({ demo: true });
    const { guardedRoutes } = await import('../scripts/smoke.mjs' as string);
    const guarded = app.routes.filter((route) => !OPEN_ROUTES.includes(route));
    const heads = guarded.filter((route) => !route.startsWith('HEAD '));
    expect(heads.length).toBeGreaterThan(30);
    expect([...guardedRoutes()].sort()).toEqual([...new Set(heads)].sort());
  });
});

describe('scripts/smoke-setup.mjs', () => {
  /** How often the session was asked for in the one case that counts it. */
  let sessions = 0;

  it.each([false, true])('passes on a fresh start, secure cookies %s', async (secureCookie) => {
    const { url } = await start({ demo: false, secureCookie, buildRevision: REVISION });
    const flags = secureCookie ? ['--secure-cookie'] : [];
    const { status, output } = await run('smoke-setup.mjs', url, ...flags);
    expect(output).toContain('Setup smoke passed');
    expect(status).toBe(0);
    // The other way round it notices.
    const other = await run('smoke-setup.mjs', url, ...(secureCookie ? [] : ['--secure-cookie']));
    expect(other.output).toContain('must be set');
    expect(other.status).not.toBe(0);
  });

  it.each([
    ...SPOILED,
    [
      'a visitor who is told the revision',
      changed('GET /api/session', (body) => ({ ...body, build_revision: REVISION })),
      'What a visitor is told',
    ],
    [
      'a visitor whose session has the token in another field',
      changed('GET /api/session', (body) => ({ ...body, carried: body.token })),
      'What a visitor is told',
    ],
    [
      'a session that has the token in signed_in after the demo sign-in',
      changed('GET /api/session', (body) => ({
        ...body,
        signed_in: ++sessions > 2 && body.token,
      })),
      'signed_in must still be false',
    ],
    [
      'a session that is not kept',
      changed('GET /api/session', (body) => ({ ...body, token: randomUUID() })),
      'must keep its session through the setup',
    ],
    [
      'the sign-in of a demo',
      answered(({ path }) => path === '/api/login', 200),
      'The demo sign-in must not work here.',
    ],
    [
      'pairing without the token',
      answered(({ path, has_token }) => path === '/api/setup/connect' && !has_token, 200),
      'Pairing needs the token of the session.',
    ],
  ] as const)('fails on %s, and prints no secret', async (what, spoil, sentence) => {
    const { url } = await start({ demo: false });
    const spoiled = await between(url, spoil);
    const { status, output } = await run('smoke-setup.mjs', spoiled.url);
    expect(output).toContain(sentence);
    expect(status).not.toBe(0);
    if (/cookie|session/.test(what)) expect(spoiled.secrets.size).toBeGreaterThan(0);
    holdsNothingOf(output, spoiled.secrets);
  });

  it('fails on a demo', async () => {
    const { url } = await start({ demo: true });
    expect((await run('smoke-setup.mjs', url)).status).not.toBe(0);
  });
});

describe.each(['smoke.mjs', 'smoke-setup.mjs'])('scripts/%s', (script) => {
  it('refuses an address that is not this machine, before it asks anybody', async () => {
    // `0.0.0.0` leads here too, so a script that asked would be heard.
    const { port, asked } = await listener();
    for (const address of [
      `http://0.0.0.0:${port}`,
      `http://127.0.0.1@0.0.0.0:${port}`,
      `http://0.0.0.0:${port}/127.0.0.1`,
      `ftp://127.0.0.1:${port}`,
      // This machine, but the password would be printed with the address.
      `http://admin:invented-password@127.0.0.1:${port}`,
      `http://admin@127.0.0.1:${port}`,
    ]) {
      const { status, output } = await run(script, address);
      expect([address, output]).toEqual([address, expect.stringContaining('target this machine')]);
      expect(output).not.toContain('invented-password');
      expect(status).not.toBe(0);
    }
    expect(asked()).toBe(0);
  });

  describe('asks nothing of another address', () => {
    const POLICY = { 'content-security-policy': "script-src 'self'" };
    // The health check is tried again and again, and must follow none of its tries.
    it.each([
      ['the health check', '/health', 8, '<script src="/app.js"></script>', 'must need a session'],
      ['the page', '/', 1, '', 'The page must be served.'],
      ['the script of the page', '/app.js', 1, '<script src="/app.js"></script>', 'must be served'],
    ])('that %s leads to', async (_what, from, times, page, sentence) => {
      const other = await listener();
      const elsewhere = `http://127.0.0.1:${other.port}/app.js`;
      let led = 0;
      const { port } = await listener(({ url }, response) => {
        if (url === from && led < times) {
          led++;
          return void response.writeHead(302, { ...POLICY, location: elsewhere }).end();
        }
        response.writeHead(200, POLICY).end(url === '/' ? page : '{}');
      });
      const { status, output } = await run(script, `http://127.0.0.1:${port}`);
      expect([led, other.asked()]).toEqual([times, 0]);
      expect(output).toContain(sentence);
      expect(status).not.toBe(0);
    });

    it.each(['http://', '//'])('that the page names for its script with %s', async (written) => {
      const other = await listener();
      const { port } = await listener((_request, response) => {
        const page = `<script src="${written}127.0.0.1:${other.port}/app.js"></script>`;
        response.writeHead(200, POLICY).end(page);
      });
      const { status, output } = await run(script, `http://127.0.0.1:${port}`);
      expect(other.asked()).toBe(0);
      expect(output).toContain('from its own address');
      expect(status).not.toBe(0);
    });
  });

  it('fails when a route answers without a session, or the page has no policy', async () => {
    const page = (policy: string) =>
      listener((request, response) => {
        const { url } = request;
        const type = url === '/' ? 'text/html' : url === '/app.js' ? 'text/javascript' : null;
        response.setHeader('content-type', type ?? 'application/json');
        response.setHeader('content-security-policy', policy);
        response.end(url === '/' ? '<script src="/app.js"></script>' : '{}');
      });
    const open = await page("script-src 'self'");
    expect((await run(script, `http://127.0.0.1:${open.port}`)).output).toContain(
      'must need a session',
    );
    const loose = await page('');
    expect((await run(script, `http://127.0.0.1:${loose.port}`)).output).toContain(
      "script-src 'self'",
    );
  });
});
