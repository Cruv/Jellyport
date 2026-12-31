/**
 * Who is signed in, as far as this page knows (decision E, "Sign-in and checks", of
 * docs/rewrite/design/04-architecture.md). The request token is in here and nowhere else, and this
 * is the one place where a session ends: every call goes through `call`, and whatever was under way
 * for a session is cut when it is over.
 */
import type { RouteAnswers, SessionAnswer, SetupAnswer } from '../../server/http/answers.js';
import type { RouteCode } from '../../server/http/codes.js';
import type { UsedRoute } from './ours.js';
import {
  isChange,
  type Outcome,
  type RefusedOutcome,
  type Request,
  type Sent,
  type UnreachedOutcome,
} from './request.js';

/** What the server says with a session, without the token, which stays in here. */
export type SessionFacts = Omit<SessionAnswer, 'token' | 'signed_in'>;
/** Why somebody is not signed in any more. */
export type EndedBecause = Extract<RouteCode, 'signed_out' | 'not_admin'>;

export type SessionNow =
  /** Nothing is known yet: not asked, or the first question had no good end. */
  | { readonly how: 'asking' }
  | RefusedOutcome
  | UnreachedOutcome
  | {
      readonly how: 'signed_out';
      /** Null for the moment after a session ended, until the server was asked again. */
      readonly facts: SessionFacts | null;
      /** Null for somebody who was not signed in here before, or who signed out. */
      readonly because: EndedBecause | null;
    }
  | {
      readonly how: 'signed_in';
      readonly facts: SessionFacts;
      /** Another number for each session. As the `key` of the screens it makes them begin anew. */
      readonly key: number;
    };

/** The routes that answer before the sign-in. Each one can say that there is another session. */
export type SessionRoute = Extract<
  UsedRoute,
  'GET /api/session' | 'POST /api/login' | 'POST /api/logout' | `${string} /api/setup${string}`
>;
export type InsideRoute = Exclude<UsedRoute, SessionRoute>;

export type Session = ReturnType<typeof createSession>;

/**
 * DECISION: a call of a session that has ended is answered with the server's own `signed_out`, also
 * when it was never sent. Whatever it brought is dropped.
 */
const OVER: RefusedOutcome = { how: 'refused', refusal: { code: 'signed_out', facts: {} } };

export function createSession(request: Request) {
  let now: SessionNow = { how: 'asking' };
  let token: string | null = null;
  let key = 0;
  /** Runs as long as the present session. */
  let life = new AbortController();
  const listeners = new Set<() => void>();

  function set(next: SessionNow): void {
    now = next;
    for (const listener of [...listeners]) listener();
  }
  /** Another session, or none. Everything of the one before ends here. */
  function begin(next: SessionNow): void {
    const before = life;
    life = new AbortController();
    set(next);
    before.abort();
  }
  function end(because: EndedBecause): void {
    token = null;
    begin({ how: 'signed_out', facts: null, because });
    // The next sign-in needs the token of a visitor, and the screen what this app is.
    void look();
  }

  function adopt({ token: sent, signed_in, ...facts }: SessionAnswer, left: boolean): void {
    const known = sent === token;
    token = sent;
    if (signed_in) {
      if (known && now.how === 'signed_in') set({ ...now, facts });
      else begin({ how: 'signed_in', facts, key: ++key });
      return;
    }
    // Somebody who was signed in a moment ago and is not now did not ask for it, unless they left.
    const because =
      now.how === 'signed_out' ? now.because : now.how === 'signed_in' ? 'signed_out' : null;
    begin({ how: 'signed_out', facts, because: left ? null : because });
  }

  // --- the routes about the session ------------------------------------------------------------

  /** One after the other, so that an old answer about the session never follows a newer one. */
  let last: Promise<unknown> = Promise.resolve();
  function inTurn<T>(run: () => Promise<T>): Promise<T> {
    const mine = last.then(run);
    last = mine.catch(() => {});
    return mine;
  }
  const sessionIn = (answer: SessionAnswer | SetupAnswer): SessionAnswer =>
    'session' in answer ? answer.session : answer;

  async function ask<R extends SessionRoute>(
    route: R,
    body?: object,
  ): Promise<Outcome<RouteAnswers[R]>> {
    const outcome = await request(route, {
      token,
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (outcome.how === 'answer') {
      adopt(sessionIn(outcome.answer), route === 'POST /api/logout');
      return outcome;
    }
    if (route === 'GET /api/session') {
      // An outage says nothing about a session that is known.
      if (now.how !== 'signed_in' && now.how !== 'signed_out') set(outcome);
    } else if (
      outcome.how === 'refused' &&
      (outcome.refusal.code === 'cross_site' || outcome.refusal.code === 'signed_out')
    )
      // The session of this page is gone. The next tap has the token of the present one.
      await ask('GET /api/session');
    return outcome;
  }

  let looking: Promise<Outcome<SessionAnswer>> | null = null;
  /** Asks who is signed in. Asked twice at once, it is one question. */
  function look(): Promise<Outcome<SessionAnswer>> {
    looking ??= inTurn(() => {
      looking = null;
      return ask('GET /api/session');
    });
    return looking;
  }

  /**
   * DECISION: before a password or a key is sent, the session is asked for. A visitor's ends after
   * 30 minutes and with every restart, so whoever left the page open would be refused with
   * `cross_site` first. Nothing typed is sent twice.
   */
  const askAnew = <R extends 'POST /api/login' | 'POST /api/setup/connect'>(
    route: R,
    body: object,
  ): Promise<Outcome<RouteAnswers[R]>> =>
    inTurn(async () => {
      const first = await ask('GET /api/session');
      return first.how === 'answer' ? ask(route, body) : first;
    });

  // --- every other route -----------------------------------------------------------------------

  /** `within` is the session that the call belongs to, for one that is sent again later. */
  async function call<R extends InsideRoute>(
    route: R,
    sent: Omit<Sent, 'token'> = {},
    within: AbortSignal = life.signal,
  ): Promise<Outcome<RouteAnswers[R]>> {
    if (now.how !== 'signed_in' || within.aborted) return OVER;
    const signals = [...(sent.signals ?? []), within];
    const outcome = await request(route, { ...sent, token, signals });
    if (within.aborted) return OVER;
    if (outcome.how === 'refused') {
      const { code } = outcome.refusal;
      // The server ends the session with `not_admin` too.
      if (code === 'signed_out' || code === 'not_admin') end(code);
      // Another tab has signed in anew, so this page has the token of a session that is over.
      else if (code === 'cross_site' && isChange(route)) void look();
    }
    return outcome;
  }

  return {
    now: (): SessionNow => now,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    /** Aborted when the present session is over. */
    life: (): AbortSignal => life.signal,
    look,
    ask: <R extends SessionRoute>(route: R, body?: object) => inTurn(() => ask(route, body)),
    askAnew,
    call,
  };
}
