// The owner's first day, from an empty folder and through HTTP only (task 3.4, decision J): once with
// the backup helper and once without. Nothing of the app is called or opened here, except at the
// very end, when the search for secrets reads its files. What is outside is the test world.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  AccountFact,
  ByHand,
  DiscordId,
  Guess,
  MediaServer,
  Need,
  Next,
  PersonAnswer,
  Route,
  Slot,
  Switch,
  WorkFact,
} from '../../server/http/answers.js';
import { HOUR, startScenario, uuid, type Scenario } from './scenario.js';
import { watchSecrets } from './secrets.js';

let s: Scenario;
afterEach(async () => {
  vi.unstubAllEnvs();
  await s.close();
});

// --- the owner in front of the pages --------------------------------------------------------------

async function page(name: string): Promise<PersonAnswer> {
  const { people } = await s.state();
  const found = people.find((person) => person.name === name);
  if (!found) throw new Error('Not on the page: ' + name);
  return (await s.ask('GET /api/people/:id', undefined, { id: found.id })).body;
}
const codes = (list: readonly { readonly code: string }[]) => list.map(({ code }) => code);
const needs = async (name: string) => codes((await page(name)).needs);
/** What is asked about them under this code. */
async function need<C extends Need['code']>(name: string, code: C) {
  const found = (await page(name)).needs.find((one) => one.code === code);
  if (!found) throw new Error(`${name} is not asked about ${code}`);
  return found as Extract<Need, { code: C }>;
}
/** What the page offers, as soon as it does: a file is read by and by. */
const offered = <C extends (Next | ByHand)['code']>(name: string, code: C) =>
  s.t.until(async () => {
    const { next, by_hand } = await page(name);
    const found = [...next, ...by_hand].find((one) => one.code === code);
    return (found as Extract<Next | ByHand, { code: C }> | undefined) ?? false;
  }, 12_000);
async function account(name: string, server: MediaServer, slot: Slot = 1): Promise<AccountFact> {
  const { accounts } = (await page(name)).person;
  const found = accounts.find((one) => one.server === server && one.slot === slot);
  if (!found) throw new Error(`${name} has no account on ${server}`);
  return found;
}
/** One tap on the page as it is now, and what the work came to. */
async function tap(route: Route, name: string, body: object): Promise<WorkFact> {
  const { person } = await page(name);
  const sent = { seen: person.seen, request_id: uuid(), ...body };
  const answer = await s.ask(route, sent, { id: person.id });
  expect(answer.status, `${route}: ${answer.text}`).toBe(202);
  await s.idle();
  const { id } = answer.body as WorkFact;
  return (await page(name)).work.find((work) => work.id === id)!;
}
async function setSwitch(which: Switch, on: boolean) {
  const { seen } = (await s.settings()).switches;
  return s.ask('PUT /api/settings/switches', { seen, switch: which, on });
}

/** Everything that was asked for, step by step, to be compared with what the world got. */
let asked: string[];
/** What was written outside since the last step, which is exactly this. */
function wrote(...expected: string[]): void {
  expect(s.wrote()).toEqual(expected);
  asked.push(...expected);
}
/** The marks of this account by title, only what is set, so that both servers can be compared. */
const marksOf = (server: MediaServer, name: string) => {
  const { titles } = s.world[server].state;
  return Object.fromEntries(
    [...s.world[server].state.get(name).marks]
      .map(([id, { Played = false, IsFavorite = false }]) => {
        const title = titles.find(({ Id }) => Id === id);
        return [String(title?.Name), { Played, IsFavorite }] as const;
      })
      .filter(([, { Played, IsFavorite }]) => Played || IsFavorite)
      .sort(([a], [b]) => (a < b ? -1 : 1)),
  );
};
/** What Jellyfin and Emby allow this person, all of it. */
const policies = (name: string) => ({
  emby: { ...s.world.emby.state.get(name).policy },
  jellyfin: { ...s.world.jellyfin.state.get(name).policy },
});
const madeAccount = (name: string) => [
  `jellyfin make_account ${name}`,
  `jellyfin set_policy ${name}`,
  `jellyfin set_configuration ${name}`,
  `jellyfin set_layout ${name}`,
];

// --- the steps ------------------------------------------------------------------------------------

