// The interface's client against the whole real app, over loopback (task 4.1a, decision E). What a
// browser does for a page, its cookies, its `Origin` and the address of the app, is done here.
import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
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
/** The next answer to this path is on its way until then, after the server did what it was asked. */
let holding: { readonly path: string; readonly until: Promise<void> } | null;
/** What stands before the app, once its own sign-in is over. */
let front: string | null;
let client: Client;
const leave: (() => void)[] = [];

const browser: Fetch = async (path, init) => {
  sent.push({ route: `${init.method} ${path}`, body: init.body });
  const held = holding?.path === path ? holding : null;
  if (held) holding = null;
  const response = await fetch((front ?? t.url) + path, {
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
  await held?.until;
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
  holding = null;
  front = null;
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
  redirect: 'manual',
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
  expect((await browser('/api/state', { ...plain, method: 'GET' })).status).toBe(401);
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

it('adds somebody once for a double tap', async () => {
  await signIn();
  const add = () => client.api.addSomeone({ name: 'grandpa_joe' });
  const both = await Promise.all([add(), add()]);
  expect(both[0]).toMatchObject({ how: 'answer' });
  expect(both[1]).toBe(both[0]);
  const added = t
    .records()
    .view()
    .people.filter(({ name }) => name === 'grandpa_joe');
  expect(added).toHaveLength(1);
  expect(sent.filter(({ route }) => route === 'POST /api/people')).toHaveLength(1);
});

it('leaves a question once for a double tap, and tells nobody that something changed', async () => {
  await signIn();
  const { person, needs } = await pageOf('pepper_moth');
  expect(needs.map(({ code }) => code)).toEqual(['accounts_owed']);
  const { id, seen } = person;
  const leaveIt = () => client.api.leave(id, { seen, question: 'accounts_owed' });
  const both = await Promise.all([leaveIt(), leaveIt()]);
  expect(both[0]).toMatchObject({ how: 'answer', answer: { needs: [] } });
  expect(both[1]).toBe(both[0]);
  expect(sent.filter(({ route }) => route.endsWith('/leave'))).toHaveLength(1);
  // Later it is another request, and the server says that it is done already.
  expect(await leaveIt()).toMatchObject({ how: 'answer', answer: { needs: [] } });
  expect(sent.filter(({ route }) => route.endsWith('/leave'))).toHaveLength(2);
});

it('does a change again that was undone while its first answer was on its way', async () => {
  await signIn();
  const present = async () => {
    const outcome = await client.api.settings();
    if (outcome.how !== 'answer') throw new Error('Not answered: ' + JSON.stringify(outcome));
    return outcome.answer.backups;
  };
  const keep = async (days: number) => {
    const { seen, jellyfin, emby_history } = await present();
    return () => client.api.saveBackups({ seen, jellyfin, emby_history, keep: days });
  };
  const saved = () => t.records().setting('backups').keep;
  const { seen, keep: before } = await present();
  expect(before).not.toBe(8);

  let arrive = () => {};
  holding = {
    path: '/api/settings/backups',
    until: new Promise((resolve) => (arrive = resolve)),
  };
  const first = (await keep(8))();
  await t.until(() => saved() === 8);
  expect(await (await keep(before))()).toMatchObject({ how: 'answer' });
  expect(saved()).toBe(before);
  // Everything is as it was, so `seen` is too, and the third is the same request as the first.
  expect((await present()).seen).toBe(seen);
  const third = await (await keep(8))();
  expect(third).toMatchObject({ how: 'answer', answer: { backups: { keep: 8 } } });
  expect(saved()).toBe(8);
  arrive();
  expect(await first).toMatchObject({ how: 'answer' });
  const saves = sent.filter(({ route }) => route === 'PUT /api/settings/backups');
  expect(saves).toHaveLength(3);
  expect(saves[2]).toEqual(saves[0]);
});

it('follows no redirect of a sign-in before the app, and sends nothing elsewhere', async () => {
  const listen = async (handler: RequestListener) => {
    const server = createServer(handler);
    leave.push(() => {
      server.closeAllConnections();
      server.close();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };
  await signIn();
  const { person } = await pageOf('pepper_moth');
  const elsewhere: string[] = [];
  const sign_in = await listen((request, response) => {
    elsewhere.push(`${request.method} ${request.url}`);
    response.end('{}');
  });
  for (const status of [302, 307]) {
    let asked = 0;
    front = await listen((request, response) => {
      asked += 1;
      request.resume();
      response.writeHead(status, { location: `${sign_in}/?rd=${request.url}` }).end();
    });
    const accounts = [{ slot: 1, typed_name: null }] as const;
    const ours = { how: 'unreached', why: 'not_ours' };
    expect(await client.api.state(null)).toEqual(ours);
    const tap = await client.api.makeAccounts(person.id, { seen: person.seen, accounts });
    expect(tap).toMatchObject(ours);
    if (tap.how !== 'unreached') throw new Error('It was answered.');
    await tap.again();
    // Each once, and what is read again after a change is read only while a screen shows it.
    expect(asked).toBe(3);
  }
  expect(elsewhere).toEqual([]);
  expect(client.session.now().how).toBe('signed_in');
  // Nothing at all there is something else.
  front = null;
  losing = '/api/matches';
  expect(await client.api.matches()).toEqual({ how: 'unreached', why: 'no_answer' });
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
