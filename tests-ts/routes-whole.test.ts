// Longer ways through the whole app: the first setup, a backup without a result, held work, and a
// copy that was not clean (task 3.2).
import { afterEach, expect, it, vi } from 'vitest';
import type { NewWork, Occasion } from '../server/contracts.js';
import type { Need } from '../server/http/answers.js';
import {
  ago,
  MINUTE,
  startRoutes,
  uuid,
  type Routes,
  type RoutesOptions,
} from './fixtures/routes.js';

/** A question as it would be if it named the pairs without offering to copy them. */
const without = vi.hoisted(() => ({ copy: false }));
vi.mock(import('../server/people/offers.js'), async (load) => {
  const real = await load();
  return {
    ...real,
    offers: (...given) => {
      const { needs, ...rest } = real.offers(...given);
      const less = <N extends Need>(need: N): N =>
        without.copy && need.code === 'work_stopped'
          ? { ...need, answers: need.answers.filter((answer) => answer !== 'copy') }
          : need;
      return { ...rest, needs: needs.map(less) };
    },
  };
});

let t: Routes;
afterEach(async () => {
  without.copy = false;
  await t.close();
});
const start = async (options: RoutesOptions = {}) => {
  t = await startRoutes(options);
  await t.open();
};

it('is set up from nothing, reads at once, and lets the owner out again', async () => {
  await start({ empty: true });
  const { admin, url, key, template_id } = t.world.jellyfin;
  const session = await t.session();
  expect(session.body).toMatchObject({ signed_in: false });
  // Every clock is running by now, and none of them has anybody to ask.
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(t.world.calls).toEqual([]);
  expect((await t.refused('POST /api/login', { name: admin.username, password: 'x' })).code).toBe(
    'setup_needed',
  );
  // The settings are for somebody who is signed in, and before the setup nobody is.
  expect((await t.refused('GET /api/settings')).status).toBeGreaterThanOrEqual(401);
  expect(
    (await t.refused('POST /api/setup/connect', { url, key: 'wrong' })).status,
  ).toBeGreaterThan(399);
  const connected = await t.ask('POST /api/setup/connect', { url, key });
  expect(connected).toMatchObject({ status: 200 });
  expect(connected.text).not.toContain(key);
  await t.session();
  const body = { template_id, public_url: null };
  expect((await t.ask('POST /api/setup/complete', body)).status).toBe(200);
  await t.session();
  if ((await t.ask('GET /api/state')).status === 401) await t.signIn();
  // Nobody asked for a reading: the pairing began one.
  await t.until(() => t.records().view().readings.jellyfin !== undefined);
  await t.until(() => t.records().view().accounts.length > 0);
  expect((await t.ask('POST /api/logout', {})).status).toBe(200);
  expect(await t.refused('GET /api/state')).toMatchObject({ status: 401, code: 'signed_out' });
  // The setup is over for good.
  await t.session();
  expect((await t.refused('POST /api/setup/connect', { url, key })).status).toBeGreaterThan(399);
}, 30_000);

it('asks about a backup without a result, and gives up only the one it names', async () => {
  await start({ helper: true });
  t.world.files.makeEmby();
  await t.signIn();
  // Asked for, and nobody heard whether it was made. The list does not show one either.
  t.world.inject({
    service: 'jellyfin',
    call: 'make_backup',
    fault: { kind: 'lost', applied: false },
  });
  const stuck = async () => {
    const state = (await t.ask('GET /api/state')).body;
    if (state.unchanged) throw new Error('It was not asked for.');
    return state.needs.find(
      (need): need is Extract<Need, { code: 'backup_stuck' }> => need.code === 'backup_stuck',
    );
  };
  await t.ask('POST /api/backups/run', { file: 'jellyfin' });
  await t.until(() => t.world.writes.some(({ call }) => call === 'make_backup'));
  expect(await stuck()).toBeUndefined();
  // Jellyfin is given half an hour to show it.
  t.later(31 * MINUTE);
  const need = await t.until(async () => (await stuck()) ?? false, 20_000);
  expect(need).toMatchObject({ answers: ['release'], facts: { file: 'jellyfin' } });
  const { attempt } = need.facts;
  expect(attempt).not.toBeNull();
  // No second one is asked for meanwhile.
  expect(await t.refused('POST /api/backups/run', { file: 'jellyfin' })).toMatchObject({
    status: 409,
    code: 'busy',
  });
  expect((await t.refused('POST /api/backups/release', { attempt: uuid() })).status).toBe(409);
  expect(await stuck()).toBeDefined();
  const released = await t.ask('POST /api/backups/release', { attempt });
  expect(released).toMatchObject({ status: 200, body: { jellyfin: { attempt: null } } });
  expect(await stuck()).toBeUndefined();
  expect(t.writes().filter(({ call }) => call === 'make_backup')).toHaveLength(1);
}, 40_000);