async function connects(): Promise<void> {
  const { jellyfin, emby, discord } = s.world;
  expect((await s.t.session()).body).toMatchObject({ signed_in: false, setup: 'needed' });
  expect((await s.ask('GET /api/state')).status).toBe(401);
  const setup = await s.ask('POST /api/setup/connect', { url: jellyfin.url, key: jellyfin.key });
  expect(setup.status).toBe(200);
  await s.t.session();
  const { templates } = (await s.ask('GET /api/setup')).body;
  const template_id = templates.find(({ name }) => name === 'Member template')!.id;
  const public_url = 'https://watch.example.test';
  const done = await s.ask('POST /api/setup/complete', { template_id, public_url });
  expect(done.status).toBe(200);
  await s.t.session();
  await s.t.signIn();
  expect((await s.t.session()).body).toMatchObject({ signed_in: true, setup: 'done' });
  const first = await s.state();
  expect(first).toMatchObject({
    people: [],
    services: {
      jellyfin: { connected: true },
      emby: { connected: false },
      discord: { connected: false },
    },
  });

  // The nights lie far from every step of this day, whatever the time is now.
  const { seen: nights } = (await s.settings()).backups;
  const at = (hours: number) => {
    const time = new Date(Date.now() + hours * HOUR);
    return { hour: time.getUTCHours(), minute: time.getUTCMinutes() };
  };
  const schedule = { seen: nights, jellyfin: at(14), emby_history: at(16), keep: 7 };
  expect((await s.ask('PUT /api/settings/backups', schedule)).status).toBe(200);

  const saved = await s.ask('PUT /api/settings/emby', {
    seen: (await s.settings()).emby.seen,
    url: emby.url,
    key: emby.key,
  });
  expect(saved.body.emby).toMatchObject({ status: { connected: true }, key_is_set: true });

  const { token } = discord;
  const look = async (server_id: string | null) =>
    (await s.ask('POST /api/settings/discord/look', { token, server_id })).body;
  const [server] = (await look(null)).servers;
  const { roles } = await look(server!.id);
  const { seen } = (await s.settings()).discord;
  const on = { seen, on: true, token, server_id: server!.id };
  expect((await s.ask('PUT /api/settings/discord', on)).body.discord).toMatchObject({
    on: true,
    token_is_set: true,
  });
  const role = (name: string) => {
    const id = discord.roles[name as keyof typeof discord.roles] as DiscordId;
    expect(roles.map((each) => each.id)).toContain(id);
    return id;
  };
  const plans = (await s.settings()).plans;
  const chosen = await s.ask('PUT /api/settings/plans', {
    seen: plans.seen,
    required_role_ids: [role('verified'), role('tos')],
    plans: plans.plans.map((plan) => ({ ...plan, role_id: role(plan.id) })),
  });
  expect(chosen.status).toBe(200);
  await s.pass(1);
  const { people, services } = await s.state();
  expect(services.discord).toMatchObject({ connected: true, refusal: null });
  expect(people.find(({ name }) => name === 'fenwick')).toMatchObject({
    plan: 'Galleon',
    qualifies: true,
    accounts: [],
  });
  wrote();
}

async function matches(): Promise<void> {
  const list = async () => (await s.ask('GET /api/matches')).body;
  expect(codes((await s.state()).needs)).toContain('whose_account');
  const link = ({
    account: { id },
    person_id,
    slot,
  }: Pick<Guess, 'account' | 'person_id' | 'slot'>) => ({
    account: id,
    person_id,
    slot,
  });
  const accept = async (links: readonly ReturnType<typeof link>[]) => {
    const { seen } = await list();
    const { results } = (await s.ask('POST /api/matches/accept', { seen, links })).body;
    expect(results.map(({ refusal }) => refusal)).toEqual(links.map(() => null));
  };
  await accept((await list()).same_name.map(link));
  for (const guess of (await list()).guesses) {
    const { name } = guess.account;
    if (name === 'sable.finch') {
      const { seen } = await list();
      const no = { seen, account: guess.account.id, person_id: guess.person_id };
      expect((await s.ask('POST /api/matches/no', no)).status).toBe(200);
      // One is left as it is: somebody new, with the name of an account that is not new.
    } else if (name === 'lantern') expect(guess.reasons).toContain('newcomer');
    else await accept([link(guess)]);
  }
  const left = await list();
  expect(left.guesses.map((guess) => guess.account.name)).toEqual(['lantern']);
  expect(left.rest.map(({ name }) => name)).toContain('sable.finch');
  expect((await page('nightjar77')).person.accounts).toEqual([]);
  expect((await account('cobalt', 'emby')).name).toBe('Cobalt');
  const { accounts } = (await page('fenwick')).person;
  expect(accounts.map(({ server, name, slot }) => `${server} ${name} ${slot}`).sort()).toEqual([
    'emby fenwick 1',
    'emby fenwick_2 2',
    'emby fenwick_3 3',
    'jellyfin fenwick 1',
  ]);
  // Nobody gets an account by themselves while one is not answered.
  expect((await s.settings()).switches.refused.make).toMatchObject({ code: 'matching_open' });
  expect(await setSwitch('make', true)).toMatchObject({
    status: 409,
    body: { code: 'matching_open' },
  });
  wrote();
}

