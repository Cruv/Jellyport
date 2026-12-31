/**
 * The addresses of the screens (decision H of docs/rewrite/design/04-architecture.md). They stand
 * after the `#`. Of the server's facts only our own ID of a person is ever in one, so that no name
 * stays in the history of the browser.
 */
import type { PersonId } from '../../server/http/answers.js';

export type Place =
  | { readonly at: 'people' | 'whose-account' | 'history' | 'setup' | 'add-someone' }
  | { readonly at: 'person'; readonly id: PersonId };

const PEOPLE: Place = { at: 'people' };
const isPersonId = (id: number): id is PersonId => Number.isSafeInteger(id) && id > 0;

/** Anything that is no address of ours is People. */
export function readPlace(hash: string): Place {
  switch (hash) {
    case '#whose-account':
      return { at: 'whose-account' };
    case '#history':
      return { at: 'history' };
    case '#setup':
      return { at: 'setup' };
    case '#add-someone':
      return { at: 'add-someone' };
  }
  const id = Number(/^#person-([1-9]\d*)$/.exec(hash)?.[1]);
  return isPersonId(id) ? { at: 'person', id } : PEOPLE;
}

export const writePlace = (place: Place): string =>
  place.at === 'person' ? `#person-${place.id}` : `#${place.at}`;
