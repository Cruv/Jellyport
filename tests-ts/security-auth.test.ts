import { connect as openSocket, type AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ROUTES } from '../server/http/answers.js';
import { Refused } from '../server/http/errors.js';
import { allowedHostNames, hostCheck, OPEN_ROUTES } from '../server/http/guard.js';
import * as input from '../server/http/input.js';
import { JellyfinAuthError } from '../server/jellyfin-auth.js';
import { refuse } from '../server/refuse.js';
import { hostPolicy, localSetupHost, privateAddress, sameOrigin } from '../server/security.js';
import {
  API_KEY,
  barrier,
  DEMO_PASSWORD,
  PASSWORD,
  PRIVATE,
  SERVER_URL,
  closeAll,
  expectRefusal,
  fixture,
  headers,
  post,
  settings,
  signedIn,
  visit,
  type Browser,
  type Fixture,
} from './fixtures/web-guard.js';

afterEach(closeAll);

/** Written out here on purpose: a route that is opened has to be opened in this test too. */
const OPEN = [
  'GET /',
  'GET /*',
  'GET /health',
  'GET /api/session',
  'POST /api/login',
  'POST /api/logout',
  'GET /api/setup',
  'POST /api/setup/connect',
  'POST /api/setup/complete',
];

const HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'content-security-policy': expect.stringMatching(
    /^default-src 'self'; script-src 'self'; .*frame-ancestors 'none'$/,
  ),
};

const split = (route: string) => {
  const [method, url] = route.split(' ') as ['GET' | 'POST' | 'PUT', string];
  return { method, url: url.replace(':id', '1') };
};

describe('the route list', () => {
  /** Every registered route that answers something else than `signed_out` to a visitor. */
  async function open(value: Fixture): Promise<string[]> {
    const visitor = await visit(value.app);
    const found: string[] = [];
    for (const route of value.routes)
      for (const browser of [{}, visitor]) {
        const response = await value.app.inject({ ...split(route), headers: { ...browser } });
        if (response.statusCode === 401 && response.json().code === 'signed_out') continue;
        if (!found.includes(route)) found.push(route);
      }
    return found;
  }

  it('is open exactly where it must be, and closed everywhere else', async () => {
    const value = await fixture({ configured: true });
    expect([...OPEN_ROUTES].sort()).toEqual([...OPEN].sort());
    for (const route of ROUTES) expect(value.routes).toContain(route);
    expect((await open(value)).sort()).toEqual([...OPEN].sort());
    expect(value.reached).toEqual([]);
    expect(value.auth.validateSession).not.toHaveBeenCalled();
  });

  it('closes a route that nobody put on a list, wherever its path is', async () => {
    const value = await fixture({
      configured: true,
      routes: (app) => {
        app.get('/export', async () => ({ fact: PRIVATE }));
        app.get('/api/session/all', async () => ({ fact: PRIVATE }));
        app.post('/health', async () => ({ fact: PRIVATE }));
        void app.register(async (inner) => {
          inner.get('/inner', async () => ({ fact: PRIVATE }));
        });
      },
    });
    for (const route of ['GET /export', 'GET /api/session/all', 'POST /health', 'GET /inner'])
      expect(value.routes).toContain(route);
    expect((await open(value)).sort()).toEqual([...OPEN].sort());
  });

  it('refuses each change without the right token, before it asks Jellyfin anything', async () => {
    const value = await signedIn();
    value.auth.validateSession.mockClear();
    const other = await visit(value.app);
    const changes = value.routes.filter((route) => !route.startsWith('GET '));
    expect(changes).toHaveLength(ROUTES.filter((route) => !route.startsWith('GET ')).length);
    for (const route of changes)
      for (const token of [undefined, '', 'wrong', other['x-csrf-token']]) {
        const response = await value.app.inject({
          ...split(route),
          headers: {
            cookie: value.current.cookie,
            ...(token === undefined ? {} : { 'x-csrf-token': token }),
          },
        });
        expectRefusal(response, 403, 'cross_site');
      }
    expect(value.reached).toEqual([]);
    expect(value.auth.validateSession).not.toHaveBeenCalled();
    expect(value.auth.signOut).not.toHaveBeenCalled();
  });

  it('answers HEAD to a closed route like GET', async () => {
    const value = await signedIn();
    const head = (url: string, browser = {}) =>
      value.app.inject({ method: 'HEAD', url, headers: browser });
    for (const url of ['/api/settings', '/%61pi/state', '/api/people/1'])
      expect((await head(url)).statusCode).toBe(401);
    expect(value.reached).toEqual([]);
    expect((await head('/api/settings', value.current)).statusCode).toBe(200);
  });

  it('gives an encoded spelling of a path the same checks', async () => {
    const value = await signedIn();
    for (const url of ['/%61pi/settings', '/a%70i/state', '/%61%70%69/people/1'])
      expectRefusal(await value.app.inject(url), 401, 'signed_out');
    expectRefusal(await post(value.app, '/%61pi/people', {}), 401, 'signed_out');
    const { cookie } = value.current;
    expectRefusal(await post(value.app, '/%61pi/people', { cookie }), 403, 'cross_site');
    const allowed = await value.app.inject({ url: '/%61pi/settings', headers: value.current });
    expect(allowed.json()).toEqual({ fact: PRIVATE });
  });

  it('shows nothing to a visitor, a stranger or somebody who signed out', async () => {
    const value = await signedIn();
    await post(value.app, '/api/logout', value.current);
    const visitor = await visit(value.app);
    for (const browser of [
      {},
      visitor,
      value.current,
      { cookie: 'jellyport_session=unknown' },
      { cookie: 'jellyport_session=__proto__' },
    ]) {
      for (const url of ['/api/settings', '/api/people/1', '/api/history?find=somebody'])
        expectRefusal(await value.app.inject({ url, headers: browser }), 401, 'signed_out');
      expectRefusal(await post(value.app, '/api/people/1/login/show', browser), 401, 'signed_out');
      // A path without a route tells a stranger no more than one with a route.
      expectRefusal(await post(value.app, '/api/nothing', browser), 401, 'signed_out');
    }
    expect(value.reached).toEqual([]);
  });

  it('answers not_found for a path without a route', async () => {
    const value = await signedIn();
    expectRefusal(await post(value.app, '/api/nothing', value.current), 404, 'not_found');
    for (const url of ['/jellyport-1.db', '/jellyport-1.key', '/server/main.js', '/api/nothing'])
      expectRefusal(await value.app.inject(url), 404, 'not_found');
  });
});