async function makesAndSends(): Promise<void> {
  const { gateway, id } = s.world.discord;
  gateway.refused.add(id('pepper_moth'));
  const { facts } = await offered('pepper_moth', 'make_accounts');
  expect(facts.to_make.map(({ name }) => name)).toEqual(['pepper_moth', 'pepper_moth_2']);
  const accounts = [{ slot: 1, typed_name: null }];
  const work = await tap('POST /api/people/:id/make-accounts', 'pepper_moth', { accounts });
  expect(work).toMatchObject({ kind: 'make', by: 'owner', state: 'done' });
  const made = await account('pepper_moth', 'jellyfin');
  expect(made).toMatchObject({ is_on: true, set_up: true });
  wrote(...madeAccount('pepper_moth'), 'discord send_message pepper_moth');

  // The message was refused, so the owner looks at the login himself.
  expect((await need('pepper_moth', 'login_undelivered')).answers).toEqual([
    'send',
    'show',
    'received',
  ]);
  const { person } = await page('pepper_moth');
  const body = { seen: person.seen, account: made.id };
  const shown = await s.ask('POST /api/people/:id/login/show', body, { id: person.id });
  expect(shown.body).toMatchObject({ name: 'pepper_moth', still_kept: true });
  expect(s.t.canSignIn('pepper_moth', shown.body.password)).toBe(true);

  // Later they take messages, and the same login is sent.
  gateway.refused.delete(id('pepper_moth'));
  await tap('POST /api/people/:id/login/send', 'pepper_moth', { account: made.id });
  expect(s.logins('pepper_moth')).toEqual([null, 'pepper_moth']);
  expect(await needs('pepper_moth')).not.toContain('login_undelivered');
  wrote('discord send_message pepper_moth');
}

async function givesFreeAccess(): Promise<void> {
  expect((await page('old_tide')).person).toMatchObject({ qualifies: false, keep: 'plan' });
  const { person } = await page('old_tide');
  const body = { seen: person.seen, request_id: uuid(), keep: 'free' };
  const answer = await s.ask('POST /api/people/:id/keep', body, { id: person.id });
  expect(answer.body.person.person).toMatchObject({ keep: 'free' });
  expect(await needs('old_tide')).toEqual([]);
  wrote();
}

async function makesByItself(): Promise<void> {
  // The rest of the matching is answered now: neither of the two belongs to somebody in Discord.
  const guess = (await s.ask('GET /api/matches')).body.guesses[0]!;
  const no = async () => (await s.ask('GET /api/matches')).body;
  await s.ask('POST /api/matches/no', {
    seen: (await no()).seen,
    account: guess.account.id,
    person_id: guess.person_id,
  });
  const { seen, rest } = await no();
  const accounts = rest.map(({ id }) => id);
  const left = (await s.ask('POST /api/matches/not-in-discord', { seen, accounts })).body;
  expect([...left.same_name, ...left.guesses, ...left.rest]).toEqual([]);
  // With free access of their own, as the page of each says.
  expect((await page('sable.finch')).person).toMatchObject({ in_discord: false, keep: 'free' });

  const { body } = await setSwitch('make', true);
  expect(body.switches.make.on_since).not.toBeNull();
  await s.pass(5);
  // Whoever paid before the switch is asked about, and gets nothing by itself.
  expect(await needs('nightjar77')).toEqual(['accounts_owed']);
  wrote();
  await s.member('new_sail', 'sloop');
  await s.pass(5);
  const { person, work } = await page('new_sail');
  expect(person).toMatchObject({ plan: 'Sloop', accounts: [{ server: 'jellyfin', is_on: true }] });
  expect(work).toMatchObject([{ kind: 'make', by: 'automatic', state: 'done' }]);
  expect(await needs('new_sail')).toEqual([]);
  expect(s.logins('new_sail')).toEqual(['new_sail']);
  wrote(...madeAccount('new_sail'), 'discord send_message new_sail');
}

