// The addresses of the screens (task 4.1a, decision H).
import { expect, it } from 'vitest';
import type { PersonId } from '../../server/http/answers.js';
import { readPlace, writePlace, type Place } from './places.js';

const EACH: readonly (readonly [string, Place])[] = [
  ['#people', { at: 'people' }],
  ['#person-12', { at: 'person', id: 12 as PersonId }],
  ['#whose-account', { at: 'whose-account' }],
  ['#history', { at: 'history' }],
  ['#setup', { at: 'setup' }],
  ['#add-someone', { at: 'add-someone' }],
];
it.each(EACH)('%s is read and written', (hash, place) => {
  expect(readPlace(hash)).toEqual(place);
  expect(writePlace(place)).toBe(hash);
});

it.each([
  '',
  '#',
  'people',
  '#People',
  '#person',
  '#person-',
  '#person-0',
  '#person-012',
  '#person--1',
  '#person-1.5',
  '#person-1e3',
  '#person-12 ',
  '#person-12\n',
  '#person-marta',
  '#person-99999999999999999999',
  '#setup/jellyfin',
  '#constructor',
])('%j is People', (hash) => {
  expect(readPlace(hash)).toEqual({ at: 'people' });
});
