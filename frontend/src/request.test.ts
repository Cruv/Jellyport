// One request, and the three ways in which it can end (task 4.1a, decision E).
import { afterEach, beforeEach, expect, expectTypeOf, it, vi } from 'vitest';
import type { Refusal, Seen, StateAnswer } from '../../server/http/answers.js';
import { ROUTE_CODES, SHARED_CODES, WORK_CODES, type RouteCode } from '../../server/http/codes.js';
import {
  pretendServer,
  refusal,
  state,
  visitor,
  type PretendServer,
} from './pretend-server.test-helper.js';
import { createRequest, type Outcome, type Request } from './request.js';

let server: PretendServer;
let request: Request;
beforeEach(() => {
  vi.useFakeTimers();
  server = pretendServer();
  request = createRequest(server.fetch);
});
afterEach(() => {
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});

it('hands on the answer, with the type of its route', async () => {
  const asked = request('GET /api/state');
  expectTypeOf(asked).resolves.toEqualTypeOf<Outcome<StateAnswer>>();
  server.last('GET /api/state').answer(state('one'));
  expect(await asked).toEqual({ how: 'answer', answer: state('one') });
});

it('hands on every refusal of the list with its facts, and says which code has which', async () => {
  for (const code of [...ROUTE_CODES, ...SHARED_CODES]) {
    const asked = request('GET /api/matches');
    server.last('GET /api/matches').answer(refusal(code, { server: 'emby' }), 409);
    expect(await asked).toEqual({
      how: 'refused',
      refusal: { code, facts: { server: 'emby' } },
    });
  }
  // A table of sentences over the codes of a refusal cannot miss one, and can have no other.
  type Refused = Extract<Outcome<unknown>, { how: 'refused' }>['refusal'];
  expectTypeOf<Refused>().toEqualTypeOf<Refusal<RouteCode>>();
  expectTypeOf<Refused['code']>().toEqualTypeOf<RouteCode>();
  expectTypeOf<
    Extract<Refused, { code: 'changed' }>['facts']['seen']
  >().toEqualTypeOf<Seen | null>();
});

it.each([
  ['a page', 200, '<!doctype html><title>Sign in</title>'],
  ['nothing', 200, ''],
  ['JSON of somebody else', 200, '{"status":"ok"}'],
  ['a list', 200, '[]'],
  ['null', 200, 'null'],
  ['a state with only half of it', 200, '{"unchanged":false,"seen":"x"}'],
  ['a refusal that says it went well', 200, '{"code":"changed","facts":{}}'],
  ['an answer that says it went wrong', 500, JSON.stringify(state('one'))],
  ['the page of a proxy', 502, '<h1>Bad gateway</h1>'],
  ['a code that no route has', 409, JSON.stringify(refusal(WORK_CODES[0]))],
  ['a code of somebody else', 401, '{"code":"login_required","facts":{}}'],
  ['a code without facts', 401, '{"code":"signed_out"}'],
  ['a code with facts that are none', 409, '{"code":"changed","facts":null}'],
  ['a code with a list of facts', 409, '{"code":"changed","facts":[]}'],
  ['a code with a sentence for facts', 409, '{"code":"changed","facts":"seen"}'],
  ['a redirect, of which a browser says nothing', 0, ''],
  ['a redirect', 302, ''],
  ['a redirect that looks like a refusal', 302, JSON.stringify(refusal('signed_out'))],
  ['no content', 204, ''],
  ['a state without a list of people', 200, JSON.stringify(state('one', { people: {} }))],
  ['a state without a list of questions', 200, JSON.stringify(state('one', { needs: 'none' }))],
  ['a state without a list of work', 200, JSON.stringify(state('one', { work: null }))],
])('does not take for ours: %s', async (_what, status, text) => {
  const asked = request('GET /api/state');
  server.last('GET /api/state').answerText(text, status);
  expect(await asked).toEqual({ how: 'unreached', why: 'not_ours' });
});

it('looks for the fields of the route that was asked', async () => {
  const { token: _token, ...without } = visitor('t');
  for (const body of [{ status: 'ok' }, state('one'), without]) {
    const asked = request('GET /api/session');
    server.last('GET /api/session').answer(body);
    expect(await asked).toEqual({ how: 'unreached', why: 'not_ours' });
  }
});

it('says nothing but that it did not reach the server, and never the text of an error', async () => {
  const asked = request('GET /api/state');
  server.last('GET /api/state').fail();
  expect(await asked).toEqual({ how: 'unreached', why: 'no_answer' });
});

it.each([
  ['GET /api/state', 20_000],
  ['GET /api/setup', 90_000],
  ['POST /api/refresh', 90_000],
] as const)('gives up on %s after %i ms, also when the connection hangs on', async (route, ms) => {
  const end = vi.fn();
  void request(route).then(end);
  await vi.advanceTimersByTimeAsync(ms - 1);
  expect(end).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(end).toHaveBeenCalledWith({ how: 'unreached', why: 'no_answer' });
  expect(server.last(route).init.signal.aborted).toBe(true);
});

it('gives up when the answer begins and does not end', async () => {
  const asked = createRequest(async () => ({ status: 200, text: () => new Promise(() => {}) }))(
    'GET /api/state',
  );
  await vi.advanceTimersByTimeAsync(20_000);
  expect(await asked).toEqual({ how: 'unreached', why: 'no_answer' });
});

it('ends when it is told to, and is not sent when it was told before', async () => {
  const stop = new AbortController();
  const asked = request('GET /api/state', { signals: [undefined, stop.signal] });
  stop.abort();
  expect(await asked).toEqual({ how: 'unreached', why: 'no_answer' });
  expect(server.last('GET /api/state').init.signal.aborted).toBe(true);
  expect(await request('GET /api/state', { signals: [stop.signal] })).toEqual({
    how: 'unreached',
    why: 'no_answer',
  });
  expect(server.calls).toHaveLength(1);
});

it('sends the token with a change and never with a question', async () => {
  for (const route of ['GET /api/session', 'POST /api/logout'] as const) {
    const asked = request(route, { token: 'the-token' });
    server.last(route).answer(visitor('t'));
    await asked;
  }
  expect(server.calls.map(({ token }) => token)).toEqual([undefined, 'the-token']);
});

it('writes the address and the body as the server reads them', async () => {
  void request('GET /api/state', { query: { seen: null } });
  void request('GET /api/history', { query: { before: 7, person: null, find: 'a&b=c ü' } });
  void request('POST /api/people/:id/leave', { id: 12, body: '{"seen":"x"}' });
  void request('POST /api/refresh');
  expect(server.calls.map(({ path }) => path)).toEqual([
    '/api/state',
    '/api/history?before=7&find=a%26b%3Dc%20%C3%BC',
    '/api/people/12/leave',
    '/api/refresh',
  ]);
  expect(server.calls.map(({ init }) => [init.method, init.headers, init.body])).toEqual([
    ['GET', {}, null],
    ['GET', {}, null],
    ['POST', { 'content-type': 'application/json' }, '{"seen":"x"}'],
    ['POST', {}, null],
  ]);
  for (const { init } of server.calls)
    expect(init).toMatchObject({
      cache: 'no-store',
      credentials: 'same-origin',
      redirect: 'manual',
    });
  await vi.advanceTimersByTimeAsync(90_000);
});