describe('request boundaries', () => {
  it('accepts local hosts and explicit proxy hostnames only', () => {
    const allowed = hostPolicy(['portal.example.com']);
    for (const host of [
      'localhost:8000',
      'nas',
      'nas.local:8057',
      'nas.home.arpa',
      '192.168.1.2:8057',
      '[::1]:8000',
      'portal.example.com:443',
    ])
      expect(allowed(host), host).toBe(true);
    for (const host of [
      'unconfigured.example.com',
      'localhost.example.com',
      'portal.example.com.other.example',
      'localhost@other.example',
      'localhost/path',
      'localhost,other.example',
      '',
    ])
      expect(allowed(host), host).toBe(false);
  });

  it('stops the start with a code when the allowed hosts are no host names', () => {
    expect(allowedHostNames(' portal.example.com, ,nas.example.com ')).toEqual([
      'portal.example.com',
      'nas.example.com',
    ]);
    expect(allowedHostNames(undefined)).toEqual([]);
    for (const name of ['*.example.com', 'https://portal.example.com'])
      expect(() => hostCheck([name])).toThrow(
        expect.objectContaining({ code: 'allowed_hosts_invalid' }),
      );
  });

  it('classifies private sources and local setup hostnames', () => {
    for (const address of [
      '127.0.0.1',
      '10.1.2.3',
      '172.16.2.3',
      '192.168.1.2',
      '::1',
      'fd01::2',
      '::ffff:192.168.1.2',
    ])
      expect(privateAddress(address), address).toBe(true);
    for (const address of [
      '203.0.113.7',
      '172.32.1.1',
      '169.254.169.254',
      '2001:db8::1',
      'not-an-address',
    ])
      expect(privateAddress(address), address).toBe(false);
    expect(localSetupHost('portal.example.com')).toBe(false);
    expect(localSetupHost('203.0.113.7')).toBe(false);
    expect(localSetupHost('[::1]:8000')).toBe(true);
  });

  it('compares origins including their port', () => {
    expect(sameOrigin('localhost:8000', 'http://localhost:8000')).toBe(true);
    expect(sameOrigin('portal.example.com', 'https://portal.example.com')).toBe(true);
    for (const origin of [
      'null',
      'http://localhost:8001',
      'https://other.example',
      'http://localhost:8000/path',
      'http://localhost:8000@other.example',
    ])
      expect(sameOrigin('localhost:8000', origin), origin).toBe(false);
  });

  it('refuses a host that is not on the list everywhere, before it gives out a cookie', async () => {
    const value = await signedIn();
    for (const url of [
      '/',
      '/assets/page.js',
      '/health',
      '/api/session',
      '/api/setup',
      '/api/settings',
    ]) {
      const response = await value.app.inject({
        url,
        headers: { ...value.current, host: 'unconfigured.example.com' },
      });
      expectRefusal(response, 403, 'host_not_allowed');
      expect(response.cookies).toEqual([]);
    }
    expect(value.reached).toEqual([]);
  });

  it('refuses another site and another origin, also with a good cookie and token', async () => {
    const value = await signedIn();
    const visitor = await visit(value.app);
    for (const extra of [
      { origin: 'https://other.example' },
      { origin: 'null' },
      { origin: 'http://localhost:80' },
      { 'sec-fetch-site': 'cross-site' },
    ]) {
      const signedInElsewhere = { ...value.current, ...extra };
      expectRefusal(await settings(value.app, signedInElsewhere), 403, 'cross_site');
      expectRefusal(await post(value.app, '/api/people', signedInElsewhere), 403, 'cross_site');
      for (const url of ['/api/login', '/api/setup/connect']) {
        const response = await post(
          value.app,
          url,
          { ...visitor, ...extra },
          {
            name: 'administrator',
            password: PASSWORD,
          },
        );
        expectRefusal(response, 403, 'cross_site');
        expect(response.cookies).toEqual([]);
      }
      const session = await value.app.inject({ url: '/api/session', headers: { ...extra } });
      expectRefusal(session, 403, 'cross_site');
      // A link from another site may still open the page.
      expect((await value.app.inject({ url: '/', headers: { ...extra } })).statusCode).toBe(200);
    }
    expect(value.reached).toEqual([]);
    const own = { ...value.current, origin: 'http://localhost', host: 'localhost' };
    expect((await post(value.app, '/api/people', own)).statusCode).toBe(200);
  });

  it.each([false, true])(
    'allows first setup only from a local address and a local host (secure cookies: %s)',
    async (secureCookie) => {
      const value = await fixture({ allowedHosts: ['portal.example.com'], secureCookie });
      const browser = await visit(value.app);
      const forwarded = {
        'x-forwarded-for': '127.0.0.1',
        'x-forwarded-host': 'localhost',
        'x-forwarded-proto': 'http',
      };
      for (const from of [
        { remoteAddress: '203.0.113.7', headers: browser },
        { remoteAddress: '203.0.113.7', headers: { ...browser, ...forwarded } },
        { remoteAddress: '192.168.1.2', headers: { ...browser, host: 'portal.example.com' } },
        {
          remoteAddress: '192.168.1.2',
          headers: { ...browser, host: 'portal.example.com', ...forwarded },
        },
      ]) {
        for (const route of OPEN.filter((route) => route.includes('/api/'))) {
          const { method, url } = split(route);
          const payload = method === 'POST' ? { url: SERVER_URL, key: API_KEY } : undefined;
          const response = await value.app.inject({ method, url, ...from, payload });
          expectRefusal(response, 403, 'setup_local_only');
          expect(response.cookies).toEqual([]);
        }
      }
      expect(value.auth.validateApiKey).not.toHaveBeenCalled();
      expect(value.auth.authenticate).not.toHaveBeenCalled();
      expect(value.store.setting('signin').state).toBe('pending');
      const local = { remoteAddress: '192.168.1.2', headers: { host: '192.168.1.3:8057' } };
      expect((await value.app.inject({ url: '/api/session', ...local })).statusCode).toBe(200);
    },
  );

  it.each([false, true])(
    'lets the owner sign in from outside once it is paired (secure cookies: %s)',
    async (secureCookie) => {
      const value = await fixture({
        configured: true,
        allowedHosts: ['portal.example.com'],
        secureCookie,
      });
      const proxy = { host: 'portal.example.com', origin: 'https://portal.example.com' };
      const remoteAddress = '203.0.113.7';
      const initial = await value.app.inject({
        url: '/api/session',
        headers: proxy,
        remoteAddress,
      });
      const response = await value.app.inject({
        method: 'POST',
        url: '/api/login',
        remoteAddress,
        headers: { ...proxy, ...headers(initial) },
        payload: { name: 'administrator', password: PASSWORD },
      });
      expect(response.json()).toEqual({
        signed_in: true,
        token: expect.any(String),
        demo: false,
        setup: 'done',
        carried: null,
        build_revision: null,
      });
      expect(response.cookies.map(({ name }) => name)).toEqual(['jellyport_session']);
      expect(response.cookies[0]).toMatchObject({ httpOnly: true, sameSite: 'Strict', path: '/' });
      expect(response.cookies[0]!.secure).toBe(secureCookie || undefined);
    },
  );
});

