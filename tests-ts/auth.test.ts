import { afterEach, describe, expect, it, vi } from 'vitest';
import { get } from 'node:http';
import { connect as openSocket, type AddressInfo } from 'node:net';
import type { FastifyRequest } from 'fastify';
import type { SettingValues } from '../server/contracts.js';
import { JellyfinAuthError } from '../server/jellyfin-auth.js';
import { refuse } from '../server/refuse.js';
import {
  account,
  API_KEY,
  PASSWORD,
  PRIVATE,
  SERVER_ID,
  SERVER_URL,
  barrier,
  closeAll,
  complete,
  connect,
  expectRefusal,
  fixture,
  headers,
  post,
  settings,
  signIn,
  signedIn,
  visit,
  type Browser,
} from './fixtures/web-guard.js';

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await closeAll();
});

const CHANGED = { seen: null, account: null, is_on: null };
const JELLYFIN = { server: 'jellyfin' };
const replaceKey = (app: Awaited<ReturnType<typeof fixture>>['app'], browser: object) =>
  app.inject({
    method: 'PUT',
    url: '/api/settings/jellyfin',
    headers: { ...browser },
    payload: { key: 'replacement-secret' },
  });

/** Sends a change over a real socket and holds back the last byte of its body. */
async function heldBack(
  app: Awaited<ReturnType<typeof fixture>>['app'],
  browser: Browser,
  { url = '/api/people/1/login/show', host = 'localhost', body = '{}' } = {},
) {
  await app.listen({ host: '127.0.0.1', port: 0 });
  // The checks that need no outside answer are over one turn after the head has arrived.
  const arrived = new Promise<void>((resolve) =>
    app.server.once('request', () => setImmediate(resolve)),
  );
  const socket = openSocket((app.server.address() as AddressInfo).port, '127.0.0.1');
  let text = '';
  socket.setEncoding('utf8');
  socket.on('data', (data) => (text += data));
  const answer = new Promise<string>((resolve, reject) => {
    socket.on('error', reject);
    socket.on('close', () => resolve(text));
  });
  const head = [
    `POST ${url} HTTP/1.1`,
    `Host: ${host}`,
    'Connection: close',
    `Cookie: ${browser.cookie}`,
    `X-CSRF-Token: ${browser['x-csrf-token']}`,
    'Content-Type: application/json',
    `Content-Length: ${body.length}`,
  ];
  socket.write(`${head.join('\r\n')}\r\n\r\n${body.slice(0, -1)}`);
  await arrived;
  return async () => {
    socket.write(body.slice(-1));
    return answer;
  };
}

