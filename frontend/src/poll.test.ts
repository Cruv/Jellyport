// Reading the state and one person again and again (task 4.1a, decisions E and H). The clock is a
// pretend one.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PersonId, Seen } from '../../server/http/answers.js';
import { createClient, type Client } from './client.js';
import type { Outcome } from './request.js';
import { createWatch, FAST_MS, isOpen } from './poll.js';
import {
  owner,
  person,
  pretendPage,
  pretendServer,
  refusal,
  state,
  visitor,
  work,
  type Call,
  type PretendServer,
} from './pretend-server.test-helper.js';

const STATE = 'GET /api/state';
const PERSON = 'GET /api/people/:id';
const id = 12 as PersonId;
const seen = 'seen-1' as Seen;
const nothing = { value: null, trouble: null, old_since: null };

let server: PretendServer;
let page: ReturnType<typeof pretendPage>;
let client: Client;
const leave: (() => void)[] = [];
const watchState = () => leave.push(client.state.subscribe(() => {}));
const watchPerson = () => leave.push(client.person(id).subscribe(() => {}));
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
/** Answers the request that waits, and lets it arrive. */
async function answer(route: string, body: unknown, status?: number) {
  server.last(route).answer(body, status);
  await pass(0);
}
/** Asked for the n-th time exactly this much later. */
async function askedAfter(ms: number, route = STATE) {
  const before = server.to(route).length;
  await pass(ms - 1);
  expect(server.to(route)).toHaveLength(before);
  await pass(1);
  expect(server.to(route)).toHaveLength(before + 1);
}

beforeEach(async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  server = pretendServer();
  page = pretendPage();
  client = createClient({ fetch: server.fetch, page: page.page });
  server.on('GET /api/session', (call) => call.answer(owner('t')));
  await client.api.session();
});
afterEach(async () => {
  for (const stop of leave.splice(0)) stop();
  await pass(0);
  expect(page.listeners.size).toBe(0);
  // A change that a test left open has its own limit.
  await pass(90_000);
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});

describe('how often', () => {
  it.each([
    ['nothing', [], 20_000],
    ['work that waits for its turn', [work('waiting')], 3_000],
    ['work that waits for Discord', [work('waiting', 'discord')], 3_000],
    ['running work', [work('held'), work('running')], 3_000],
    ['work that is being checked', [work('checking')], 3_000],
    ['held work', [work('held')], 20_000],
    ['a last copy that waits for its file', [work('waiting', 'next_emby_file')], 20_000],
  ])('with %s', async (_what, open, ms) => {
    watchState();
    await answer(STATE, state('one', { work: open }));
    await askedAfter(ms);
  });

  it('counts neither what is done nor what stopped as open', () => {
    const open = (state: 'done' | 'stopped') => isOpen({ state, waits_for: null });
    expect([open('done'), open('stopped')]).toEqual([false, false]);
  });

  it('changes with what is read, also when an answer says that nothing changed', async () => {
    watchState();
    await answer(STATE, state('one', { work: [work('running')] }));
    await askedAfter(3_000);
    await answer(STATE, { unchanged: true, seen: 'one' });
    await askedAfter(3_000);
    await answer(STATE, state('two'));
    await askedAfter(20_000);
  });

  it('has a pause in it when the server says both that somebody is signed in and not', async () => {
    const before = server.calls.length;
    server.on(STATE, (call) => {
      // It stops answering at some time, so that this test fails without the pause and does not hang.
      if (server.calls.length - before < 500) call.answer(refusal('signed_out'), 401);
    });
    watchState();
    // One round at once: the state, who is signed in, the state.
    await pass(FAST_MS - 1);
    expect(server.calls.slice(before).map(({ route }) => route)).toEqual([
      STATE,
      'GET /api/session',
      STATE,
    ]);
    await pass(1);
    expect(server.calls.length - before).toBe(5);
    await pass(60_000 - FAST_MS);
    expect(server.calls.length - before).toBeLessThanOrEqual(45);
    expect(server.calls.length - before).toBeGreaterThan(20);
  });

  describe('in that pause', () => {
    const SESSION = 'GET /api/session';
    /** The server ends the session, for the n-th time. */
    async function ends() {
      void client.api.matches();
      await answer('GET /api/matches', refusal('signed_out'), 401);
    }
    // The first end is followed by a question at once, and the second by the pause.
    beforeEach(async () => {
      await ends();
      expect(client.session.now().how).toBe('signed_in');
      await ends();
      expect(client.session.now().how).toBe('signed_out');
      await pass(1_000);
    });

    it('nothing more is asked by itself once somebody asked', async () => {
      server.on(SESSION, (call) => call.answer(visitor('v')));
      await client.api.session();
      const before = server.calls.length;
      await pass(60_000);
      expect(server.calls).toHaveLength(before);
    });

    it('another end of a session begins the pause anew', async () => {
      server.on('GET /api/setup', (call) =>
        call.answer({ session: owner('t-2'), url: null, templates: [] }),
      );
      await client.api.setup();
      expect(client.session.now().how).toBe('signed_in');
      await pass(1_000);
      await ends();
      await askedAfter(FAST_MS, SESSION);
    });
  });

  it('never has two requests of a kind at once, however long one takes', async () => {
    watchState();
    watchState();
    expect(server.to(STATE)).toHaveLength(1);
    await pass(19_999);
    expect(server.to(STATE)).toHaveLength(1);
  });
});