describe('every answer', () => {
  it('has the five headers, whatever it is', async () => {
    const value = await signedIn({
      routes: (app) => {
        app.get('/api/broken', async () => {
          throw new Error('invented');
        });
        app.get('/api/loose', (_request, reply) =>
          reply.headers({ 'Cache-Control': 'public', 'X-Frame-Options': 'SAMEORIGIN' }).send({}),
        );
      },
    });
    const statuses: number[] = [];
    for (const request of [
      { url: '/' },
      { url: '/assets/page.js' },
      { url: '/assets/' },
      { url: '/health' },
      { url: '/nothing.js' },
      { url: '/api/session' },
      { url: '/api/settings' },
      { url: '/api/settings', headers: value.current },
      { url: '/api/broken', headers: value.current },
      { url: '/api/loose', headers: value.current },
      { url: '/health', headers: { host: 'unconfigured.example.com' } },
      { url: '/api/%zz' },
      { method: 'POST' as const, url: '/api/login', headers: value.current, payload: {} },
      { method: 'POST' as const, url: '/api/nothing', headers: value.current },
    ]) {
      const response = await value.app.inject(request);
      expect(response.headers, request.url).toMatchObject(HEADERS);
      statuses.push(response.statusCode);
    }
    expect(statuses).toEqual([
      200, 200, 403, 200, 404, 200, 401, 200, 500, 200, 403, 400, 400, 404,
    ]);
  });

  it('is a code and nothing of the error when something breaks', async () => {
    const value = await signedIn({
      routes: (app) => {
        app.get('/api/broken', async () => {
          throw Object.assign(new Error(`${PRIVATE} at http://emby.example.test`), {
            statusCode: 403,
          });
        });
        app.get('/api/odd', () => Promise.reject(PRIVATE));
      },
    });
    for (const url of ['/api/broken', '/api/odd'])
      expectRefusal(await value.app.inject({ url, headers: value.current }), 500, 'unexpected');
    expect(value.logged).toHaveLength(2);
    for (const line of value.logged) expect(line).toMatch(/^unexpected [\w/-]+$/);
  });

  it('logs the module that failed and not the text', async () => {
    const value = await signedIn();
    value.auth.validateSession.mockImplementationOnce(() => {
      throw new Error(`${PRIVATE}\n    at x (/server/private-name.ts:1:1)`);
    });
    expectRefusal(await settings(value.app, value.current), 500, 'unexpected');
    expect(value.logged).toEqual(['unexpected http/session']);
    expect(value.reached).toEqual([]);
  });

  it('says 503 while a media server is busy', async () => {
    const value = await signedIn({
      routes: (app) => {
        app.get('/api/busy', async () => {
          throw new Refused(refuse('media_busy', { server: 'emby' }));
        });
      },
    });
    const response = await value.app.inject({ url: '/api/busy', headers: value.current });
    expectRefusal(response, 503, 'media_busy', { server: 'emby' });
  });

  it('writes no line when the visitor breaks off, and still one for each real failure', async () => {
    const failed: string[] = [];
    const pending = barrier();
    const value = await signedIn({
      routes: (app) => {
        app.addHook('onError', async (request) => void failed.push(request.url));
        // As a connection to an outside server ends.
        const reset = () => Object.assign(new Error(PRIVATE), { code: 'ECONNRESET' });
        app.post('/api/reset', async () => {
          throw reset();
        });
        app.post('/api/left', async ({ raw }) => {
          const gone = new Promise((resolve) => raw.socket.once('close', resolve));
          await pending.wait();
          await gone;
          throw reset();
        });
      },
    });
    await value.app.listen({ host: '127.0.0.1', port: 0 });
    const { port } = value.app.server.address() as AddressInfo;
    /** Sends this much of a body of two bytes and leaves. */
    const leave = async (url: string, browser: Browser, body: string, reached?: Promise<void>) => {
      const arrived = new Promise<void>((resolve) =>
        value.app.server.once('request', () => setImmediate(resolve)),
      );
      const socket = openSocket(port, '127.0.0.1');
      socket.write(
        `POST ${url} HTTP/1.1\r\nHost: localhost\r\nCookie: ${browser.cookie}\r\n` +
          `X-CSRF-Token: ${browser['x-csrf-token']}\r\nContent-Type: application/json\r\n` +
          `Content-Length: 2\r\n\r\n${body}`,
      );
      await (reached ?? arrived);
      socket.destroy();
    };
    const visitor = await visit(value.app);
    for (let index = 0; index < 20; index++) await leave('/api/login', visitor, '{');
    await vi.waitFor(() => expect(failed).toEqual(Array(20).fill('/api/login')));
    expect(value.logged).toEqual([]);

    expectRefusal(await post(value.app, '/api/reset', value.current, {}), 500, 'unexpected');
    expect(value.logged).toHaveLength(1);
    // The whole request was here, so what fails afterwards is ours, also when nobody waits for it.
    await leave('/api/left', value.current, '{}', pending.started);
    pending.release();
    await vi.waitFor(() => expect(value.logged).toHaveLength(2));
    for (const line of value.logged) expect(line).toMatch(/^unexpected [\w/-]+$/);
  });

  it('never repeats what was sent', async () => {
    const value = await fixture({ configured: true });
    const browser = { ...(await visit(value.app)), 'content-type': 'application/json' };
    const send = (payload: string | object) =>
      post(value.app, '/api/login', browser, payload as object);
    expectRefusal(
      await send({ name: 'administrator', password: 's'.repeat(600) }),
      400,
      'bad_request',
    );
    expectRefusal(await send('{"password":"secret-value" broken'), 400, 'bad_request');
    expectRefusal(await send({ name: 'administrator', 'secret-value': 1 }), 400, 'bad_request');
    expectRefusal(await send('{"__proto__":{"name":"secret-value"}}'), 400, 'bad_request');
    expectRefusal(await send({ name: 's'.repeat(70_000) }), 413, 'bad_request');
    expectRefusal(await value.app.inject('/api/secret-value%zz'), 400, 'bad_request');
    expect(value.auth.authenticate).not.toHaveBeenCalled();
    expect(value.logged).toEqual([]);
  });

  it('is ours also for bytes that are not HTTP', async () => {
    const value = await fixture();
    await value.app.listen({ host: '127.0.0.1', port: 0 });
    const { port } = value.app.server.address() as AddressInfo;
    const answer = await new Promise<string>((resolve, reject) => {
      let text = '';
      const socket = openSocket(port, '127.0.0.1', () => socket.write('secret-value\r\n\r\n'));
      socket.setEncoding('utf8');
      socket.on('data', (data) => (text += data));
      socket.on('error', reject);
      socket.on('close', () => resolve(text));
    });
    expect(answer).toMatch(/^HTTP\/1\.1 400 Bad Request\r\n/);
    expect(answer).toContain('Cache-Control: no-store\r\n');
    expect(answer.endsWith('\r\n\r\n{"code":"bad_request","facts":{}}')).toBe(true);
  });

  it('names nobody and holds no secret before the sign-in', async () => {
    const value = await fixture({ configured: true, carried: true });
    const session = await value.app.inject('/api/session');
    expect(session.json()).toMatchObject({ signed_in: false, carried: null });
    for (const url of [
      '/api/session',
      '/api/setup',
      '/api/settings',
      '/api/state',
      '/api/people/1',
    ]) {
      const { body } = await value.app.inject({ url, headers: headers(session) });
      for (const secret of [API_KEY, SERVER_URL, PRIVATE, session.cookies[0]!.value])
        expect(body).not.toContain(secret);
    }
  });
});