describe('first setup', () => {
  it('completes from a local address with secure cookies switched on, then needs a sign-in', async () => {
    const value = await fixture({ secureCookie: true });
    const initial = await value.app.inject('/api/session');
    expect(initial.json()).toEqual({
      signed_in: false,
      token: expect.any(String),
      demo: false,
      setup: 'needed',
      carried: null,
      build_revision: null,
    });
    const first = initial.cookies.find((cookie) => cookie.name === 'jellyport_setup_session')!;
    expect(first).toMatchObject({ path: '/api', httpOnly: true, sameSite: 'Strict' });
    expect(first.secure).not.toBe(true);
    expect(initial.body).not.toContain(first.value);

    const connected = await connect(value, headers(initial));
    expect(connected.current.cookie).not.toBe(connected.initial.cookie);
    const completed = await complete(value, connected.current);
    expect(completed.statusCode).toBe(200);
    expect(completed.json()).toMatchObject({ signed_in: false, setup: 'done' });
    expect(completed.cookies).toContainEqual(
      expect.objectContaining({ name: 'jellyport_setup_session', value: '', path: '/api' }),
    );
    expect(completed.cookies.find((cookie) => cookie.name === 'jellyport_session')).toMatchObject({
      secure: true,
      httpOnly: true,
      sameSite: 'Strict',
      path: '/',
    });
    expect(value.auth.authenticate).not.toHaveBeenCalled();
    expect(value.onPaired).toHaveBeenCalledTimes(1);

    const { response, current } = await signIn(value);
    expect(response.json()).toMatchObject({ signed_in: true, setup: 'done' });
    expect(
      response.cookies.find((cookie) => cookie.name === 'jellyport_session' && cookie.value),
    ).toMatchObject({ secure: true, httpOnly: true, sameSite: 'Strict', path: '/' });
    const loggedOut = await post(value.app, '/api/logout', current);
    expect(loggedOut.statusCode).toBe(200);
    for (const cookie of loggedOut.cookies.filter((item) => item.name === 'jellyport_session'))
      expect(cookie.secure).toBe(true);
    expect(value.auth.signOut).toHaveBeenCalledWith(SERVER_URL, value.behavior.tokens[0]);
    expect(value.store.setting('jellyfin').key).toBe(API_KEY);
  });

  it('does not take a setup session in the other cookie or as an administrator', async () => {
    const value = await fixture({ secureCookie: true });
    const { current } = await connect(value);
    const copied = { ...current, cookie: `jellyport_session=${current.cookie.split('=')[1]}` };
    expectRefusal(await complete(value, copied), 403, 'cross_site');
    expectRefusal(await settings(value.app, current), 401, 'signed_out');
    expect((await complete(value, current)).statusCode).toBe(200);
    const administrator = (await signIn(value)).current;
    const swapped = {
      ...administrator,
      cookie: `jellyport_setup_session=${administrator.cookie.split('=')[1]}`,
    };
    for (const stale of [current, copied, swapped]) {
      expectRefusal(await settings(value.app, stale), 401, 'signed_out');
      const session = await value.app.inject({ url: '/api/session', headers: stale });
      expect(session.json()).toMatchObject({ signed_in: false, setup: 'done' });
    }
    expect((await settings(value.app, administrator)).statusCode).toBe(200);
  });

  it('forgets the connection on logout and leaves the key alone', async () => {
    const value = await fixture({ secureCookie: true });
    const { current } = await connect(value);
    const loggedOut = await post(value.app, '/api/logout', current);
    expect(loggedOut.json()).toMatchObject({ signed_in: false, setup: 'needed' });
    expect(headers(loggedOut).cookie).not.toBe(current.cookie);
    expectRefusal(await complete(value, headers(loggedOut)), 403, 'setup_needed');
    expectRefusal(await complete(value, current), 403, 'cross_site');
    expect(value.auth.signOut).not.toHaveBeenCalled();
    expect(value.store.setting('signin').state).toBe('pending');
  });

  it('refuses an unknown, missing or wrongly typed field before anything is asked', async () => {
    const value = await fixture();
    const browser = await visit(value.app);
    for (const payload of [
      { url: SERVER_URL, key: API_KEY, name: 'administrator', password: PASSWORD },
      { url: SERVER_URL },
      { url: SERVER_URL, key: 12 },
      { url: SERVER_URL, key: '' },
      { url: 'javascript:alert(1)', key: API_KEY },
      { url: 'http://name:word@jellyfin.test', key: API_KEY },
      [],
    ])
      expectRefusal(
        await post(value.app, '/api/setup/connect', browser, payload),
        400,
        'bad_request',
      );
    expect(value.auth.validateApiKey).not.toHaveBeenCalled();
    expect(value.media.asked).toBe(0);
  });

  it('needs the request token for every open change, in every spelling of the path', async () => {
    const value = await fixture();
    const { cookie } = await visit(value.app);
    for (const path of ['setup/connect', 'setup/complete', 'login', 'logout'])
      for (const url of [`/api/${path}`, `/%61pi/${path}`])
        expectRefusal(await post(value.app, url, { cookie }, {}), 403, 'cross_site');
    expect(value.auth.authenticate).not.toHaveBeenCalled();
    expect(value.auth.validateApiKey).not.toHaveBeenCalled();
  });

  it('offers only accounts that can be the template, and goes on after a reload', async () => {
    const value = await fixture();
    value.accounts.push(account('admin', 'Administrator', false));
    const { initial, current, response } = await connect(value);
    expect(current['x-csrf-token']).not.toBe(initial['x-csrf-token']);
    const templates = [
      { id: 'template', name: 'Invented template' },
      { id: 'river', name: 'Invented member' },
    ];
    expect(response.json()).toEqual({
      session: {
        signed_in: false,
        token: current['x-csrf-token'],
        demo: false,
        setup: 'connected',
        carried: null,
        build_revision: null,
      },
      url: SERVER_URL,
      templates,
    });
    expect(value.auth.validateApiKey).toHaveBeenCalledWith(SERVER_URL, API_KEY, undefined);
    const resumed = await value.app.inject({ url: '/api/setup', headers: current });
    expect(resumed.json()).toEqual(response.json());
    expect(value.auth.validateApiKey).toHaveBeenLastCalledWith(SERVER_URL, API_KEY, SERVER_ID);
    // No secret in the setup answer.
    expect(response.body + resumed.body).not.toContain(API_KEY);
    expectRefusal(await complete(value, initial), 403, 'cross_site');
    expect(value.store.setting('jellyfin').key).toBeNull();
  });

  it.each([400, 401, 403])('answers media_refused for a key refused with %i', async (status) => {
    const value = await fixture();
    value.behavior.keyValidationError = new JellyfinAuthError('Refused key.', status);
    const browser = await visit(value.app);
    const response = await post(value.app, '/api/setup/connect', browser, {
      url: SERVER_URL,
      key: API_KEY,
    });
    expectRefusal(response, 502, 'media_refused', JELLYFIN);
    expect(value.store.setting('signin').state).toBe('pending');
    expect(value.media.asked).toBe(0);
  });

  it.each([
    [refuse('media_refused', { server: 'jellyfin' }), 502],
    [refuse('media_offline', { server: 'jellyfin' }), 502],
    [refuse('wrong_server', { server: 'jellyfin' }), 409],
  ])('passes on why the account list could not be read: $code', async (refusal, status) => {
    const value = await fixture();
    value.media.refusal = refusal;
    const response = await post(value.app, '/api/setup/connect', await visit(value.app), {
      url: SERVER_URL,
      key: API_KEY,
    });
    expectRefusal(response, status, refusal.code, JELLYFIN);
    expect(response.cookies).toEqual([]);
  });

  it('takes no account list of another server than the one that took the key', async () => {
    const value = await fixture();
    value.media.server_id = 'other-server';
    const response = await post(value.app, '/api/setup/connect', await visit(value.app), {
      url: SERVER_URL,
      key: API_KEY,
    });
    expectRefusal(response, 409, 'wrong_server', JELLYFIN);
  });

  it('checks the template and the public address before it saves', async () => {
    const value = await fixture();
    value.accounts.push(account('admin', 'Administrator', false));
    const { current } = await connect(value);
    for (const template_id of ['admin', 'gone'])
      expectRefusal(
        await post(value.app, '/api/setup/complete', current, { template_id, public_url: null }),
        409,
        'template_unusable',
      );
    expectRefusal(
      await post(value.app, '/api/setup/complete', current, {
        template_id: 'template',
        public_url: 'javascript:alert(1)',
      }),
      400,
      'bad_request',
    );
    expect(value.store.setting('jellyfin').key).toBeNull();
    expect(value.store.setting('signin').state).toBe('pending');
    expect(value.store.history).toEqual([]);
  });

  it('saves the server, the key and two history lines in one commit', async () => {
    const value = await fixture();
    const pending = await connect(value);
    const response = await complete(value, pending.current);
    expect(headers(response).cookie).not.toBe(pending.current.cookie);
    expect(value.store.setting('signin')).toEqual({ state: 'configured' });
    expect(value.store.setting('jellyfin')).toEqual({
      state: 'connected',
      url: SERVER_URL,
      key: API_KEY,
      server_id: SERVER_ID,
      key_name: 'Invented key name',
      public_url: 'https://watch.example.test',
      template_id: 'template',
    });
    expect(value.store.history).toEqual(
      ['signin', 'jellyfin'].map((setting) => ({
        person_id: null,
        code: 'settings_saved',
        facts: { setting },
      })),
    );
    expect(response.body).not.toContain(API_KEY);
    for (const browser of [headers(response), pending.current])
      expectRefusal(await settings(value.app, browser), 401, 'signed_out');
    expectRefusal(await complete(value, pending.current), 403, 'cross_site');
    // Setup is closed now, and says nothing about the server.
    const visitor = headers(response);
    expectRefusal(
      await value.app.inject({ url: '/api/setup', headers: visitor }),
      409,
      'changed',
      CHANGED,
    );
    expectRefusal(await complete(value, visitor), 409, 'changed', CHANGED);
    expect(value.auth.signOut).not.toHaveBeenCalled();
  });

  it('works without a template, and null keeps what was carried', async () => {
    const value = await fixture({
      jellyfin: { url: SERVER_URL, public_url: 'https://carried.example.test' },
    });
    const { current } = await connect(value);
    const response = await post(value.app, '/api/setup/complete', current, {
      template_id: null,
      public_url: null,
    });
    expect(response.statusCode).toBe(200);
    expect(value.store.setting('jellyfin')).toMatchObject({
      state: 'connected',
      template_id: null,
      public_url: 'https://carried.example.test',
    });
  });

  it('can be finished after Jellyfin was away for a moment', async () => {
    const value = await fixture();
    const { current } = await connect(value);
    value.behavior.keyValidationError = new JellyfinAuthError('Away.', 502);
    expectRefusal(await complete(value, current), 502, 'media_offline', JELLYFIN);
    expect(value.store.setting('jellyfin').key).toBeNull();
    value.behavior.keyValidationError = undefined;
    expect((await complete(value, current)).statusCode).toBe(200);
  });

  it('lets only one of two browsers finish', async () => {
    const value = await fixture();
    const first = await connect(value);
    const second = await connect(value);
    const pending = barrier();
    let arrivals = 0;
    value.behavior.keyValidationGate = async () => {
      if (++arrivals === 2) pending.release();
      await pending.wait();
    };
    const responses = await Promise.all([
      complete(value, first.current),
      complete(value, second.current),
    ]);
    expect(responses.map((response) => response.statusCode).sort()).toEqual([200, 409]);
    expect(value.store.history).toHaveLength(2);
    expect(value.onPaired).toHaveBeenCalledTimes(1);
  });

  it('offers the carried address and sends no key to another one', async () => {
    const value = await fixture({ jellyfin: { url: SERVER_URL } });
    const browser = await visit(value.app);
    const offered = await value.app.inject({ url: '/api/setup', headers: browser });
    expect(offered.json()).toMatchObject({
      session: { setup: 'needed' },
      url: SERVER_URL,
      templates: [],
    });
    const other = await post(value.app, '/api/setup/connect', browser, {
      url: 'https://other.example.test',
      key: API_KEY,
    });
    expectRefusal(other, 409, 'wrong_server', JELLYFIN);
    expect(value.auth.validateApiKey).not.toHaveBeenCalled();
    expect((await complete(value, (await connect(value, browser)).current)).statusCode).toBe(200);
  });

  it('saves nothing when the browser signs out while setup is being finished', async () => {
    const value = await fixture();
    const { current } = await connect(value);
    const pending = barrier();
    value.behavior.keyValidationGate = () => pending.wait();
    const finishing = complete(value, current);
    await pending.started;
    expect((await post(value.app, '/api/logout', current)).statusCode).toBe(200);
    pending.release();
    expectRefusal(await finishing, 401, 'signed_out');
    expect(value.store.setting('signin').state).toBe('pending');
    expect(value.store.setting('jellyfin').key).toBeNull();
    expect(value.store.history).toEqual([]);
  });

  it('does not bring a connection back when the browser signed out meanwhile', async () => {
    const value = await fixture();
    const browser = await visit(value.app);
    const pending = barrier();
    value.behavior.keyValidationGate = () => pending.wait();
    const connecting = post(value.app, '/api/setup/connect', browser, {
      url: SERVER_URL,
      key: API_KEY,
    });
    await pending.started;
    expect((await post(value.app, '/api/logout', browser)).statusCode).toBe(200);
    pending.release();
    const response = await connecting;
    expectRefusal(response, 401, 'signed_out');
    expect(response.cookies).toEqual([]);
  });

  it('starts what waits for the pairing also when the new session is refused', async () => {
    const value = await fixture();
    const { current } = await connect(value);
    let browser = await visit(value.app);
    // The connection above and this visitor were three of the sixty.
    for (let index = 3; index < 60; index++)
      browser = headers(await post(value.app, '/api/logout', browser));
    expectRefusal(await complete(value, current), 429, 'too_many_tries', {
      retry_after_seconds: 600,
    });
    expect(value.store.setting('signin').state).toBe('configured');
    expect(value.onPaired).toHaveBeenCalledTimes(1);
  });

  it('is refused from outside also when a reset opens it while the body is on its way', async () => {
    const value = await fixture({ configured: true, allowedHosts: ['portal.example.com'] });
    const browser = await visit(value.app);
    const finish = await heldBack(value.app, browser, {
      url: '/api/setup/connect',
      host: 'portal.example.com',
      body: JSON.stringify({ url: SERVER_URL, key: API_KEY }),
    });
    value.store.reset();
    expect(await finish()).toContain('{"code":"setup_local_only","facts":{}}');
    expect(value.auth.validateApiKey).not.toHaveBeenCalled();
  });

  it('forgets an unfinished setup after thirty minutes', async () => {
    const value = await fixture();
    const { current } = await connect(value);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 1_801_000);
    expectRefusal(await complete(value, current), 403, 'cross_site');
    const setup = await value.app.inject({ url: '/api/setup', headers: current });
    expect(setup.json()).toMatchObject({ session: { setup: 'needed' }, templates: [] });
    expect(value.store.setting('signin').state).toBe('pending');
  });
});

