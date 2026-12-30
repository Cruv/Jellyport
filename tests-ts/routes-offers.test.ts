// What the page offers and what the routes take are the same, for every person of the world and for
// every step that could be asked for (task 3.2, "Known, ruled out, and traps").
import { afterAll, beforeAll, expect, it } from 'vitest';
import { startRoutes, uuid, type Routes } from './fixtures/routes.js';
import { repeatedWrites } from './fixtures/world.js';
import type { MediaServer, PersonAnswer, Route } from '../server/http/answers.js';

let t: Routes;
beforeAll(async () => {
  t = await startRoutes({
    helper: true,
    repeats: true,
    prepare: (_change, world) => world.files.makeEmby(),
  });
  await t.signIn();
  await t.open();
  await t.everybody();
  for (const file of ['jellyfin', 'emby_history'] as const)
    await t.until(async () => {
      const status = (await t.ask('GET /api/settings')).body.backups.status[file];
      if (!status.last_good_at && !status.running) await t.ask('POST /api/backups/run', { file });
      return status.last_good_at !== null;
    }, 20_000);
  // Somebody who lost their plan, somebody whose plan is smaller, and a login that never arrived.
  await t.losesPlan('juniper');
  await t.roles('fenwick', 'sloop', 'verified', 'tos');
  t.later(16 * 60_000);
  await t.ask('POST /api/refresh');
  const made = await t.tap('POST /api/people/:id/make-accounts', 'pepper_moth', {
    accounts: [{ slot: 1, typed_name: null }],
  });
  await t.ended(made.body.id);
  t.world.discord.gateway.refused.add(t.world.discord.id('pepper_moth'));
  const second = await t.tap('POST /api/people/:id/make-accounts', 'pepper_moth', {
    accounts: [{ slot: 2, typed_name: 'moth_guest' }],
  });
  await t.ended(second.body.id);
  t.writes();
}, 60_000);
afterAll(async () => {
  await t?.close();
});

interface Step {
  readonly route: Route;
  readonly what: string;
  readonly body: object;
}
const SLOTS = [1, 2, 3] as const;
const made = (slot: number) => ({ slot, typed_name: null });

/** Every single step that a body could ask for about this person. */
function everyStep(name: string): Step[] {
  const { id } = t.person(name);
  const own = (server: MediaServer) =>
    t
      .records()
      .view()
      .accounts.filter((account) => account.person_id === id && account.server === server)
      .map((account): number => account.id);
  const [emby, jellyfin] = [own('emby'), own('jellyfin')];
  const all = [...emby, ...jellyfin];
  const step = (route: string, what: string, body: object): Step => ({
    route: `POST /api/people/:id/${route}` as Route,
    what: `${route} ${what}`,
    body,
  });
  return [
    ...SLOTS.map((slot) => step('make-accounts', `${slot}`, { accounts: [made(slot)] })),
    ...all.map((one) => step('turn-off', `${one}`, { accounts: [one] })),
    ...all.map((one) => step('turn-on', `${one}`, { accounts: [one] })),
    ...jellyfin.map((one) => step('login/send', `${one}`, { account: one })),
    ...emby.flatMap((from) => [
      ...jellyfin.map((to) =>
        step('move', `${from}>${to}`, { pairs: [{ emby: from, jellyfin: to }] }),
      ),
      ...SLOTS.map((slot) =>
        step('move', `${from}>new ${slot}`, { pairs: [{ emby: from, jellyfin: made(slot) }] }),
      ),
      ...jellyfin.map((to) =>
        step('end-emby', `${from}>${to}`, { pairs: [{ emby: from, jellyfin: to }] }),
      ),
    ]),
  ];
}

/** The same steps, as the page shows them. Written from the answer alone, as a screen would. */
function shown({ needs, next, by_hand }: PersonAnswer): Set<string> {
  const found = new Set<string>();
  const add = (route: string, what: readonly unknown[]) =>
    what.forEach((one) => found.add(`${route} ${String(one)}`));
  const ids = (accounts: readonly { id: number }[]) => accounts.map(({ id }) => id);
  const slots = (list: readonly { slot: number }[]) => list.map(({ slot }) => slot);
  for (const need of needs) {
    if (need.code === 'lost_plan' && need.answers.includes('turn_off'))
      add('turn-off', ids(need.facts.accounts));
    if (need.code === 'accounts_owed' && need.answers.includes('make_accounts'))
      add('make-accounts', slots(need.facts.to_make));
    if (
      (need.code === 'qualifies_again' || need.code === 'paid_but_off') &&
      need.answers.includes('turn_on')
    )
      add('turn-on', ids(need.facts.accounts));
    if (need.code === 'login_undelivered' && need.answers.includes('send'))
      add('login/send', [need.facts.account.id]);
  }
  for (const one of [...next, ...by_hand])
    switch (one.code) {
      case 'copy':
      case 'copy_again':
      case 'copy_once_more':
      case 'end_emby':
        add(
          one.code === 'end_emby' ? 'end-emby' : 'move',
          one.facts.pairs.map(({ emby, jellyfin }) => `${emby.id}>${jellyfin.id}`),
        );
        break;
      case 'make_jellyfin':
        add(
          'move',
          one.facts.accounts.map(({ emby, to_make }) => `${emby.id}>new ${to_make.slot}`),
        );
        break;
      case 'make_accounts':
        add('make-accounts', slots(one.facts.to_make));
        break;
      case 'turn_on':
      case 'turn_off':
        add(one.code === 'turn_on' ? 'turn-on' : 'turn-off', ids(one.facts.accounts));
    }
  return found;
}

it('takes exactly what the page shows, and refuses every other step without saving', async () => {
  const names = t
    .records()
    .view()
    .people.map(({ name }) => name);
  expect(names.length).toBeGreaterThan(15);
  const kinds = new Set<string>();
  let refused = 0;
  // Three rounds: a copy is offered after a move, and End Emby after a copy.
  for (const name of [...names, ...names, ...names]) {
    const page = shown(await t.page(name));
    const steps = everyStep(name);
    // Whatever is shown is one of the steps that can be asked for.
    expect([name, [...page].filter((one) => !steps.some(({ what }) => what === one))]).toEqual([
      name,
      [],
    ]);
    const saved = t.saved();
    for (const { route, what, body } of steps.filter((step) => !page.has(step.what))) {
      const { status, body: answer } = await t.tap(route, name, body);
      expect([name, what, status, answer.code]).toEqual([name, what, 409, 'changed']);
      refused++;
    }
    expect(t.saved()).toEqual(saved);
    expect(t.writes()).toEqual([]);

    // One of what is shown is done, a kind that was not done before where there is one.
    const kind = ({ what }: Step) => what.split(' ')[0] + (what.includes('new') ? ' new' : '');
    const can = steps.filter((step) => page.has(step.what));
    const step = can.find((one) => !kinds.has(kind(one))) ?? can[0];
    if (!step) continue;
    const { status, body } = await t.tap(step.route, name, step.body);
    expect([name, step.what, status]).toEqual([name, step.what, 202]);
    kinds.add(kind(step));
    await t.until(() => {
      const work = t.work(body.id);
      return work.finished_at !== null || work.waits_for === 'next_emby_file';
    });
    expect([name, step.what, repeatedWrites(t.writes())]).toEqual([name, step.what, []]);
  }
  expect(refused).toBeGreaterThan(50);
  expect([...kinds].sort()).toEqual([
    'end-emby',
    'login/send',
    'make-accounts',
    'move',
    'move new',
    'turn-off',
    'turn-on',
  ]);
}, 60_000);