describe('limits', () => {
  it('stops the eleventh try to sign in from one address, also with the right password', async () => {
    const value = await fixture({ configured: true });
    const browser = await visit(value.app);
    const login = (password: string, remoteAddress: string) =>
      value.app.inject({
        method: 'POST',
        url: '/api/login',
        remoteAddress,
        headers: { ...browser },
        payload: { name: 'administrator', password },
      });
    for (let index = 0; index < 10; index++)
      expectRefusal(await login('wrong', '192.168.1.20'), 401, 'wrong_login');
    const limited = await login(PASSWORD, '192.168.1.20');
    expectRefusal(limited, 429, 'too_many_tries', { retry_after_seconds: 600 });
    expect(limited.headers['retry-after']).toBe('600');
    expect(value.auth.authenticate).toHaveBeenCalledTimes(10);
    expect((await login(PASSWORD, '192.168.1.21')).statusCode).toBe(200);
  });

  it('counts tries to connect in first setup too', async () => {
    const value = await fixture();
    const browser = await visit(value.app);
    value.behavior.keyValidationError = new JellyfinAuthError('Refused key.', 400);
    const statuses: number[] = [];
    for (let index = 0; index < 11; index++) {
      const response = await post(value.app, '/api/setup/connect', browser, {
        url: SERVER_URL,
        key: API_KEY,
      });
      statuses.push(response.statusCode);
    }
    expect(statuses).toEqual([...Array(10).fill(502), 429]);
  });

  it('limits new sessions of one address and leaves the others and the old ones alone', async () => {
    const value = await fixture({ configured: true });
    const session = (remoteAddress: string, browser = {}) =>
      value.app.inject({ url: '/api/session', remoteAddress, headers: browser });
    const first = headers(await session('192.168.1.20'));
    for (let index = 1; index < 30; index++)
      expect((await session('192.168.1.20')).statusCode).toBe(200);
    const limited = await session('192.168.1.20');
    expectRefusal(limited, 429, 'too_many_tries', { retry_after_seconds: 1800 });
    expect(limited.headers['retry-after']).toBe('1800');
    expect((await session('192.168.1.21')).statusCode).toBe(200);
    expect((await session('192.168.1.20', first)).statusCode).toBe(200);
  });
});

