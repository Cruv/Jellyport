// @vitest-environment jsdom
// The hooks in a page, and that nothing of the server is written anywhere in it (task 4.1a).
import { StrictMode, type ReactNode } from 'react';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AccountId, PersonId, Seen } from '../../server/http/answers.js';
import { browserClient, goTo, useAppState, usePerson, usePlace, useSession } from './browser.js';
import type { Client } from './client.js';
import {
  owner,
  person,
  pretendServer,
  refusal,
  state,
  visitor,
  type PretendServer,
} from './pretend-server.test-helper.js';

const id = 12 as PersonId;
const seen = 'seen-1' as Seen;
const account = 5 as AccountId<'jellyfin'>;
const wrapper = ({ children }: { children: ReactNode }) => <StrictMode>{children}</StrictMode>;

let server: PretendServer;
let client: Client;
let visibility: 'hidden' | 'visible';
const arrive = () => act(async () => void (await vi.advanceTimersByTimeAsync(0)));
beforeEach(async () => {
  vi.useFakeTimers();
  server = pretendServer();
  vi.stubGlobal('fetch', server.fetch);
  visibility = 'visible';
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  client = browserClient();
  server.on('GET /api/session', (call) => call.answer(owner('the-token')));
  await client.api.session();
});
afterEach(async () => {
  cleanup();
  await vi.advanceTimersByTimeAsync(0);
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.location.hash = '';
});
function turn(to: typeof visibility) {
  visibility = to;
  act(() => void document.dispatchEvent(new Event('visibilitychange')));
}

it('shows what is read, asks once for two parts of a screen, and stops with the last', async () => {
  const one = renderHook(() => useAppState(client), { wrapper });
  const two = renderHook(() => useAppState(client));
  expect(server.to('GET /api/state').filter((call) => call.open)).toHaveLength(1);
  server.last('GET /api/state').answer(state('one'));
  await arrive();
  expect(one.result.current.value).toMatchObject({ seen: 'one' });
  expect(two.result.current).toBe(one.result.current);
  one.unmount();
  expect(vi.getTimerCount()).toBe(1);
  two.unmount();
  expect(vi.getTimerCount()).toBe(0);
});

it('hears from the browser that the page is hidden and shown', async () => {
  renderHook(() => useAppState(client));
  server.last('GET /api/state').answer(state('one'));
  await arrive();
  turn('hidden');
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(server.to('GET /api/state')).toHaveLength(1);
  turn('visible');
  expect(server.to('GET /api/state')).toHaveLength(2);
});

it('reads another person when the page is about another, and drops the one before', async () => {
  const shown = renderHook(({ of }: { of: PersonId }) => usePerson(client, of), {
    initialProps: { of: id },
  });
  server.last('GET /api/people/:id').answer(person('Marta'));
  await arrive();
  expect(shown.result.current.value?.person.name).toBe('Marta');
  shown.rerender({ of: 13 as PersonId });
  expect(shown.result.current.value).toBeNull();
  expect(server.last('GET /api/people/:id').path).toBe('/api/people/13');
  expect(client.person(id).now().value).toBeNull();
});

it('goes to a screen and hears of the way back', async () => {
  const { result } = renderHook(() => usePlace());
  expect(result.current).toEqual({ at: 'people' });
  act(() => {
    goTo({ at: 'person', id });
    window.dispatchEvent(new Event('hashchange'));
  });
  expect(window.location.hash).toBe('#person-12');
  expect(result.current).toEqual({ at: 'person', id });
  const before = result.current;
  act(() => void window.dispatchEvent(new Event('hashchange')));
  expect(result.current).toBe(before);
});

it('writes nothing of the server into the browser, and has nothing left after the end', async () => {
  const write = vi.spyOn(Storage.prototype, 'setItem');
  const cookie = vi.spyOn(document, 'cookie', 'set');
  const before = [document.title, window.location.href, window.history.length];
  const session = renderHook(() => useSession(client));
  const all = renderHook(() => useAppState(client));
  const one = renderHook(() => usePerson(client, id));
  server.last('GET /api/state').answer(state('one', { people: [{ name: 'Marta' }] }));
  server.last('GET /api/people/:id').answer(person('Marta'));
  await arrive();
  const asked = client.api.showLogin(id, { seen, account });
  server.last('POST /api/people/:id/login/show').answer({
    name: 'marta',
    password: 'correct horse',
    public_url: null,
    still_kept: true,
  });
  expect(await asked).toMatchObject({ how: 'answer', answer: { password: 'correct horse' } });
  await arrive();
  const there = () =>
    JSON.stringify([session, all, one].map(({ result }) => result.current)) +
    JSON.stringify([client.state.now(), client.person(id).now(), client.session.now()]);
  expect(there()).toContain('Marta');
  expect(there()).not.toMatch(/correct horse|the-token/);

  server.on('GET /api/session', (call) => call.answer(visitor('v')));
  server.last('GET /api/state').answer(refusal('signed_out'), 401);
  await arrive();
  expect(session.result.current).toMatchObject({ how: 'signed_out', because: 'signed_out' });
  expect(there()).not.toContain('Marta');

  expect(write).not.toHaveBeenCalled();
  expect(cookie).not.toHaveBeenCalled();
  expect([localStorage.length, sessionStorage.length]).toEqual([0, 0]);
  expect([document.title, window.location.href, window.history.length]).toEqual(before);
});