async function turnsOffByItself(): Promise<void> {
  const { emby, jellyfin } = policies('juniper');
  const { body } = await setSwitch('turn_off', true);
  expect(body.switches.turn_off.on_since).not.toBeNull();
  s.roles('juniper');
  await s.pass(5);
  expect((await page('juniper')).person.qualifies).toBe(false);
  // Seen once. It takes a second reading, a quarter of an hour later.
  wrote();
  await s.pass(16);
  wrote('jellyfin set_policy juniper', 'emby set_policy juniper');
  // The switch, and nothing else that they may do.
  expect(policies('juniper')).toEqual({
    emby: { ...emby, IsDisabled: true },
    jellyfin: { ...jellyfin, IsDisabled: true },
  });
  for (const server of ['emby', 'jellyfin'] as const)
    expect(await account('juniper', server)).toMatchObject({ is_on: false, off: 'plan' });
  expect(await needs('juniper')).toEqual([]);

  // They pay again. Nothing is turned on by itself: the owner is asked, and says yes.
  s.roles('juniper', 'sloop');
  await s.pass(5);
  wrote();
  const { facts } = await need('juniper', 'qualifies_again');
  expect(facts.accounts).toHaveLength(2);
  const accounts = facts.accounts.map(({ id }) => id);
  await tap('POST /api/people/:id/turn-on', 'juniper', { accounts });
  expect(await needs('juniper')).toEqual([]);
  for (const server of ['emby', 'jellyfin'] as const)
    expect(await account('juniper', server)).toMatchObject({ is_on: true });
  wrote('jellyfin set_policy juniper', 'emby set_policy juniper');
  expect(policies('juniper')).toEqual({ emby, jellyfin });
}

/** Nothing else was written on the whole day, nothing twice, and no secret can be read. */
function endsTheDay(secrets: ReturnType<typeof watchSecrets>): void {
  const all = s.world.writes.filter(
    ({ session, call }) =>
      !session && !['open_chat', 'set_commands', 'gateway_message'].includes(call),
  );
  const { jellyfin } = s.world;
  expect(all.map(({ service, call }) => `${service} ${call}`)).toEqual(
    asked.map((write) => write.split(' ').slice(0, 2).join(' ')),
  );
  const people = all.filter(({ call }) => call === 'make_account').map(({ target }) => target);
  expect(new Set(people).size).toBe(people.length);
  for (const name of people)
    expect([...jellyfin.state.accounts.values()].filter((one) => one.name === name)).toHaveLength(
      1,
    );

  expect(secrets.known().length).toBeGreaterThan(7);
  expect(secrets.columns()).toEqual([]);
  expect(secrets.files()).toEqual([]);
  expect(secrets.log()).toEqual([]);
  expect(secrets.shared()).toEqual([]);
  expect(secrets.answers()).toEqual([]);
  expect(s.t.log).toEqual([]);
}

// --- the two days ---------------------------------------------------------------------------------