describe('after a sign-in reset', () => {
  it('keeps the address and accepts only the same server', async () => {
    const value = await signedIn();
    value.store.reset();
    expectRefusal(await settings(value.app, value.current), 401, 'signed_out');
    const browser = await visit(value.app);
    const attempt = () =>
      post(value.app, '/api/setup/connect', browser, { url: SERVER_URL, key: API_KEY });
    value.auth.validateApiKey.mockResolvedValueOnce({ serverId: 'other', apiKeyName: 'Invented' });
    expectRefusal(await attempt(), 409, 'wrong_server', JELLYFIN);
    const { current } = await connect(value, browser);
    expect(value.auth.validateApiKey).toHaveBeenLastCalledWith(SERVER_URL, API_KEY, SERVER_ID);
    value.auth.validateApiKey.mockResolvedValueOnce({ serverId: 'other', apiKeyName: 'Invented' });
    expectRefusal(await complete(value, current), 409, 'wrong_server', JELLYFIN);
    expect(value.store.setting('signin').state).toBe('pending');
    expect((await complete(value, current)).statusCode).toBe(200);
    expect(value.store.setting('jellyfin').server_id).toBe(SERVER_ID);
  });

  const save = (value: Awaited<ReturnType<typeof fixture>>, jellyfin: object) =>
    value.store.records.change((records) => {
      const saved = records.setting('jellyfin');
      records.saveSetting('jellyfin', { ...saved, ...jellyfin } as SettingValues['jellyfin']);
    });

  it.each([
    ['another server is known now', { server_id: 'other-server' }],
    ['the address has moved', { url: 'http://moved.example.test:8096' }],
  ])('does not finish a setup begun before it when %s', async (_what, jellyfin) => {
    const value = await fixture({ jellyfin: { url: SERVER_URL } });
    const { current } = await connect(value);
    save(value, jellyfin);
    const kept = value.store.setting('jellyfin');
    expectRefusal(await complete(value, current), 409, 'wrong_server', JELLYFIN);
    expect(value.store.setting('jellyfin')).toEqual(kept);
    expect(value.store.setting('signin').state).toBe('pending');
    expect(value.store.history).toEqual([]);
    expect(value.onPaired).not.toHaveBeenCalled();
  });

  it.each(['/api/logout', '/api/people'])(
    'sends the token to no address that nobody has checked (%s)',
    async (url) => {
      const value = await signedIn();
      value.store.reset('http://moved.example.test:8096');
      await post(value.app, url, value.current, {});
      expectRefusal(await settings(value.app, value.current), 401, 'signed_out');
      expect(value.auth.signOut).not.toHaveBeenCalled();
    },
  );

  it.each(['/api/logout', '/api/people'])(
    'sends the token to no other server that is paired now (%s)',
    async (url) => {
      const value = await signedIn();
      save(value, { url: 'http://other.example.test:8096', server_id: 'other-server' });
      value.auth.validateSession.mockClear();
      await post(value.app, url, value.current, {});
      expectRefusal(await settings(value.app, value.current), 401, 'signed_out');
      expect(value.auth.validateSession).not.toHaveBeenCalled();
      expect(value.auth.signOut).not.toHaveBeenCalled();
    },
  );

  it('refuses a request whose check ends after the pairing has changed', async () => {
    const value = await signedIn();
    const pending = barrier();
    value.auth.validateSession.mockImplementationOnce(
      async (_url, accessToken, serverId, userId) => {
        await pending.wait();
        return { serverId, userId, username: 'administrator', accessToken };
      },
    );
    const response = Promise.resolve(settings(value.app, value.current));
    await pending.started;
    save(value, { url: 'http://moved.example.test:8096' });
    pending.release();
    expectRefusal(await response, 401, 'signed_out');
    expect(value.reached).toEqual([]);
  });

  it('signs nobody in whose sign-in was overtaken by it', async () => {
    const value = await fixture({ configured: true });
    const pending = barrier();
    const authenticate = value.auth.authenticate.getMockImplementation()!;
    value.auth.authenticate.mockImplementationOnce(async (...args) => {
      const identity = await authenticate(...args);
      await pending.wait();
      return identity;
    });
    const response = post(value.app, '/api/login', await visit(value.app), {
      name: 'administrator',
      password: PASSWORD,
    });
    await pending.started;
    value.store.reset('http://moved.example.test:8096');
    pending.release();
    expectRefusal(await response, 401, 'signed_out');
    expect((await response).cookies).toEqual([]);
    // Back to the server that made it, and nowhere else.
    expect(value.auth.signOut.mock.calls).toEqual([[SERVER_URL, value.behavior.tokens[0]]]);
  });

  it('takes the new address that the reset was given, with the same server', async () => {
    const moved = 'http://moved.example.test:8096';
    const value = await signedIn();
    value.store.reset(moved);
    const { current } = await connect(value, undefined, moved);
    expect(value.auth.validateApiKey).toHaveBeenLastCalledWith(moved, API_KEY, SERVER_ID);
    expect((await complete(value, current)).statusCode).toBe(200);
    expect(value.store.setting('jellyfin').url).toBe(moved);
  });
});

