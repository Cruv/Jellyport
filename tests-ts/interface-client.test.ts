// The interface's client against the whole real app, over loopback (task 4.1a, decision E). What a
// browser does for a page, its cookies, its `Origin` and the address of the app, is done here.
import { afterEach, beforeEach, expect, it } from 'vitest';
import { typedSecret } from '../frontend/src/api.js';
import { createClient, type Client } from '../frontend/src/client.js';
import type { Fetch } from '../frontend/src/request.js';
import type { PersonAnswer } from '../server/http/answers.js';
import { startRoutes, type Routes } from './fixtures/routes.js';

let t: Routes;
/** The browser of the client. The fixture has a sign-in of its own beside it. */
let cookies: Map<string, string>;
let sent: { readonly route: string; readonly body: string | null }[];
/** The answers to this path are lost on their way, after the server did what it was asked. */
let losing: string | null;
let client: Client;
const leave: (() => void)[] = [];

const browser: Fetch = async (path, init) => {
  sent.push({ route: `${init.method} ${path}`, body: init.body });
  const response = await fetch(t.url + path, {
    ...init,
    headers: {
      ...init.headers,
      origin: t.url,
      cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join('; '),
    },
  });
  for (const line of response.headers.getSetCookie()) {
    const [name = '', value = ''] = line.split(';')[0]!.split('=');
    if (value) cookies.set(name, value);
    else cookies.delete(name);
  }
  if (path === losing) {
    await response.text();
    throw new TypeError('fetch failed');
  }
  return response;
};
const signIn = () =>
  client.api.login({
    name: t.world.jellyfin.admin.username,
    password: typedSecret(t.world.jellyfin.admin.password)!,
  });

beforeEach(async () => {
  t = await startRoutes();
  await t.signIn();
  await t.open();
  await t.everybody();
  cookies = new Map();
  sent = [];
  losing = null;
  client = createClient({ fetch: browser, page: { hidden: () => false, onTurn: () => () => {} } });
});
afterEach(async () => {
  for (const stop of leave.splice(0)) stop();
  await t.close();
});
async function pageOf(name: string): Promise<PersonAnswer> {
  const outcome = await client.api.person(t.person(name).id);
  if (outcome.how !== 'answer') throw new Error('Not answered: ' + JSON.stringify(outcome));
  return outcome.answer;
}

const plain = {
  headers: {},
  body: null,
  signal: new AbortController().signal,
  cache: 'no-store',
  credentials: 'same-origin',
  redirect: 'error',
} as const;

it('signs in, reads the state, and signs out', async () => {
  await client.api.session();
  expect(client.session.now()).toMatchObject({ how: 'signed_out', because: null });
  const wrong = await client.api.login({ name: 'nobody', password: typedSecret('wrong')! });
  expect(wrong).toEqual({ how: 'refused', refusal: { code: 'wrong_login', facts: {} } });
  expect(await signIn()).toMatchObject({ how: 'answer', answer: { signed_in: true } });

  leave.push(client.state.subscribe(() => {}));
  const state = await t.until(() => client.state.now().value);
  expect(state.people.map(({ name }) => name)).toContain('pepper_moth');
  expect(await client.api.state(state.seen)).toEqual({
    how: 'answer',
    answer: { unchanged: true, seen: state.seen },
  });

  expect(await client.api.logout()).toMatchObject({ how: 'answer', answer: { signed_in: false } });
  expect(client.session.now()).toMatchObject({ how: 'signed_out', because: null });
  expect(client.state.now().value).toBeNull();
  // The server has ended it too: the old page asks nothing, and the cookie is good for nothing.
  expect((await browser('/api/state', { ...plain, method: 'GET' })).ok).toBe(false);
});

it('has every answer that a screen reads for one of ours', async () => {
  await signIn();
  const { id } = t.person('pepper_moth');
  const outcomes = [
    await client.api.person(id),
    await client.api.history({ before: null, person: id, find: null }),
    await client.api.matches(),
    await client.api.settings(),
    await client.api.refresh(),
    await client.api.addSomeone({ name: 'grandpa_joe' }),
  ];
  expect(outcomes.map(({ how }) => how)).toEqual(outcomes.map(() => 'answer'));
  expect(await client.api.setup()).toMatchObject({ how: 'refused' });
});

it('gets `changed` with the present version, once something moved since the page was read', async () => {
  await signIn();
  const { person } = await pageOf('pepper_moth');
  // Another page gives them free access meanwhile.
  const other = await t.tap('POST /api/people/:id/keep', 'pepper_moth', { keep: 'free' });
  expect(other.status).toBeLessThan(300);
  const present = (await pageOf('pepper_moth')).person.seen;
  expect(present).not.toBe(person.seen);
  sent = [];
  const old = await client.api.keep(person.id, { seen: person.seen, keep: 'plan' });
  expect(old).toEqual({
    how: 'refused',
    refusal: { code: 'changed', facts: { seen: present, account: null, is_on: null } },
  });
  expect(sent).toHaveLength(1);
  // The owner sees it and asks again, with what was handed on.
  const again = await client.api.keep(person.id, { seen: present, keep: 'plan' });
  expect(again).toMatchObject({ how: 'answer', answer: { person: { person: { keep: 'plan' } } } });
});

it('does a tap once whose answer was lost, when it is sent again', async () => {
  await signIn();
  const { person } = await pageOf('pepper_moth');
  const accounts = [{ slot: 1, typed_name: null }] as const;
  losing = `/api/people/${person.id}/make-accounts`;
  const first = await client.api.makeAccounts(person.id, { seen: person.seen, accounts });
  if (first.how !== 'unreached') throw new Error('The answer was not lost.');
  losing = null;
  const second = await first.again();
  if (second.how !== 'answer') throw new Error('Not answered: ' + JSON.stringify(second));
  await t.ended(second.answer.id);
  const taps = sent.filter(({ route }) => route.endsWith('/make-accounts'));
  expect(taps).toHaveLength(2);
  expect(taps[0]!.body).toBe(taps[1]!.body);
  expect(t.writes().filter(({ call }) => call === 'make_account')).toHaveLength(1);
  // The same body as a new tap is another request, and nothing is owed any more.
  const { seen } = (await pageOf('pepper_moth')).person;
  expect(await client.api.makeAccounts(person.id, { seen, accounts })).toMatchObject({
    how: 'refused',
    refusal: { code: 'changed' },
  });
});

it('ends when the server does not know the session any more, and the next sign-in works', async () => {
  await signIn();
  leave.push(client.state.subscribe(() => {}));
  await t.until(() => client.state.now().value);
  // Sessions are in the memory of the app, so a restart ends them.
  await t.joined.restart();
  client.state.askNow();
  await t.until(() => client.session.now().how === 'signed_out');
  expect(client.session.now()).toMatchObject({ because: 'signed_out' });
  expect(client.state.now().value).toBeNull();
  expect(await signIn()).toMatchObject({ how: 'answer' });
  await t.until(() => client.state.now().value);
});
