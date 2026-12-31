// A function for every route, what each must be given, and the same tap sent again (task 4.1a, E).
import { beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import {
  ROUTES,
  SEEN_ROUTES,
  type AccountId,
  type DiscordId,
  type PersonAnswer,
  type PersonId,
  type RouteBodies,
  type Secret,
  type Seen,
  type SeenRoute,
  type ServerId,
  type WorkFact,
  type WorkId,
} from '../../server/http/answers.js';
import { typedSecret, type Api, type TapOutcome } from './api.js';
import { createClient, type Client } from './client.js';
import {
  owner,
  pretendPage,
  pretendServer,
  refusal,
  visitor,
  type PretendServer,
} from './pretend-server.test-helper.js';
import type { Outcome } from './request.js';

const seen = 'seen-1' as Seen;
const id = 12 as PersonId;
const work = 34 as WorkId;
const account = 5 as AccountId<'jellyfin'>;
const emby = 6 as AccountId<'emby'>;
const key = typedSecret('typed')!;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

let server: PretendServer;
let client: Client;
let api: Api;
beforeEach(async () => {
  server = pretendServer();
  client = createClient({ fetch: server.fetch, page: pretendPage().page });
  ({ api } = client);
  server.on('GET /api/session', (call) => call.answer(owner('the-token')));
  await api.session();
});

/** Somebody else signs in at this browser, or the same owner anew. */
async function nextSession() {
  server.on('POST /api/logout', (call) => call.answer(visitor('v')));
  await api.logout();
  server.on('POST /api/login', (call) => call.answer(owner('somebody-else')));
  await api.login({ name: 'other', password: key });
}

/** Every function once, as a screen would call it. A name that is missing here is a type error. */
const EACH: { readonly [K in keyof Api]: () => unknown } = {
  session: () => api.session(),
  login: () => api.login({ name: 'harbour', password: key }),
  logout: () => api.logout(),
  setup: () => api.setup(),
  setupConnect: () => api.setupConnect({ url: 'http://127.0.0.1:1', key }),
  setupComplete: () => api.setupComplete({ template_id: null, public_url: null }),
  state: () => api.state(seen),
  person: () => api.person(id),
  history: () => api.history({ before: null, person: id, find: null }),
  refresh: () => api.refresh(),
  addSomeone: () => api.addSomeone({ name: 'grandpa_joe' }),
  makeAccounts: () => api.makeAccounts(id, { seen, accounts: [{ slot: 1, typed_name: null }] }),
  move: () => api.move(id, { seen, pairs: [{ emby, jellyfin: { slot: 1, typed_name: null } }] }),
  endEmby: () => api.endEmby(id, { seen, pairs: [{ emby, jellyfin: account }] }),
  turnOff: () => api.turnOff(id, { seen, accounts: [account] }),
  turnOn: () => api.turnOn(id, { seen, accounts: [account] }),
  keep: () => api.keep(id, { seen, keep: 'free' }),
  leave: () => api.leave(id, { seen, question: 'work_stopped', work_id: work }),
  notTheirs: () => api.notTheirs(id, { seen, account }),
  sendLogin: () => api.sendLogin(id, { seen, account }),
  showLogin: () => api.showLogin(id, { seen, account }),
  loginReceived: () => api.loginReceived(id, { seen, account }),
  checkWork: () => api.checkWork(work, { seen }),
  tryAgain: () => api.tryAgain(work, { seen, names: null }),
  stopWork: () => api.stopWork(work, { seen }),
  group: () =>
    api.group({ people: [{ person_id: id, seen }], question: 'lost_plan', answer: 'leave' }),
  matches: () => api.matches(),
  acceptMatches: () => api.acceptMatches({ seen, links: [{ account, person_id: id, slot: 1 }] }),
  refuseMatch: () => api.refuseMatch({ seen, account, person_id: id }),
  notInDiscord: () => api.notInDiscord({ seen, accounts: [account] }),
  settings: () => api.settings(),
  saveJellyfin: () =>
    api.saveJellyfin({
      seen,
      url: 'http://127.0.0.1:1',
      key: typedSecret(''),
      public_url: null,
      template_id: null,
    }),
  saveEmby: () => api.saveEmby({ seen, url: 'http://127.0.0.1:1', key }),
  saveDiscord: () => api.saveDiscord({ seen, on: false, token: null, server_id: null }),
  savePlans: () => api.savePlans({ seen, required_role_ids: [], plans: [] }),
  saveBackups: () =>
    api.saveBackups({
      seen,
      jellyfin: { hour: 3, minute: 0 },
      emby_history: { hour: 4, minute: 0 },
      keep: 7,
    }),
  saveSwitch: () => api.saveSwitch({ seen, switch: 'make', on: true }),
  disconnectEmby: () => api.disconnectEmby({ seen }),
  forgetEmby: () => api.forgetEmby({ seen, server_id: 'old' as ServerId<'emby'> }),
  lookInDiscord: () => api.lookInDiscord({ token: key, server_id: '10000' as DiscordId }),
  runBackup: () => api.runBackup({ file: 'jellyfin' }),
  releaseBackup: () => api.releaseBackup({ attempt: 'one' }),
};

describe('every route', () => {
  beforeEach(() => {
    // Nothing ends the session, and the ones that wait for each other go on.
    for (const route of ROUTES) server.on(route, (call) => call.answer(refusal('busy'), 409));
    server.on('GET /api/session', (call) => call.answer(owner('the-token')));
  });

  it('has a function, and the check of the container has none', async () => {
    for (const send of Object.values(EACH)) await send();
    expect([...new Set(server.calls.map(({ route }) => route))].sort()).toEqual(
      ROUTES.filter((route) => route !== 'GET /health').sort(),
    );
  });

  it('gets the request token of the session with each change, and only then', async () => {
    for (const send of Object.values(EACH)) await send();
    for (const { route, token } of server.calls)
      expect([route, token]).toEqual([route, route.startsWith('GET ') ? undefined : 'the-token']);
  });

  it('gets `seen` exactly where the design says so', async () => {
    for (const send of Object.values(EACH)) await send();
    const withSeen = server.calls.filter(({ body }) =>
      JSON.stringify(body)?.includes('"seen":"seen-1"'),
    );
    expect(withSeen.map(({ route }) => route).sort()).toEqual([...SEEN_ROUTES].sort());
  });

  it('gets a `request_id` exactly where work is created, another one each time', async () => {
    for (const send of [...Object.values(EACH), ...Object.values(EACH)]) await send();
    const given = server.calls.flatMap(({ route, body }) =>
      typeof body === 'object' && body !== null && 'request_id' in body
        ? [{ route, request_id: body.request_id }]
        : [],
    );
    expect([...new Set(given.map(({ route }) => route))].sort()).toEqual(
      [
        'POST /api/group',
        'POST /api/people',
        'POST /api/people/:id/end-emby',
        'POST /api/people/:id/keep',
        'POST /api/people/:id/login/send',
        'POST /api/people/:id/make-accounts',
        'POST /api/people/:id/move',
        'POST /api/people/:id/turn-off',
        'POST /api/people/:id/turn-on',
      ].sort(),
    );
    for (const { request_id } of given) expect(request_id).toMatch(UUID);
    expect(new Set(given.map(({ request_id }) => request_id)).size).toBe(given.length);
  });
});

it('cannot be called without `seen`, with a `request_id`, or for the wrong thing', () => {
  // Never called: the type check is the test.
  const wrong = () => [
    // @ts-expect-error `seen` is missing.
    api.turnOff(id, { accounts: [account] }),
    // @ts-expect-error `seen` is missing.
    api.stopWork(work, {}),
    // @ts-expect-error `seen` is missing.
    api.saveSwitch({ switch: 'make', on: true }),
    // @ts-expect-error `seen` is missing, of one person.
    api.group({ people: [{ person_id: id }], question: 'lost_plan', answer: 'leave' }),
    // @ts-expect-error The `seen` of the work is that of its person, and never null.
    api.checkWork(work, { seen: null }),
    // @ts-expect-error The caller does not choose it.
    api.turnOff(id, { seen, accounts: [account], request_id: 'mine' }),
    // @ts-expect-error A person is no work.
    api.stopWork(id, { seen }),
    // @ts-expect-error A typed password is not one before it was read as one.
    api.login({ name: 'harbour', password: 'typed' }),
    // @ts-expect-error That question has no such answer for several people.
    api.group({ people: [{ person_id: id, seen }], question: 'many_new', answer: 'turn_off' }),
  ];
  expect(wrong).toBeTypeOf('function');
  // And for every route that the design marks: a body without it does not fit.
  type Lacks = {
    [R in SeenRoute]: RouteBodies[R] extends
      { readonly seen: Seen } | { readonly people: readonly { readonly seen: Seen }[] }
      ? never
      : R;
  }[SeenRoute];
  expectTypeOf<Lacks>().toEqualTypeOf<never>();
  expectTypeOf(api.turnOff).returns.resolves.toEqualTypeOf<TapOutcome<WorkFact>>();
  expectTypeOf(api.leave).returns.resolves.toEqualTypeOf<Outcome<PersonAnswer>>();
  expectTypeOf(typedSecret).returns.toEqualTypeOf<Secret | null>();
});

describe('a tap that creates work', () => {
  const ROUTE = 'POST /api/people/:id/turn-off';
  const tap = () => api.turnOff(id, { seen, accounts: [account] });
  const bodies = () => server.to(ROUTE).map(({ init }) => init.body);

  it('sent again after it did not reach the server is the very same request', async () => {
    server.on(ROUTE, (call) => call.fail());
    const first = await tap();
    if (first.how !== 'unreached') throw new Error('It was answered.');
    const second = await first.again();
    if (second.how !== 'unreached') throw new Error('It was answered.');
    server.on(ROUTE, (call) => call.answer(refusal('busy', { work_id: 1 }), 409));
    expect(await second.again()).toMatchObject({ how: 'refused' });
    expect(bodies()).toHaveLength(3);
    expect(new Set(bodies()).size).toBe(1);
    // Another tap is another request.
    await tap();
    expect(new Set(bodies()).size).toBe(2);
  });

  it('that is a double tap is one tap, with one outcome for both', async () => {
    const both = [tap(), tap()] as const;
    expect(both[0]).toBe(both[1]);
    expect(server.to(ROUTE)).toHaveLength(1);
    server.last(ROUTE).answer(refusal('busy', { work_id: 1 }), 409);
    expect(await both[0]).toBe(await both[1]);
    // It has ended, so the next one is another.
    void tap();
    expect(new Set(bodies()).size).toBe(2);
  });

  it('is another tap for another person, other content or another route', () => {
    void tap();
    void api.turnOff(13 as PersonId, { seen, accounts: [account] });
    void api.turnOff(id, { seen, accounts: [emby] });
    void api.turnOff(id, { seen: 'seen-2' as Seen, accounts: [account] });
    void api.turnOn(id, { seen, accounts: [account] });
    expect([server.to(ROUTE).length, server.calls.length]).toEqual([4, 6]);
  });

  it('is one tap too when it is sent again twice, or tapped anew meanwhile', async () => {
    server.on(ROUTE, (call) => call.fail());
    const first = await tap();
    if (first.how !== 'unreached') throw new Error('It was answered.');
    server.wait(ROUTE);
    const again = first.again();
    expect(first.again()).toBe(again);
    expect(tap()).toBe(again);
    expect(server.to(ROUTE)).toHaveLength(2);
    expect(new Set(bodies()).size).toBe(1);
  });

  it('is sent when the same one is under way, but another change was begun after it', () => {
    const keep = (to: 'free' | 'plan') => api.keep(id, { seen, keep: to });
    const first = keep('free');
    void keep('plan');
    const third = keep('free');
    expect(third).not.toBe(first);
    expect(server.calls.slice(1).map(({ body }) => body)).toMatchObject([
      { keep: 'free' },
      { keep: 'plan' },
      { keep: 'free' },
    ]);
    // The last one is what a double tap joins, and a change on any other route comes between too.
    expect(keep('free')).toBe(third);
    void api.stopWork(work, { seen });
    expect(keep('free')).not.toBe(third);
    const ids = server
      .to('POST /api/people/:id/keep')
      .map(({ body }) => (body as { request_id: string }).request_id);
    expect(new Set(ids).size).toBe(4);
  });

  it('is still one tap when something was only asked in between', () => {
    const first = tap();
    void api.state(null);
    void api.refresh();
    expect(tap()).toBe(first);
  });

  it('of the session before is not joined by one of the next', async () => {
    const first = tap();
    let second: Promise<unknown> | null = null;
    server.on('POST /api/login', (call) => call.answer(owner('somebody-else')));
    const { session } = client;
    // At the first moment of the next session, before the calls of the last one were told.
    session.subscribe(() => {
      const now = session.now();
      if (now.how === 'signed_in' && now.key === 2) second ??= tap();
    });
    await api.login({ name: 'other', password: key });
    expect(second).not.toBe(first);
    expect(await first).toEqual({ how: 'refused', refusal: refusal('signed_out') });
    expect(server.to(ROUTE).map(({ open }) => open)).toEqual([false, true]);
    // The end of the first did not take the second out of what is under way.
    expect(tap()).toBe(second);
    expect(server.to(ROUTE)).toHaveLength(2);
  });

  it('is still one tap when one of the session before is sent again meanwhile', async () => {
    const add = () => api.addSomeone({ name: 'joe' });
    server.on('POST /api/people', (call) => call.fail());
    const old = await add();
    if (old.how !== 'unreached') throw new Error('It was answered.');
    await nextSession();
    server.wait('POST /api/people');
    const present = add();
    expect(await old.again()).toEqual({ how: 'refused', refusal: refusal('signed_out') });
    expect(add()).toBe(present);
    expect(server.to('POST /api/people').map(({ open }) => open)).toEqual([false, true]);
  });

  it('can be sent again when something else answered in the place of the app', async () => {
    server.on(ROUTE, (call) => call.answerText('<title>Sign in</title>'));
    const first = await tap();
    expect(first).toEqual({ how: 'unreached', why: 'not_ours', again: expect.any(Function) });
    if (first.how !== 'unreached') throw new Error('It was answered.');
    await first.again();
    expect(new Set(bodies()).size).toBe(1);
    server.on(ROUTE, (call) => call.fail());
    expect(await tap()).toMatchObject({ how: 'unreached', why: 'no_answer' });
  });

  it('has nothing to send again once the server answered', async () => {
    const changed = refusal('changed', { seen: 'seen-2', account: null, is_on: null });
    server.on(ROUTE, (call) => call.answer(changed, 409));
    const outcome = await tap();
    // The present version is handed on, for a screen to show what is true now and ask again.
    expect(outcome).toEqual({ how: 'refused', refusal: changed });
    expect(server.to(ROUTE)).toHaveLength(1);
    if (outcome.how !== 'refused' || outcome.refusal.code !== 'changed') throw new Error();
    const present: Seen | null = outcome.refusal.facts.seen;
    expect(present).toBe('seen-2');
  });

  it('is not sent again for the next person at this browser', async () => {
    server.on(ROUTE, (call) => call.fail());
    const first = await tap();
    if (first.how !== 'unreached') throw new Error('It was answered.');
    await nextSession();
    expect(await first.again()).toEqual({ how: 'refused', refusal: refusal('signed_out') });
    expect(server.to(ROUTE)).toHaveLength(1);
  });

  it('has its `request_id` also on a page over plain HTTP, where `randomUUID` is missing', async () => {
    const { getRandomValues } = crypto;
    vi.stubGlobal('crypto', { getRandomValues: getRandomValues.bind(crypto) });
    try {
      void tap();
      expect(server.last(ROUTE).body).toMatchObject({ request_id: expect.stringMatching(UUID) });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('a change that creates no work', () => {
  const ROUTE = 'POST /api/work/:id/stop';
  const stop = () => api.stopWork(work, { seen });

  it('that is a double tap is one request, with one outcome for both', async () => {
    const both = [stop(), stop()] as const;
    expect(both[0]).toBe(both[1]);
    expect(server.to(ROUTE)).toHaveLength(1);
    server.last(ROUTE).fail();
    expect(await both[0]).toEqual({ how: 'unreached', why: 'no_answer' });
    // It has ended, so the next one is another.
    void stop();
    expect(server.to(ROUTE)).toHaveLength(2);
  });

  it('is another one with another `seen`, for another work, with other content or route', () => {
    void stop();
    void api.stopWork(work, { seen: 'seen-2' as Seen });
    void api.stopWork(35 as WorkId, { seen });
    void api.checkWork(work, { seen });
    expect([server.to(ROUTE).length, server.calls.length]).toEqual([3, 5]);
    void api.runBackup({ file: 'jellyfin' });
    void api.runBackup({ file: 'emby_history' });
    expect(server.calls).toHaveLength(7);
  });

  it('is not joined by one of the next session, whose own is one', async () => {
    const first = stop();
    let second: Promise<unknown> | null = null;
    const { session } = client;
    session.subscribe(() => {
      const now = session.now();
      if (now.how === 'signed_in' && now.key === 2) second ??= stop();
    });
    server.on('POST /api/login', (call) => call.answer(owner('somebody-else')));
    await api.login({ name: 'other', password: key });
    expect(second).not.toBe(first);
    expect(await first).toEqual({ how: 'refused', refusal: refusal('signed_out') });
    expect(stop()).toBe(second);
    expect(server.to(ROUTE).map(({ open }) => open)).toEqual([false, true]);
  });
});

it('joins a double tap on every route that changes something', () => {
  // `refresh`, `lookInDiscord` and `checkWork` only look, and have tests of their own.
  const others = [
    'session',
    'login',
    'logout',
    'setup',
    'setupConnect',
    'setupComplete',
    'refresh',
    'lookInDiscord',
    'checkWork',
  ];
  const changes = Object.entries(EACH).flatMap(([name, send]) => {
    const before = server.calls.length;
    if (others.includes(name)) return [];
    const first = send();
    if (server.last(server.calls.at(-1)!.route).init.method === 'GET') return [];
    expect([name, send() === first]).toEqual([name, true]);
    expect([name, server.calls.length - before]).toEqual([name, 1]);
    return [server.calls.at(-1)!.route];
  });
  const elsewhere = [
    'POST /api/login',
    'POST /api/logout',
    'POST /api/refresh',
    'POST /api/settings/discord/look',
    'POST /api/work/:id/check',
  ];
  expect(changes.sort()).toEqual(
    ROUTES.filter(
      (route) =>
        !route.startsWith('GET ') &&
        !route.startsWith('POST /api/setup/') &&
        !elsewhere.includes(route),
    ).sort(),
  );
});

it('asks for a new reading each time, also while one is under way', () => {
  // What was put right since the first began is only in the next, for which the server sees.
  expect(api.refresh()).not.toBe(api.refresh());
  expect(server.to('POST /api/refresh')).toHaveLength(2);
});

it('looks in Discord anew each time, also while a look is under way', () => {
  // A role that was made since the first began is only in the next.
  const look = () => api.lookInDiscord({ token: key, server_id: '10000' as DiscordId });
  expect(look()).not.toBe(look());
  expect(server.to('POST /api/settings/discord/look')).toHaveLength(2);
});

it('checks work anew each time, also while a check is under way', async () => {
  // A server that was repaired since the first began is only seen by the next look.
  const taps = [EACH.checkWork(), EACH.checkWork()];
  const calls = server.to('POST /api/work/:id/check');
  expect(calls).toHaveLength(2);
  const answers = [refusal('busy', { work_id: 1 }), refusal('busy', { work_id: 2 })];
  calls.forEach((call, nth) => call.answer(answers[nth], 409));
  expect(await Promise.all(taps)).toEqual(
    answers.map((each) => ({ how: 'refused', refusal: each })),
  );
});

it('reads an empty field for a key as "keep the saved one"', () => {
  expect([typedSecret(''), typedSecret(' x ')]).toEqual([null, ' x ']);
});