it('limits how fast one address can ask for new sessions, also when it ends each of them', async () => {
  const value = await fixture({ configured: true });
  let browser = await visit(value.app);
  for (let index = 1; index < 60; index++)
    browser = headers(await post(value.app, '/api/logout', browser));
  const limited = await post(value.app, '/api/logout', browser);
  expectRefusal(limited, 429, 'too_many_tries', { retry_after_seconds: 600 });
});

describe('demo mode', () => {
  it('signs in with its own password, never asks Jellyfin, and has no setup', async () => {
    const value = await fixture({ demo: true, secureCookie: true });
    const initial = await value.app.inject('/api/session');
    expect(initial.json()).toMatchObject({ demo: true, setup: 'done', signed_in: false });
    expect(initial.cookies.map(({ name }) => name)).toEqual(['jellyport_session']);
    expect(initial.cookies[0]).toMatchObject({ secure: true, httpOnly: true, sameSite: 'Strict' });
    const browser = headers(initial);
    const login = (name: string, password: string) =>
      post(value.app, '/api/login', browser, { name, password });
    expectRefusal(await login('admin', 'wrong'), 401, 'wrong_login');
    expectRefusal(await login('somebody', DEMO_PASSWORD), 401, 'wrong_login');
    expectRefusal(await value.app.inject({ url: '/api/setup', headers: browser }), 403, 'demo');
    const connecting = { url: SERVER_URL, key: API_KEY };
    expectRefusal(await post(value.app, '/api/setup/connect', browser, connecting), 403, 'demo');
    const response = await login('admin', DEMO_PASSWORD);
    expect(response.json()).toMatchObject({ demo: true, signed_in: true });
    expect((await settings(value.app, headers(response))).statusCode).toBe(200);
    for (const call of Object.values(value.auth)) expect(call).not.toHaveBeenCalled();
  });
});