describe('what is read', () => {
  it('sends what it has, and keeps it while it is unchanged', async () => {
    const told = vi.fn();
    leave.push(client.state.subscribe(told));
    expect(server.last(STATE).path).toBe('/api/state');
    await answer(STATE, state('one'));
    const first = client.state.now();
    expect(first).toEqual({ value: state('one'), trouble: null, old_since: null });
    await pass(20_000);
    expect(server.last(STATE).path).toBe('/api/state?seen=one');
    await answer(STATE, { unchanged: true, seen: 'one' });
    expect(client.state.now()).toBe(first);
    expect(told).toHaveBeenCalledTimes(1);
  });

  it('is kept when the server is not reached, with the time since when it is old', async () => {
    watchState();
    await answer(STATE, state('one', { work: [work('running')] }));
    await pass(3_000);
    await answer(STATE, { unchanged: true, seen: 'one' });
    const good = Date.now();
    await pass(3_000);
    server.last(STATE).fail();
    await pass(0);
    const old = { trouble: { how: 'unreached', why: 'no_answer' }, old_since: good };
    expect(client.state.now()).toMatchObject({ value: { seen: 'one' }, ...old });
    // Slowly now, although work is open, and still from the last good answer.
    await askedAfter(20_000);
    server.last(STATE).fail();
    await askedAfter(20_000);
    expect(client.state.now()).toMatchObject(old);
    await answer(STATE, { unchanged: true, seen: 'one' });
    expect(client.state.now()).toMatchObject({ trouble: null, old_since: null });
    await askedAfter(3_000);
  });

  it('is kept with the refusal, when Jellyfin does not answer the server', async () => {
    watchState();
    await answer(STATE, state('one'));
    const good = Date.now();
    await pass(20_000);
    const away = refusal('media_offline', { server: 'jellyfin' });
    await answer(STATE, away, 502);
    expect(client.state.now()).toMatchObject({
      value: { seen: 'one' },
      trouble: { how: 'refused', refusal: away },
      old_since: good,
    });
    await askedAfter(20_000);
  });

  it('has no time to name when nothing was ever read', async () => {
    watchState();
    server.last(STATE).fail();
    await pass(0);
    expect(client.state.now()).toEqual({
      ...nothing,
      trouble: { how: 'unreached', why: 'no_answer' },
    });
  });

  it('is read on after an answer with something else where a list should be', async () => {
    watchState();
    watchPerson();
    await answer(STATE, state('one'));
    await answer(PERSON, person('Marta'));
    const good = Date.now();
    await pass(20_000);
    await answer(STATE, state('two', { work: null }));
    // The fields of a person are only looked for, so this one is found by reading it.
    await answer(PERSON, person('Other', { work: [null] }));
    const old = { trouble: { how: 'unreached', why: 'not_ours' }, old_since: good };
    expect(client.state.now()).toEqual({ value: state('one'), ...old });
    expect(client.person(id).now()).toEqual({ value: person('Marta'), ...old });
    await askedAfter(20_000);
    expect(server.to(PERSON)).toHaveLength(3);
    await answer(STATE, state('three'));
    expect(client.state.now()).toEqual({ value: state('three'), trouble: null, old_since: null });
  });

  it('is read on when the question itself fails', async () => {
    const ask = vi.fn(async (): Promise<Outcome<string>> => {
      throw new Error('a fault of ours');
    });
    const watch = createWatch<string>({
      page: page.page,
      allowed: () => true,
      fast: () => true,
      ask,
    });
    leave.push(watch.subscribe(() => {}));
    await pass(0);
    expect(watch.now().trouble).toEqual({ how: 'unreached', why: 'not_ours' });
    await pass(20_000);
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it('is told to everybody and read on, also when one who listens throws', async () => {
    const thrown: (() => void)[] = [];
    vi.stubGlobal('queueMicrotask', (run: () => void) => thrown.push(run));
    try {
      const told = vi.fn();
      const stop = client.state.subscribe(() => {
        throw new Error('a screen');
      });
      leave.push(client.state.subscribe(told));
      await answer(STATE, state('one'));
      expect(told).toHaveBeenCalledTimes(1);
      // The error is not lost: it is thrown by itself, as any other of a screen.
      expect(thrown).toHaveLength(1);
      expect(thrown[0]).toThrow('a screen');
      // What is shown is right, and it is read again as ever.
      expect(client.state.now()).toEqual({ value: state('one'), trouble: null, old_since: null });
      await askedAfter(20_000);
      stop();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('is dropped when nobody looks any more, and nothing more is asked', async () => {
    watchState();
    await answer(STATE, state('one'));
    leave.pop()!();
    expect(client.state.now()).toEqual(nothing);
    await pass(60_000);
    expect(server.to(STATE)).toHaveLength(1);
    // Nobody waits for an answer that is under way either.
    watchState();
    leave.pop()!();
    expect(server.last(STATE).open).toBe(false);
    await answer(STATE, state('late'));
    expect(client.state.now()).toEqual(nothing);
  });
});

describe('a hidden page', () => {
  it('asks nothing, and once at the moment when it is shown', async () => {
    watchState();
    watchPerson();
    await answer(STATE, state('one', { work: [work('running')] }));
    await answer(PERSON, person('Marta'));
    page.turn('hidden');
    const before = server.calls.length;
    await pass(3_600_000);
    expect(server.calls).toHaveLength(before);
    // Not even after a change that was still under way.
    void client.api.leave(id, { seen, question: 'lost_plan' });
    await answer('POST /api/people/:id/leave', person('Marta'));
    expect(server.calls).toHaveLength(before + 1);
    page.turn('shown');
    expect(server.calls.slice(before + 1).map(({ route }) => route)).toEqual([STATE, PERSON]);
    await answer(STATE, state('two'));
    await askedAfter(20_000);
  });

  it('takes the answer that was under way, and asks nothing after it', async () => {
    watchState();
    page.turn('hidden');
    await answer(STATE, state('one', { work: [work('running')] }));
    expect(client.state.now().value).toMatchObject({ seen: 'one' });
    await pass(60_000);
    expect(server.to(STATE)).toHaveLength(1);
  });

  it('that was opened in the background asks when it is first shown', async () => {
    page.turn('hidden');
    watchState();
    await pass(60_000);
    expect(server.to(STATE)).toHaveLength(0);
    page.turn('shown');
    expect(server.to(STATE)).toHaveLength(1);
  });
});

describe('a late answer', () => {
  it('is dropped when a newer one was there before it', async () => {
    watchState();
    const early = server.last(STATE);
    client.state.askNow();
    expect(early.open).toBe(false);
    await answer(STATE, state('newer'));
    early.answer(state('older'));
    await pass(0);
    expect(client.state.now().value).toMatchObject({ seen: 'newer' });
    await askedAfter(20_000);
  });

  it('is dropped by the watch itself, however the request takes being cut', async () => {
    const answers: ((outcome: Outcome<string>) => void)[] = [];
    const watch = createWatch<string>({
      page: page.page,
      allowed: () => true,
      fast: () => false,
      ask: () => new Promise((resolve) => answers.push(resolve)),
    });
    leave.push(watch.subscribe(() => {}));
    watch.askNow();
    answers[1]!({ how: 'answer', answer: 'newer' });
    await pass(0);
    answers[0]!({ how: 'answer', answer: 'older' });
    await pass(0);
    expect(watch.now().value).toBe('newer');
    // Nor does it bring another request of its own.
    await pass(20_000);
    expect(answers).toHaveLength(3);
  });

  it('is dropped after the end of the session, and nothing more is asked', async () => {
    watchState();
    watchPerson();
    server.on('GET /api/session', (call) => call.answer(visitor('v')));
    void client.api.matches();
    await answer('GET /api/matches', refusal('signed_out'), 401);
    await answer(STATE, state('late', { people: ['Marta'] }));
    await answer(PERSON, person('Marta'));
    expect(client.state.now()).toEqual(nothing);
    expect(client.person(id).now()).toEqual(nothing);
    await pass(60_000);
    expect([server.to(STATE).length, server.to(PERSON).length]).toEqual([1, 1]);
  });

  it('of the last session is not shown to the next, whose screens are read anew', async () => {
    watchState();
    const early = server.last(STATE);
    server.on('POST /api/login', (call) => call.answer(owner('next')));
    await client.api.login({ name: 'other', password: '' as never });
    expect(server.to(STATE)).toHaveLength(2);
    expect(server.last(STATE).path).toBe('/api/state');
    early.answer(state('of the last one'));
    await pass(0);
    expect(client.state.now()).toEqual(nothing);
    await answer(STATE, state('mine'));
    expect(client.state.now().value).toMatchObject({ seen: 'mine' });
  });
});

describe('one person', () => {
  it('is read while their page is open, at their own pace', async () => {
    watchPerson();
    expect(server.last(PERSON).path).toBe('/api/people/12');
    await answer(PERSON, person('Marta', { work: [work('done'), work('running')] }));
    await askedAfter(3_000, PERSON);
    await answer(PERSON, person('Marta', { work: [work('done')] }));
    await askedAfter(20_000, PERSON);
    expect(client.person(id)).toBe(client.person(id));
  });

  it.each<[string, (call: Call) => void]>([
    ['done', (call) => call.answer(person('Marta'))],
    ['refused', (call) => call.answer(refusal('changed', { seen: 'x' }), 409)],
    ['without an answer', (call) => call.fail()],
  ])('is read again at once after a change that is %s', async (_how, end) => {
    watchPerson();
    watchState();
    await answer(PERSON, person('Marta'));
    await pass(1_000);
    void client.api.notTheirs(id, { seen, account: 5 as never });
    expect(server.to(PERSON)).toHaveLength(1);
    end(server.last('POST /api/people/:id/not-theirs'));
    await pass(0);
    expect(server.to(PERSON)).toHaveLength(2);
    expect(server.to(STATE)).toHaveLength(2);
    // The one of the state that was under way is from before the change.
    expect(server.to(STATE).filter((call) => call.open)).toHaveLength(1);
  });

  it('that does not exist any more is not shown', async () => {
    watchPerson();
    await answer(PERSON, person('Marta'));
    await pass(20_000);
    await answer(PERSON, refusal('not_found'), 404);
    expect(client.person(id).now()).toEqual({
      ...nothing,
      trouble: { how: 'refused', refusal: refusal('not_found') },
    });
  });
});