describe('administrator sessions', () => {
  it('signs in on the paired server with a new cookie, and lets a second administrator in', async () => {
    const value = await signedIn({ carried: true });
    const visitor = await visit(value.app);
    const response = await post(value.app, '/api/login', visitor, {
      name: 'second',
      password: PASSWORD,
    });
    const second = headers(response);
    expect(second.cookie).not.toBe(visitor.cookie);
    expect(second['x-csrf-token']).not.toBe(visitor['x-csrf-token']);
    expect(response.json()).toMatchObject({
      signed_in: true,
      carried: { code: 'connections_carried', parts: { folders: 'unreadable' } },
    });
    expect(value.auth.authenticate).toHaveBeenLastCalledWith(
      SERVER_URL,
      'second',
      PASSWORD,
      SERVER_ID,
    );
    expect((await settings(value.app, second)).statusCode).toBe(200);
    expect(value.auth.validateSession).toHaveBeenLastCalledWith(
      SERVER_URL,
      value.behavior.tokens[1],
      SERVER_ID,
      'second-id',
      expect.any(AbortSignal),
    );
    for (const secret of [...value.behavior.tokens, PASSWORD, second.cookie.split('=')[1]!])
      expect(response.body).not.toContain(secret);
    expectRefusal(await settings(value.app, visitor), 401, 'signed_out');
  });

  it('ends the session that a browser had when it signs in again', async () => {
    const value = await signedIn();
    const again = await post(value.app, '/api/login', value.current, {
      name: 'second',
      password: PASSWORD,
    });
    expect(again.statusCode).toBe(200);
    expectRefusal(await settings(value.app, value.current), 401, 'signed_out');
    expect(value.auth.signOut.mock.calls).toEqual([[SERVER_URL, value.behavior.tokens[0]]]);
    expect((await settings(value.app, headers(again))).statusCode).toBe(200);
  });

  it('carries out a change whose body comes late, after one question to Jellyfin', async () => {
    const value = await signedIn();
    value.auth.validateSession.mockClear();
    const finish = await heldBack(value.app, value.current);
    expect(await finish()).toMatch(/^HTTP\/1\.1 200 /);
    expect(value.reached).toEqual(['POST /api/people/:id/login/show']);
    expect(value.auth.validateSession).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['the sign-out', 401, 'signed_out'],
    ['the loss of the rights', 403, 'not_admin'],
    ['the end of the session after that loss', 401, 'signed_out'],
  ])('refuses a change whose body was held back past %s', async (what, status, code) => {
    const value = await signedIn();
    const finish = await heldBack(value.app, value.current);
    if (what === 'the sign-out') await post(value.app, '/api/logout', value.current);
    else value.behavior.validationError = new JellyfinAuthError('Rights are gone.', 403);
    if (what.startsWith('the end'))
      expectRefusal(await settings(value.app, value.current), 403, 'not_admin');
    const answer = await finish();
    expect(answer).toMatch(new RegExp(`^HTTP/1\\.1 ${status} `));
    expect(answer).toContain(`{"code":"${code}","facts":{}}`);
    expect(value.reached).toEqual([]);
  });

  it('refuses a wrong password, somebody who is no administrator, and an unpaired app', async () => {
    const value = await fixture({ configured: true });
    const browser = await visit(value.app);
    const login = (name: string, password: string) =>
      post(value.app, '/api/login', browser, { name, password });
    expectRefusal(await login('administrator', 'wrong'), 401, 'wrong_login');
    expectRefusal(await login('member', PASSWORD), 403, 'not_admin');
    expectRefusal(await settings(value.app, browser), 401, 'signed_out');
    value.auth.authenticate.mockRejectedValueOnce(new JellyfinAuthError('Away.', 502));
    expectRefusal(await login('administrator', PASSWORD), 502, 'media_offline', JELLYFIN);
    value.store.reset();
    expectRefusal(await login('administrator', PASSWORD), 403, 'setup_needed');
  });

  it('asks Jellyfin again on every request', async () => {
    const value = await signedIn();
    value.auth.validateSession.mockClear();
    for (let index = 0; index < 3; index++)
      expect((await settings(value.app, value.current)).statusCode).toBe(200);
    expect(value.auth.validateSession).toHaveBeenCalledTimes(3);
  });

  it.each([
    [401, 401, 'signed_out'],
    [403, 403, 'not_admin'],
  ])(
    'ends the session at the next request after Jellyfin answers %i',
    async (upstream, status, code) => {
      const value = await signedIn();
      value.behavior.validationError = new JellyfinAuthError('Rights are gone.', upstream);
      const response = await post(value.app, '/%61pi/people/1/login/show', value.current, {});
      expectRefusal(response, status, code);
      expect(value.reached).toEqual([]);
      expect(value.auth.signOut).toHaveBeenCalledWith(SERVER_URL, value.behavior.tokens[0]);
      value.behavior.validationError = undefined;
      expectRefusal(await settings(value.app, value.current), 401, 'signed_out');
      const session = await value.app.inject({ url: '/api/session', headers: value.current });
      expect(session.json()).toMatchObject({ signed_in: false, carried: null });
    },
  );

  it('keeps the owner signed in while Jellyfin does not answer, and lets nothing through', async () => {
    const value = await signedIn();
    value.behavior.validationError = new JellyfinAuthError('Away.', 502);
    expectRefusal(await settings(value.app, value.current), 502, 'media_offline', JELLYFIN);
    expect(value.reached).toEqual([]);
    expect(value.auth.signOut).not.toHaveBeenCalled();
    value.behavior.validationError = undefined;
    const recovered = await value.app.inject({ url: '/api/session', headers: value.current });
    expect(recovered.json()).toMatchObject({
      signed_in: true,
      token: value.current['x-csrf-token'],
    });
    expect(recovered.cookies).toEqual([]);
  });

  /** Jellyfin does not answer the next check until it is stopped. */
  function stall(value: Awaited<ReturnType<typeof signedIn>>) {
    return new Promise<AbortSignal>((started) => {
      value.auth.validateSession.mockImplementationOnce(
        (_url, _token, _server, _user, signal) =>
          new Promise((_resolve, reject) => {
            signal!.addEventListener('abort', () => reject(new JellyfinAuthError('Stopped.', 502)));
            started(signal!);
          }),
      );
    });
  }

  it('stops waiting for Jellyfin after 7.5 seconds', async () => {
    const value = await signedIn();
    const stalled = stall(value);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const response = Promise.resolve(settings(value.app, value.current));
    const signal = await stalled;
    await vi.advanceTimersByTimeAsync(7_499);
    expect(signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expectRefusal(await response, 502, 'media_offline', JELLYFIN);
    vi.useRealTimers();
    expect(value.auth.signOut).not.toHaveBeenCalled();
    expect((await settings(value.app, value.current)).statusCode).toBe(200);
  });

  it('stops only the check of a browser that has gone', async () => {
    const value = await signedIn();
    const origin = await value.app.listen({ host: '127.0.0.1', port: 0 });
    const stalled = stall(value);
    const request = get(`${origin}/api/state`, { headers: value.current, agent: false });
    request.on('error', () => {});
    const signal = await stalled;
    expect((await settings(value.app, value.current)).statusCode).toBe(200);
    expect(signal.aborted).toBe(false);
    request.destroy();
    await vi.waitFor(() => expect(signal.aborted).toBe(true));
    expect(value.auth.signOut).not.toHaveBeenCalled();
    expect((await settings(value.app, value.current)).statusCode).toBe(200);
  });

  it('signs out one administrator at Jellyfin and leaves the other and the key alone', async () => {
    const value = await signedIn();
    const second = await signIn(value, 'second');
    const response = await post(value.app, '/api/logout', value.current);
    expect(response.json()).toMatchObject({ signed_in: false });
    expect(value.auth.signOut.mock.calls).toEqual([[SERVER_URL, value.behavior.tokens[0]]]);
    expectRefusal(await settings(value.app, value.current), 401, 'signed_out');
    expect((await settings(value.app, second.current)).statusCode).toBe(200);
    expect(value.store.setting('jellyfin').key).toBe(API_KEY);
  });

  it('signs out here also when Jellyfin does not answer', async () => {
    const value = await signedIn();
    value.auth.signOut.mockRejectedValueOnce(new JellyfinAuthError('Away.', 502));
    expect((await post(value.app, '/api/logout', value.current)).statusCode).toBe(200);
    expectRefusal(await settings(value.app, value.current), 401, 'signed_out');
  });

  it('gives nothing to a request whose check ends after the sign-out', async () => {
    const value = await signedIn();
    const pending = barrier();
    // The answer was true when Jellyfin gave it, so only our own check can see the sign-out.
    value.auth.validateSession.mockImplementationOnce(
      async (_url, accessToken, serverId, userId) => {
        await pending.wait();
        return { serverId, userId, username: 'administrator', accessToken };
      },
    );
    const showing = post(value.app, '/api/people/1/login/show', value.current, {});
    await pending.started;
    expect((await post(value.app, '/api/logout', value.current)).statusCode).toBe(200);
    pending.release();
    const response = await showing;
    expectRefusal(response, 401, 'signed_out');
    expect(response.body).not.toContain(PRIVATE);
    expect(value.reached).toEqual([]);
  });

  it('gives back a sign-in that arrives after the browser has left', async () => {
    const value = await fixture({ configured: true });
    const browser = await visit(value.app);
    const pending = barrier();
    const authenticate = value.auth.authenticate.getMockImplementation()!;
    value.auth.authenticate.mockImplementationOnce(async (...args) => {
      const identity = await authenticate(...args);
      await pending.wait();
      return identity;
    });
    const signingIn = post(value.app, '/api/login', browser, {
      name: 'administrator',
      password: PASSWORD,
    });
    await pending.started;
    expect((await post(value.app, '/api/logout', browser)).statusCode).toBe(200);
    pending.release();
    const response = await signingIn;
    expectRefusal(response, 401, 'signed_out');
    expect(response.cookies).toEqual([]);
    expect(value.auth.signOut).toHaveBeenCalledWith(SERVER_URL, value.behavior.tokens[0]);
  });

  it('ends after eight hours and signs out at Jellyfin', async () => {
    const value = await signedIn();
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 28_700_000);
    expect((await settings(value.app, value.current)).statusCode).toBe(200);
    clock.mockReturnValue(now + 28_801_000);
    expectRefusal(await settings(value.app, value.current), 401, 'signed_out');
    expect(value.auth.signOut).toHaveBeenCalledWith(SERVER_URL, value.behavior.tokens[0]);
  });
});