it('leaves the questions of several people at once, each with a result', async () => {
  await start();
  await t.signIn();
  await t.everybody();
  await t.losesPlan('juniper');
  const people = (...names: string[]) =>
    names.map((name) => ({ person_id: t.person(name).id, seen: t.seen(name) }));
  const left = await t.ask('POST /api/group', {
    request_id: uuid(),
    people: people('juniper', 'cobalt'),
    question: 'lost_plan',
    answer: 'leave',
  });
  expect(left.body.results.map(({ refusal }) => refusal?.code ?? null)).toEqual([null, 'changed']);
  expect((await t.page('juniper')).needs.map(({ code }) => code)).not.toContain('lost_plan');

  // Owed accounts, and asked about on their own page: but nobody held anything back for them.
  expect((await t.page('pepper_moth')).needs).toMatchObject([
    { code: 'accounts_owed', facts: { held: false } },
  ]);
  const alone = await t.ask('POST /api/group', {
    request_id: uuid(),
    people: people('pepper_moth'),
    question: 'many_new',
    answer: 'leave',
  });
  expect(alone.body.results).toMatchObject([{ refusal: { code: 'changed' } }]);
  expect((await t.page('pepper_moth')).needs).toHaveLength(1);

  // Automation held work back for a newcomer. Whoever is owed accounts without that is not in it.
  t.make({
    kind: 'make',
    asked: { accounts: [{ slot: 1, typed_name: null }] },
    person_id: t.person('pepper_moth').id,
    by: 'automatic',
    occasion: ago(MINUTE) as Occasion,
    held: true,
  } as NewWork);
  const many = await t.ask('POST /api/group', {
    request_id: uuid(),
    people: people('pepper_moth', 'cobalt'),
    question: 'many_new',
    answer: 'leave',
  });
  expect(many.body.results.map(({ refusal }) => refusal?.code ?? null)).toEqual([null, 'changed']);
  expect((await t.page('pepper_moth')).needs.map(({ code }) => code)).not.toContain(
    'accounts_owed',
  );
  expect(t.writes()).toEqual([]);
}, 30_000);

it('copies again exactly the pairs of a copy that was not clean', async () => {
  // The marks that were refused are written again by the second copy.
  await start({
    helper: true,
    repeats: true,
    prepare: (_change, world) => world.files.makeEmby(),
  });
  await t.signIn();
  await t.everybody();
  for (const file of ['jellyfin', 'emby_history'] as const)
    await t.until(async () => {
      const status = (await t.ask('GET /api/settings')).body.backups.status[file];
      if (!status.last_good_at && !status.running) await t.ask('POST /api/backups/run', { file });
      return status.last_good_at !== null;
    }, 20_000);
  const fault = t.world.inject({
    service: 'jellyfin',
    call: 'set_marks',
    times: 50,
    fault: { kind: 'status', status: 500 },
  });
  const pair = {
    emby: t.account('emby', 'juniper').id,
    jellyfin: t.account('jellyfin', 'juniper').id,
  };
  const first = await t.onceOffered('POST /api/people/:id/move', 'juniper', { pairs: [pair] });
  await t.until(() => t.work(first.body.id).state === 'stopped', 20_000);
  fault.remove();
  const [need] = (await t.page('juniper')).needs;
  if (need?.code !== 'work_stopped') throw new Error('It does not ask: ' + need?.code);
  expect(need.answers).toContain('copy');
  expect(need.facts.to_copy.map(({ emby, jellyfin }) => [emby.id, jellyfin.id])).toEqual([
    [pair.emby, pair.jellyfin],
  ]);
  const again = await t.tap('POST /api/people/:id/move', 'juniper', { pairs: [pair] });
  expect(again).toMatchObject({ status: 202, body: { kind: 'copy' } });
  expect(await t.ended(again.body.id)).toMatchObject({ state: 'done' });
  expect((await t.page('juniper')).needs).toEqual([]);
}, 60_000);

it('copies by the answer of a question exactly the pairs that it names, not fewer and not more', async () => {
  await start({
    helper: true,
    repeats: true,
    prepare: (_change, world) => world.files.makeEmby(),
  });
  await t.signIn();
  await t.everybody();
  for (const file of ['jellyfin', 'emby_history'] as const)
    await t.until(async () => {
      const status = (await t.ask('GET /api/settings')).body.backups.status[file];
      if (!status.last_good_at && !status.running) await t.ask('POST /api/backups/run', { file });
      return status.last_good_at !== null;
    }, 20_000);
  const fault = t.world.inject({
    service: 'jellyfin',
    call: 'set_marks',
    times: 50,
    fault: { kind: 'status', status: 500 },
  });
  const emby = (name: string) => t.account('emby', name).id;
  const made = (slot: number) => ({ slot, typed_name: null });
  const jellyfin = t.account('jellyfin', 'fenwick').id;
  const first = await t.onceOffered('POST /api/people/:id/move', 'fenwick', {
    pairs: [
      { emby: emby('fenwick_2'), jellyfin: made(2) },
      { emby: emby('fenwick'), jellyfin },
    ],
  });
  expect(first.status).toBe(202);
  await t.until(() => t.work(first.body.id).state === 'stopped', 20_000);
  fault.remove();
  const page = await t.page('fenwick');
  const need = page.needs.find((each) => each.code === 'work_stopped');
  if (need?.code !== 'work_stopped') throw new Error('It does not ask.');
  const named = need.facts.to_copy.map((pair) => ({
    emby: pair.emby.id,
    jellyfin: pair.jellyfin.id,
  }));
  expect(named).toHaveLength(2);
  const saved = t.saved();
  t.writes();
  const move = (pairs: unknown) => t.tap('POST /api/people/:id/move', 'fenwick', { pairs });
  for (const pairs of [
    named.slice(0, 1),
    named.slice(1),
    [...named, { emby: emby('fenwick_3'), jellyfin: made(3) }],
  ])
    expect(await move(pairs)).toMatchObject({ status: 409, body: { code: 'changed' } });
  // Nor when the question does not have that answer. Today it always has it when it names pairs to
  // copy, so this is held for a day when it does not.
  without.copy = true;
  expect(await move(named)).toMatchObject({ status: 409, body: { code: 'changed' } });
  without.copy = false;
  expect(t.saved()).toEqual(saved);
  expect(t.writes()).toEqual([]);
  const again = await move([...named].reverse());
  expect(again).toMatchObject({ status: 202, body: { kind: 'copy' } });
  expect(await t.ended(again.body.id)).toMatchObject({ state: 'done' });
}, 60_000);
