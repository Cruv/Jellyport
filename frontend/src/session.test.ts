// Who is signed in, and the one place where that ends (task 4.1a, decision E).
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PersonId, Seen } from '../../server/http/answers.js';
import { typedSecret } from './api.js';
import { createClient, type Client } from './client.js';
import {
  owner,
  person,
  pretendPage,
  pretendServer,
  refusal,
  state,
  visitor,
  type PretendServer,
} from './pretend-server.test-helper.js';

const SEEN = 'seen-1' as Seen;
const PERSON = 12 as PersonId;
const LOGIN = { name: 'harbour', password: typedSecret('a typed password')! };
const facts = { demo: false, setup: 'done', carried: null, build_revision: null };
const ownerFacts = { ...facts, build_revision: 'a'.repeat(40) };

let server: PretendServer;
let client: Client;
const now = () => client.session.now();
beforeEach(() => {
  server = pretendServer();
  client = createClient({ fetch: server.fetch, page: pretendPage().page });
});
/** Signed in, with this token. */
async function signedIn(token = 'owner-1') {
  server.on('GET /api/session', (call) => call.answer(owner(token)));
  await client.api.session();
  expect(now().how).toBe('signed_in');
}

describe('at the start', () => {
  it('knows nothing, then what the server says, and never shows the token', async () => {
    expect(now()).toEqual({ how: 'asking' });
    server.on('GET /api/session', (call) => call.answer(visitor('v')));
    await client.api.session();
    expect(now()).toEqual({ how: 'signed_out', facts, because: null });
    server.on('GET /api/session', (call) => call.answer(owner('hidden-token')));
    await client.api.session();
    expect(now()).toMatchObject({ how: 'signed_in', key: 1 });
    expect(JSON.stringify(now())).not.toContain('hidden-token');
  });

  it('says when it did not reach the server or was refused, and can be asked again', async () => {
    server.on('GET /api/session', (call) => call.fail());
    await client.api.session();
    expect(now()).toEqual({ how: 'unreached', why: 'no_answer' });
    const away = refusal('media_offline', { server: 'jellyfin' });
    server.on('GET /api/session', (call) => call.answer(away, 502));
    await client.api.session();
    expect(now()).toEqual({ how: 'refused', refusal: away });
    await signedIn();
  });

  it('hands the token to nobody, whatever is called', async () => {
    const setup = { session: visitor('TOKEN-3'), url: null, templates: [] };
    server.on('GET /api/session', (call) => call.answer(visitor('TOKEN-1')));
    server.on('POST /api/login', (call) => call.answer(owner('TOKEN-2')));
    server.on('POST /api/logout', (call) => call.answer(visitor('TOKEN-3')));
    server.on('GET /api/setup', (call) => call.answer(setup));
    server.on('POST /api/setup/connect', (call) => call.answer(setup));
    server.on('POST /api/setup/complete', (call) => call.answer(visitor('TOKEN-3')));
    const { api } = client;
    const key = typedSecret('key')!;
    const outcomes = {
      session: await api.session(),
      login: await api.login(LOGIN),
      logout: await api.logout(),
      setup: await api.setup(),
      connect: await api.setupConnect({ url: 'http://127.0.0.1:1', key }),
      complete: await api.setupComplete({ template_id: null, public_url: null }),
    };
    for (const [name, outcome] of Object.entries(outcomes)) {
      expect([name, outcome.how]).toEqual([name, 'answer']);
      expect(JSON.stringify(outcome)).not.toMatch(/token/i);
    }
    expect(outcomes.login).toEqual({ how: 'answer', answer: { signed_in: true, ...ownerFacts } });
    expect(outcomes.setup).toEqual({
      how: 'answer',
      answer: { session: { signed_in: false, ...facts }, url: null, templates: [] },
    });
    // Never called: the type check is the test.
    const wrong = async () => {
      const { session, login, setup: first } = outcomes;
      // @ts-expect-error There is no token.
      if (session.how === 'answer') return session.answer.token;
      // @ts-expect-error There is no token.
      if (login.how === 'answer') return login.answer.token;
      // @ts-expect-error There is no token.
      return first.how === 'answer' && first.answer.session.token;
    };
    expect(wrong).toBeTypeOf('function');
  });

  it('tells everybody, also when one of them throws, whose error is then seen', async () => {
    const thrown: (() => void)[] = [];
    vi.stubGlobal('queueMicrotask', (run: () => void) => thrown.push(run));
    try {
      const told = vi.fn();
      client.session.subscribe(() => {
        throw new Error('a screen');
      });
      client.session.subscribe(told);
      await signedIn();
      expect(told).toHaveBeenCalledTimes(1);
      expect(thrown).toHaveLength(1);
      expect(thrown[0]).toThrow('a screen');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('asks once when it is asked twice at the same time', async () => {
    const both = [client.api.session(), client.api.session()];
    await vi.waitFor(() => server.last('GET /api/session').answer(visitor('v')));
    await Promise.all(both);
    expect(server.calls).toHaveLength(1);
  });

  it('sends nothing but the session routes before somebody is signed in', async () => {
    const over = { how: 'refused', refusal: refusal('signed_out') };
    expect(await client.api.state(null)).toEqual(over);
    expect(await client.api.settings()).toEqual(over);
    expect(server.calls).toEqual([]);
  });
});

describe('signing in', () => {
  it('sends the password with a fresh token, although the page was open for long', async () => {
    server.on('GET /api/session', (call) => call.answer(visitor('old')));
    await client.api.session();
    // The visitor's session has ended meanwhile; the server gives another.
    server.on('GET /api/session', (call) => call.answer(visitor('fresh')));
    server.on('POST /api/login', (call) => call.answer(owner('owner-1')));
    expect(await client.api.login(LOGIN)).toMatchObject({ how: 'answer' });
    expect(server.last('POST /api/login').token).toBe('fresh');
    expect(server.last('POST /api/login').body).toEqual(LOGIN);
    expect(now()).toMatchObject({ how: 'signed_in' });
    // What comes after has the token of the owner.
    void client.api.saveEmby({ seen: SEEN, url: 'http://127.0.0.1:1', key: null });
    expect(server.last('PUT /api/settings/emby').token).toBe('owner-1');
  });

  it('sends no password when the server is not there', async () => {
    server.on('GET /api/session', (call) => call.fail());
    expect(await client.api.login(LOGIN)).toEqual({ how: 'unreached', why: 'no_answer' });
    expect(server.to('POST /api/login')).toEqual([]);
  });

  it.each(['wrong_login', 'not_admin', 'too_many_tries'])(
    'hands on %s, sends nothing again, and stays signed out',
    async (code) => {
      server.on('GET /api/session', (call) => call.answer(visitor('v')));
      server.on('POST /api/login', (call) => call.answer(refusal(code), 401));
      expect(await client.api.login(LOGIN)).toEqual({ how: 'refused', refusal: refusal(code) });
      expect(now()).toEqual({ how: 'signed_out', facts, because: null });
      expect(server.to('POST /api/login')).toHaveLength(1);
    },
  );

  it('goes through the first setup with the token of each step', async () => {
    const setup = (token: string) => ({ session: visitor(token), url: null, templates: [] });
    server.on('GET /api/session', (call) => call.answer(visitor('v1')));
    server.on('POST /api/setup/connect', (call) => call.answer(setup('v2')));
    server.on('POST /api/setup/complete', (call) => call.answer(visitor('v3')));
    await client.api.setupConnect({ url: 'http://127.0.0.1:1', key: typedSecret('key')! });
    await client.api.setupComplete({ template_id: null, public_url: null });
    void client.api.logout();
    await vi.waitFor(() => server.last('POST /api/logout'));
    expect(server.calls.map(({ route, token }) => [route, token])).toEqual([
      ['GET /api/session', undefined],
      ['POST /api/setup/connect', 'v1'],
      ['POST /api/setup/complete', 'v2'],
      ['POST /api/logout', 'v3'],
    ]);
  });

  it('gets the present token after `cross_site` in the setup, and sends nothing again', async () => {
    server.on('GET /api/session', (call) => call.answer(visitor('fresh')));
    server.on('POST /api/setup/complete', (call) => call.answer(refusal('cross_site'), 403));
    const sent = { template_id: null, public_url: null };
    expect(await client.api.setupComplete(sent)).toMatchObject({ how: 'refused' });
    expect(server.to('POST /api/setup/complete')).toHaveLength(1);
    void client.api.setupComplete(sent);
    await vi.waitFor(() => expect(server.last('POST /api/setup/complete').token).toBe('fresh'));
  });
});

describe('the end of a session', () => {
  /** Something of every kind is there or under way. */
  async function withEverything() {
    await signedIn();
    server.on('GET /api/state', (call) => call.answer(state('one', { people: ['Marta'] })));
    server.on('GET /api/people/:id', (call) => call.answer(person('Marta')));
    client.state.subscribe(() => {});
    client.person(PERSON).subscribe(() => {});
    await vi.waitFor(() => {
      expect(client.state.now().value).not.toBeNull();
      expect(client.person(PERSON).now().value).not.toBeNull();
    });
    server.wait('GET /api/state');
    server.wait('GET /api/people/:id');
    server.on('GET /api/session', (call) => call.answer(visitor('v')));
  }
  const nothing = { value: null, trouble: null, old_since: null };
  function expectNothingLeft() {
    expect(client.state.now()).toEqual(nothing);
    expect(client.person(PERSON).now()).toEqual(nothing);
  }

  it.each(['signed_out', 'not_admin'] as const)(
    'comes with `%s` from any call, and drops everything that was read',
    async (code) => {
      await withEverything();
      const waiting = client.api.settings();
      const asked = client.api.matches();
      server.last('GET /api/matches').answer(refusal(code), 401);
      expect(await asked).toEqual({ how: 'refused', refusal: refusal(code) });
      expect(now()).toMatchObject({ how: 'signed_out', because: code });
      expectNothingLeft();
      // What was still under way is cut, and its late answer reaches nobody.
      expect(server.last('GET /api/settings').open).toBe(false);
      server.last('GET /api/settings').answer(refusal('unexpected'), 500);
      expect(await waiting).toEqual({ how: 'refused', refusal: refusal('signed_out') });
      // The next person at this browser begins with a token of their own.
      await vi.waitFor(() => expect(now()).toEqual({ how: 'signed_out', facts, because: code }));
    },
  );

  it('comes from a change', async () => {
    await withEverything();
    void client.api.leave(PERSON, { seen: SEEN, question: 'lost_plan' });
    server.last('POST /api/people/:id/leave').answer(refusal('signed_out'), 401);
    await vi.waitFor(expectNothingLeft);
  });

  it('comes from reading again', async () => {
    await withEverything();
    client.state.askNow();
    server.last('GET /api/state').answer(refusal('signed_out'), 401);
    await vi.waitFor(expectNothingLeft);
  });

  it('comes from signing out', async () => {
    await withEverything();
    server.on('POST /api/logout', (call) => call.answer(visitor('v')));
    await client.api.logout();
    expect(server.last('POST /api/logout').token).toBe('owner-1');
    expect(now()).toEqual({ how: 'signed_out', facts, because: null });
    expectNothingLeft();
  });

  it('is not said when signing out did not reach the server: the cookie is still good', async () => {
    await withEverything();
    server.on('POST /api/logout', (call) => call.fail());
    expect(await client.api.logout()).toEqual({ how: 'unreached', why: 'no_answer' });
    expect(now().how).toBe('signed_in');
  });

  it('is found when the session was over before the owner signed out', async () => {
    await withEverything();
    server.on('POST /api/logout', (call) => call.answer(refusal('cross_site'), 403));
    await client.api.logout();
    expect(now().how).toBe('signed_out');
    expectNothingLeft();
  });

  it('comes when another tab signed in anew: the first change finds the other session', async () => {
    await withEverything();
    server.on('GET /api/session', (call) => call.answer(owner('owner-2')));
    const asked = client.api.saveSwitch({ seen: SEEN, switch: 'make', on: true });
    server.last('PUT /api/settings/switches').answer(refusal('cross_site'), 403);
    expect(await asked).toEqual({ how: 'refused', refusal: refusal('cross_site') });
    await vi.waitFor(() => expect(now()).toMatchObject({ how: 'signed_in', key: 2 }));
    expectNothingLeft();
    expect(server.to('PUT /api/settings/switches')).toHaveLength(1);
  });

  it('leaves nothing with a screen that holds on to a person from session to session', async () => {
    await signedIn();
    const held = client.person(PERSON);
    server.on('POST /api/logout', (call) => call.answer(visitor('v')));
    await client.api.logout();
    await signedIn('owner-2');
    held.subscribe(() => {});
    server.last('GET /api/people/:id').answer(person('Marta'));
    await vi.waitFor(() => expect(held.now().value).not.toBeNull());
    await client.api.logout();
    expect(held.now()).toEqual(nothing);
    expect(client.person(PERSON)).toBe(held);
  });

  it('forgets the token too: nothing is sent with it any more', async () => {
    await withEverything();
    server.on('GET /api/session', (call) => call.fail());
    const asked = client.api.matches();
    server.last('GET /api/matches').answer(refusal('signed_out'), 401);
    await asked;
    void client.api.logout();
    await vi.waitFor(() => server.last('POST /api/logout'));
    expect(server.last('POST /api/logout').token).toBeUndefined();
    // Nobody could say who is signed in now, and nobody asks again by itself.
    expect(now()).toEqual({ how: 'signed_out', facts: null, because: 'signed_out' });
  });

  it('is not undone by an answer about the session that was under way', async () => {
    await withEverything();
    server.wait('GET /api/session');
    const asked = client.api.session();
    await vi.waitFor(() => expect(server.last('GET /api/session').open).toBe(true));
    const early = server.last('GET /api/session');
    const hows: string[] = [];
    client.session.subscribe(() => hows.push(now().how));
    const ending = client.api.matches();
    server.last('GET /api/matches').answer(refusal('not_admin'), 403);
    await ending;
    server.on('GET /api/session', (call) => call.answer(visitor('v')));
    early.answer(owner('owner-1'));
    // Whoever asked gets the answer to the same question asked anew.
    expect(await asked).toEqual({ how: 'answer', answer: { signed_in: false, ...facts } });
    await vi.waitFor(() =>
      expect(now()).toEqual({ how: 'signed_out', facts, because: 'not_admin' }),
    );
    expect(new Set(hows)).toEqual(new Set(['signed_out']));
    expectNothingLeft();
  });

  it('does not come from an outage, nor from a refusal of any other kind', async () => {
    await withEverything();
    for (const code of ['media_offline', 'wrong_server', 'busy', 'demo', 'cross_site']) {
      const asked = client.api.matches();
      server.last('GET /api/matches').answer(refusal(code), 409);
      await asked;
    }
    server.on('GET /api/session', (call) => call.answer(refusal('media_offline'), 502));
    await client.api.session();
    expect(now()).toMatchObject({ how: 'signed_in', key: 1 });
    expect(client.state.now().value).not.toBeNull();
  });
});