describe('a route that waits on an outside server', () => {
  async function waiting() {
    const value = await signedIn();
    const pending = barrier();
    value.behavior.keyValidationGate = () => pending.wait();
    const response = Promise.resolve(replaceKey(value.app, value.current));
    await pending.started;
    return { value, pending, response };
  }

  it('saves when the session is still good', async () => {
    const { value, pending, response } = await waiting();
    pending.release();
    expect((await response).json()).toEqual({ saved: true });
    expect(value.store.setting('jellyfin').key).toBe('replacement-secret');
  });

  it('saves nothing after a sign-out meanwhile', async () => {
    const { value, pending, response } = await waiting();
    expect((await post(value.app, '/api/logout', value.current)).statusCode).toBe(200);
    pending.release();
    expectRefusal(await response, 401, 'signed_out');
    expect(value.store.setting('jellyfin').key).toBe(API_KEY);
    expect(value.auth.signOut).toHaveBeenCalledTimes(1);
  });

  it.each([
    [403, 403, 'not_admin', {}],
    [502, 502, 'media_offline', JELLYFIN],
    ['another server', 409, 'wrong_server', JELLYFIN],
  ])(
    'saves nothing when Jellyfin answers the second check with %s',
    async (up, status, code, facts) => {
      const { value, pending, response } = await waiting();
      value.behavior.validationError =
        typeof up === 'number'
          ? new JellyfinAuthError('Invented text.', up)
          : new JellyfinAuthError('Invented text.', 502, true);
      pending.release();
      expectRefusal(await response, status, code, facts);
      expect(value.store.setting('jellyfin').key).toBe(API_KEY);
    },
  );

  it('saves nothing after a sign-in reset meanwhile', async () => {
    const { value, pending, response } = await waiting();
    value.store.reset();
    pending.release();
    expectRefusal(await response, 401, 'signed_out');
    expect(value.store.setting('signin').state).toBe('pending');
    expect(value.store.setting('jellyfin').key).toBeNull();
  });

  it('is told signed_out for a request that the guard has not let in', async () => {
    let open: FastifyRequest | undefined;
    const value = await signedIn({
      routes: (app) => {
        app.addHook('preHandler', async (request) => void (open = request));
      },
    });
    await value.app.inject({ url: '/health', headers: value.current });
    expect(open!.url).toBe('/health');
    expect(await value.guard.stillGood(open!)()).toEqual({
      ok: false,
      refusal: { code: 'signed_out', facts: {} },
    });
  });
});
