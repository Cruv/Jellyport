/**
 * For tests: a server that answers when the test says so, and a page that the test hides and shows.
 * A request that was cut stays open here, as with a connection that hangs, so a late answer comes.
 */
import type { SessionAnswer } from '../../server/http/answers.js';
import type { Page } from './poll.js';
import type { Fetch } from './request.js';

type Init = Parameters<Fetch>[1];
export interface Call {
  /** As the design writes it, with `:id`. */
  readonly route: string;
  readonly path: string;
  readonly init: Init;
  readonly token: string | undefined;
  readonly body: unknown;
  /** Neither answered nor cut. */
  readonly open: boolean;
  answer(body: unknown, status?: number): void;
  answerText(text: string, status?: number): void;
  /** No connection. The error has a text that must not go anywhere. */
  fail(): void;
}
type Rule = (call: Call) => void;

export function pretendServer() {
  const calls: Call[] = [];
  const rules = new Map<string, Rule>();
  const fetch: Fetch = (path, init) =>
    new Promise((resolve, reject) => {
      let done = false;
      const answerText = (text: string, status = 200) => {
        done = true;
        resolve({ ok: status >= 200 && status < 300, text: async () => text });
      };
      const call: Call = {
        route: `${init.method} ${path.replace(/\?.*$/, '').replace(/\/\d+(?=\/|$)/, '/:id')}`,
        path,
        init,
        token: init.headers['x-csrf-token'],
        body: init.body === null ? null : JSON.parse(init.body),
        get open() {
          return !done && !init.signal.aborted;
        },
        answer: (body, status) => answerText(JSON.stringify(body), status),
        answerText,
        fail() {
          done = true;
          reject(new TypeError('fetch failed: secret-host.example.test'));
        },
      };
      calls.push(call);
      rules.get(call.route)?.(call);
    });
  const to = (route: string) => calls.filter((call) => call.route === route);
  return {
    fetch,
    calls,
    to,
    /** The latest request to this route. */
    last(route: string): Call {
      const found = to(route).at(-1);
      if (!found) throw new Error('Not asked: ' + route);
      return found;
    },
    /** What happens to every request to this route from now on. Without it a request waits. */
    on: (route: string, rule: Rule) => void rules.set(route, rule),
    wait: (route: string) => void rules.delete(route),
  };
}
export type PretendServer = ReturnType<typeof pretendServer>;

export function pretendPage() {
  const listeners = new Set<() => void>();
  let hidden = false;
  const page: Page = {
    hidden: () => hidden,
    onTurn(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
  return {
    page,
    listeners,
    turn(to: 'hidden' | 'shown') {
      hidden = to === 'hidden';
      for (const listener of [...listeners]) listener();
    },
  };
}

export const visitor = (token: string): SessionAnswer => ({
  signed_in: false,
  token,
  demo: false,
  setup: 'done',
  carried: null,
  build_revision: null,
});
export const owner = (token: string): SessionAnswer => ({
  ...visitor(token),
  signed_in: true,
  build_revision: 'a'.repeat(40),
});
export const refusal = (code: string, facts: object = {}) => ({ code, facts });
export const work = (state: string, waits_for: string | null = null) => ({ state, waits_for });
export const state = (seen: string, given: object = {}) => ({
  unchanged: false,
  seen,
  people: [],
  needs: [],
  work: [],
  services: {},
  backups: {},
  ...given,
});
export const person = (name: string, given: object = {}) => ({
  person: { name },
  slots: {},
  history: [],
  work: [],
  needs: [],
  next: [],
  by_hand: [],
  ...given,
});
