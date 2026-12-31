/**
 * One request to the server, and the three ways in which it can end (decision E of
 * docs/rewrite/design/04-architecture.md). Nothing is sent a second time from here, nothing is kept,
 * and no text of an error goes on.
 *
 * This file and everything it imports uses nothing of the browser that Node does not have, so that
 * a test can run it against the real app.
 */
import type { Refusal, RouteAnswers } from '../../server/http/answers.js';
import type { RouteCode } from '../../server/http/codes.js';
import { isAnswer, isRefusal, type UsedRoute } from './ours.js';

/** The server said no, with one of its codes. */
export interface RefusedOutcome {
  readonly how: 'refused';
  readonly refusal: Refusal<RouteCode>;
}
/** There is no answer of Jellyport's. A change can have been done all the same. */
export interface UnreachedOutcome {
  readonly how: 'unreached';
  /**
   * `no_answer`: nothing came back, or not in time. `not_ours`: something answered that is not this
   * app as this page knows it, such as the sign-in of a proxy in front of it, or a newer version.
   */
  readonly why: 'no_answer' | 'not_ours';
}
export const NO_ANSWER: UnreachedOutcome = { how: 'unreached', why: 'no_answer' };
export const NOT_OURS: UnreachedOutcome = { how: 'unreached', why: 'not_ours' };
export type Outcome<T> =
  { readonly how: 'answer'; readonly answer: T } | RefusedOutcome | UnreachedOutcome;

/** What is used of `fetch`. */
export type Fetch = (
  path: string,
  init: {
    readonly method: string;
    readonly headers: Record<string, string>;
    readonly body: string | null;
    readonly signal: AbortSignal;
    readonly cache: 'no-store';
    readonly credentials: 'same-origin';
    readonly redirect: 'manual';
  },
) => Promise<{ readonly status: number; text(): Promise<string> }>;

export interface Sent {
  /** For `:id`. */
  readonly id?: number;
  /** What stands after the `?`; null is left out. */
  readonly query?: Readonly<Record<string, string | number | null>>;
  /** JSON. */
  readonly body?: string;
  /** The request token. It goes with a change and never with a GET. */
  readonly token?: string | null;
  /** Any of them ends the request, which is `unreached` then. */
  readonly signals?: readonly (AbortSignal | undefined)[];
}

/**
 * How long an answer may take. The server itself waits up to 60 seconds for others before it answers
 * a change or the first setup, and lets go of a silent connection after 75.
 */
const READ_MS = 20_000;
const CHANGE_MS = 90_000;

export const isChange = (route: UsedRoute): boolean => !route.startsWith('GET ');

function addressOf(route: UsedRoute, { id, query = {} }: Sent): string {
  const path = route.slice(route.indexOf(' ') + 1).replace(':id', String(id));
  const asked = Object.entries(query).flatMap(([name, value]) =>
    value === null ? [] : [`${name}=${encodeURIComponent(value)}`],
  );
  return asked.length ? `${path}?${asked.join('&')}` : path;
}

/** Null for what is no JSON: no answer of ours is null. */
function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export type Request = <R extends UsedRoute>(
  route: R,
  sent?: Sent,
) => Promise<Outcome<RouteAnswers[R]>>;

export const createRequest =
  (fetch: Fetch): Request =>
  async (route, sent = {}) => {
    const change = isChange(route);
    const headers: Record<string, string> = {};
    if (sent.body !== undefined) headers['content-type'] = 'application/json';
    if (change && sent.token) headers['x-csrf-token'] = sent.token;

    const cut = new AbortController();
    const stop = () => cut.abort();
    const signals = (sent.signals ?? []).filter((signal) => signal !== undefined);
    if (signals.some((signal) => signal.aborted)) return NO_ANSWER;
    const timer = setTimeout(stop, change || route === 'GET /api/setup' ? CHANGE_MS : READ_MS);
    for (const signal of signals) signal.addEventListener('abort', stop);
    // A connection can hang although it was told to end, so nobody waits for that.
    const given_up = new Promise<null>((resolve) =>
      cut.signal.addEventListener('abort', () => resolve(null)),
    );
    const read = async () => {
      const response = await fetch(addressOf(route, sent), {
        method: route.slice(0, route.indexOf(' ')),
        headers,
        body: sent.body ?? null,
        signal: cut.signal,
        cache: 'no-store',
        credentials: 'same-origin',
        // No route of ours sends anybody elsewhere, but a sign-in page before the app does. Nobody
        // goes there. The browser says only that there was a redirect, with the status 0.
        redirect: 'manual',
      });
      return { status: response.status, text: await response.text() };
    };
    try {
      const got = await Promise.race([read().catch(() => null), given_up]);
      if (!got) return NO_ANSWER;
      const { status } = got;
      const body = parsed(got.text);
      if (status >= 200 && status < 300 && isAnswer(route, body))
        return { how: 'answer', answer: body };
      if (status >= 400 && isRefusal(body)) return { how: 'refused', refusal: body };
      return NOT_OURS;
    } finally {
      clearTimeout(timer);
      for (const signal of signals) signal.removeEventListener('abort', stop);
    }
  };
