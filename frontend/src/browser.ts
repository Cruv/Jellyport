/**
 * The client in a browser, and the hooks with which a screen reads from it (decision H of
 * docs/rewrite/design/04-architecture.md). Only this file touches the page and its address.
 */
import { useMemo, useSyncExternalStore } from 'react';
import type { PersonAnswer, PersonId } from '../../server/http/answers.js';
import { createClient, type Client, type WholeState } from './client.js';
import { readPlace, writePlace, type Place } from './places.js';
import type { Page, Watched } from './poll.js';
import type { SessionNow } from './session.js';

const page: Page = {
  hidden: () => document.visibilityState === 'hidden',
  onTurn(listener) {
    document.addEventListener('visibilitychange', listener);
    return () => document.removeEventListener('visibilitychange', listener);
  },
};

/** One for the page, made where the app starts. The first question is `api.session()`. */
export const browserClient = (): Client =>
  createClient({ fetch: (path, init) => fetch(path, init), page });

export const useSession = ({ session }: Client): SessionNow =>
  useSyncExternalStore(session.subscribe, session.now);

/** The state, read again and again while a part of the screen uses it. */
export const useAppState = ({ state }: Client): Watched<WholeState> =>
  useSyncExternalStore(state.subscribe, state.now);

/** One person, read again and again while their page is open. */
export function usePerson(client: Client, id: PersonId): Watched<PersonAnswer> {
  const person = client.person(id);
  return useSyncExternalStore(person.subscribe, person.now);
}

const onAddress = (listener: () => void) => {
  window.addEventListener('hashchange', listener);
  return () => window.removeEventListener('hashchange', listener);
};
const address = () => window.location.hash;

export function usePlace(): Place {
  const hash = useSyncExternalStore(onAddress, address);
  return useMemo(() => readPlace(hash), [hash]);
}

/** Opens a screen. The way back in the browser leads to the one before. */
export function goTo(place: Place): void {
  window.location.hash = writePlace(place);
}