describe('the first day', () => {
  it('with the helper, a move included', async () => {
    vi.stubEnv('TZ', 'Etc/UTC');
    asked = [];
    s = await startScenario({ empty: true, helper: true });
    s.world.files.makeEmby();
    const secrets = watchSecrets(s);
    await connects();
    await matches();
    await makesAndSends();

    // The nightly files are asked for by hand once, on the first day.
    await s.t.until(async () => (await s.settings()).backups.status.helper, 12_000);
    await s.file('jellyfin');
    await s.file('emby_history');
    wrote('jellyfin make_backup null');

    const { facts } = await offered('bramble', 'make_jellyfin');
    expect(facts.accounts).toMatchObject([
      { emby: { name: 'bramble' }, to_make: { slot: 1, name: 'bramble' } },
    ]);
    const jellyfin = { slot: 1, typed_name: null };
    const emby = (await account('bramble', 'emby')).id;
    const move = await tap('POST /api/people/:id/move', 'bramble', { pairs: [{ emby, jellyfin }] });
    expect(move.state).toBe('done');
    expect(s.logins('bramble')).toEqual(['bramble']);
    /** What is marked on Emby, of the titles that Jellyfin has once, exactly as it is marked. */
    const history = () => {
      const there = s.world.jellyfin.state.titles.map(({ Name }) => Name);
      const once = ([title]: [string, object]) =>
        there.filter((name) => name === title).length === 1;
      return Object.fromEntries(Object.entries(marksOf('emby', 'bramble')).filter(once));
    };
    const titles = Object.keys(history());
    expect(titles.length).toBeGreaterThan(6);
    expect(marksOf('jellyfin', 'bramble')).toEqual(history());
    // One write for each of these titles, and no more.
    wrote(
      ...madeAccount('bramble'),
      ...titles.map(() => 'jellyfin set_marks bramble'),
      'discord send_message bramble',
    );

    // Then Emby ends for them, after the last copy that the next night's file allows.
    await offered('bramble', 'end_emby');
    const pair = { emby, jellyfin: (await account('bramble', 'jellyfin')).id };
    const end = await tap('POST /api/people/:id/end-emby', 'bramble', { pairs: [pair] });
    expect(end).toMatchObject({ state: 'waiting', waits_for: 'next_emby_file' });
    expect(await account('bramble', 'emby')).toMatchObject({ is_on: false, off: 'emby_ended' });
    expect(s.messages('bramble').at(-1)!.content).toContain('Your Emby access is now off');
    await s.nextEmbyFile();
    await s.t.until(async () =>
      (await page('bramble')).work.every(({ state }) => state === 'done'),
    );
    expect(await needs('bramble')).toEqual([]);
    expect(codes((await page('bramble')).next)).toEqual([]);
    expect(marksOf('jellyfin', 'bramble')).toEqual(history());
    wrote('emby set_policy bramble', 'discord send_message bramble');

    await givesFreeAccess();
    await makesByItself();
    await turnsOffByItself();
    // Nobody got somebody else's history, or an account of theirs changed.
    expect(s.watched('jellyfin', 'pepper_moth')).toEqual([]);
    expect(s.watched('jellyfin', 'new_sail')).toEqual([]);
    endsTheDay(secrets);
  }, 90_000);

  it('without the helper, everything but the copies', async () => {
    vi.stubEnv('TZ', 'Etc/UTC');
    asked = [];
    s = await startScenario({ empty: true });
    const secrets = watchSecrets(s);
    await connects();
    // Setup names the part that is missing.
    expect((await s.settings()).backups.status).toMatchObject({
      helper: false,
      folder: false,
      emby_history: { next_run_at: null, last_good_at: null },
    });
    await matches();
    await makesAndSends();

    // Nobody is offered a move or a copy, and a page that still shows one is told so.
    const { people } = await s.state();
    for (const { name } of people) {
      const { next } = await page(name);
      for (const code of ['make_jellyfin', 'copy', 'copy_again', 'end_emby'])
        expect(codes(next)).not.toContain(code);
    }
    const emby = (await account('juniper', 'emby')).id;
    const jellyfin = (await account('juniper', 'jellyfin')).id;
    const { person } = await page('juniper');
    for (const route of ['POST /api/people/:id/move', 'POST /api/people/:id/end-emby'] as const) {
      const body = { seen: person.seen, request_id: uuid(), pairs: [{ emby, jellyfin }] };
      expect(await s.t.refused(route, body, { id: person.id })).toMatchObject({
        status: 409,
        code: 'changed',
      });
    }
    // Somebody who has only Emby gets a Jellyfin account all the same, without the history.
    await offered('bramble', 'make_accounts');
    const accounts = [{ slot: 1, typed_name: null }];
    await tap('POST /api/people/:id/make-accounts', 'bramble', { accounts });
    expect(s.logins('bramble')).toEqual(['bramble']);
    wrote(...madeAccount('bramble'), 'discord send_message bramble');

    await givesFreeAccess();
    await makesByItself();
    await turnsOffByItself();

    // The nightly backup of Jellyfin is made at its time, and nothing waits for a file.
    const { next_run_at } = (await s.settings()).backups.status.jellyfin;
    await s.pass(Math.ceil((Date.parse(next_run_at!) - Date.now()) / 60_000) + 1);
    const status = async () => (await s.settings()).backups.status;
    await s.t.until(async () => (await status()).jellyfin.last_made_at !== null, 12_000);
    await s.t.until(async () => !(await status()).jellyfin.running, 12_000);
    wrote('jellyfin make_backup null');
    const end = await s.state();
    expect(end.work).toEqual([]);
    expect(codes(end.needs)).not.toContain('backup_stuck');
    endsTheDay(secrets);
  }, 60_000);
});