describe('what a request brought', () => {
  const refused = (read: () => unknown, code = 'bad_request') => {
    try {
      read();
    } catch (error) {
      expect(error).toBeInstanceOf(Refused);
      expect((error as Refused).refusal).toEqual({ code, facts: {} });
      return;
    }
    throw new Error('It was accepted.');
  };

  it('takes exactly the fields that are asked for', () => {
    const readers = { name: input.text(5), account: input.nullable(input.accountId) };
    expect(input.fields({ name: 'mira', account: null }, readers)).toEqual({
      name: 'mira',
      account: null,
    });
    for (const body of [
      undefined,
      null,
      'text',
      [],
      {},
      { name: 'mira' },
      { name: 'mira', account: null, more: 1 },
      { name: 'mirabel', account: null },
      { name: '', account: null },
    ])
      refused(() => input.fields(body, readers));
    // Names of built-in properties are no fields.
    refused(() => input.fields({}, { constructor: input.text(9) }));
  });

  it('reads IDs, and an ID in an address that cannot be one is not_found', () => {
    expect(input.personId(7)).toBe(7);
    for (const value of [0, -1, 1.5, '7', NaN, 2 ** 53, null, [7]])
      refused(() => input.personId(value));
    expect(input.pathId({ id: '7' }, input.workId)).toBe(7);
    for (const id of ['0', '07', '7x', '-7', '7.0', ' 7', '9'.repeat(16), '9'.repeat(17), ''])
      refused(() => input.pathId({ id }, input.workId), 'not_found');
    expect(input.discordId('123456789012345678')).toBe('123456789012345678');
    for (const value of ['1234', '12345a', 123456, '1'.repeat(23)])
      refused(() => input.discordId(value));
    refused(() => input.templateId('with\nbreak'));
    refused(() => input.embyServerId(''));
  });

  it('reads a query, lists, choices, numbers and either of two shapes', () => {
    const readers = { person: input.written(input.personId), find: input.text(20) };
    expect(input.query({ person: '3' }, readers)).toEqual({ person: 3, find: null });
    refused(() => input.query({ person: ['3', '4'] }, readers));
    refused(() => input.query({ other: '3' }, readers));
    expect(input.list(input.slot, 2)([1, 3])).toEqual([1, 3]);
    refused(() => input.list(input.slot, 2)([1, 2, 3]));
    refused(() => input.slot(4));
    refused(() => input.oneOf(['plan', 'free'])('other'));
    refused(() => input.flag('true'));
    refused(() => input.whole(0, 23)(24));
    const pair = input.either(input.jellyfinAccountId, input.object({ slot: input.slot }));
    expect([pair(4), pair({ slot: 2 })]).toEqual([4, { slot: 2 }]);
    refused(() => pair('4'));
  });

  it('reads an address without what must not be in one', () => {
    expect(input.address('https://watch.example.test/base//')).toBe(
      'https://watch.example.test/base',
    );
    for (const value of [
      'ftp://watch.example.test',
      'https://name:word@watch.example.test',
      'https://watch.example.test/?key=1',
      'watch.example.test',
      `https://watch.example.test/${'a'.repeat(2048)}`,
    ])
      refused(() => input.address(value));
  });
});
