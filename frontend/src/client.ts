/**
 * The interface's one connection to the server: the calls, the session, and what is read again and
 * again (decisions E and H of docs/rewrite/design/04-architecture.md). There is no other store. A
 * page makes one of these; nothing of the server is kept outside it.
 */
import type { PersonAnswer, PersonId, StateAnswer } from '../../server/http/answers.js';
import { createApi, type Api } from './api.js';
import { createWatch, isOpen, type Page, type Watch } from './poll.js';
import { createRequest, type Fetch } from './request.js';
import { createSession, type SessionNow } from './session.js';

export type WholeState = Extract<StateAnswer, { unchanged: false }>;

export interface Client {
  readonly api: Api;
  readonly session: {
    now(): SessionNow;
    subscribe(listener: () => void): () => void;
  };
  readonly state: Watch<WholeState>;
  /** The same one for the same person, so that two parts of a screen do not ask twice. */
  person(id: PersonId): Watch<PersonAnswer>;
}

export function createClient(options: { readonly fetch: Fetch; readonly page: Page }): Client {
  const { page } = options;
  const session = createSession(createRequest(options.fetch));
  const allowed = () => session.now().how === 'signed_in';
  // One for each person who was ever asked for. It stays when the session ends, because a screen can
  // hold it, but empty: nothing is left of a person then but our own ID.
  const people = new Map<PersonId, Watch<PersonAnswer>>();
  const watches = () => [state, ...people.values()];

  // DECISION: after every change everything on the screen is read again, not only the person it was
  // about. A tap on work does not name the person, and the state shows the new work too.
  const api = createApi(session, () => watches().forEach((watch) => watch.askNow()));

  const state = createWatch<WholeState>({
    page,
    allowed,
    fast: ({ work }) => work.some(isOpen),
    ask: async (last, signal) => {
      const outcome = await api.state(last?.seen ?? null, signal);
      if (outcome.how !== 'answer') return outcome;
      return { how: 'answer', answer: outcome.answer.unchanged ? null : outcome.answer };
    },
  });

  // The first to hear of another session, so that no screen is told of it while the old is there.
  let of: number | null = null;
  session.subscribe(() => {
    const now = session.now();
    const key = now.how === 'signed_in' ? now.key : null;
    if (key === of) return;
    of = key;
    for (const watch of watches()) watch.restart();
  });

  return {
    api,
    session: { now: session.now, subscribe: session.subscribe },
    state,
    person(id) {
      const known = people.get(id);
      if (known) return known;
      const watch = createWatch<PersonAnswer>({
        page,
        allowed,
        fast: ({ work }) => work.some(isOpen),
        ask: (_last, signal) => api.person(id, signal),
      });
      people.set(id, watch);
      return watch;
    },
  };
}
