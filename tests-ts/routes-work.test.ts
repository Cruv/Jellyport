// Work that stopped: check, again, another name and stop (task 3.2, decisions D and F).
import { afterEach, beforeEach, expect, it } from 'vitest';
import { MINUTE, startRoutes, uuid, type Routes } from './fixtures/routes.js';
import type { Injected } from './fixtures/world.js';
import type { Need, NewAccount, WorkId } from '../server/http/answers.js';
import { IDLE_MS } from '../server/main.js';
import { CHECK_ANSWERS_WITHIN_MS } from '../server/work/engine.js';

let t: Routes;
beforeEach(async () => {
  // No test here is about an app that gives up waiting. A short time for that would make one of every
  // server that answers late on a busy machine.
  t = await startRoutes({ timeoutMs: 10_000 });
  await t.signIn();
  await t.open();
  await t.everybody();
});
afterEach(async () => {
  await t.close();
});
type Stopped = Extract<Need, { code: 'work_stopped' }>;
const stopped = async (name: string) =>
  (await t.page(name)).needs.find((need): need is Stopped => need.code === 'work_stopped');
const calls = (call: string) => t.writes().filter((write) => write.call === call).length;
const about = (name: string, id: WorkId, more: object = {}) =>
  [{ seen: t.seen(name), ...more }, { id }] as const;
const make = async (name: string, typed_name: string | null = null) => {
  const accounts: NewAccount[] = [{ slot: 1, typed_name: typed_name as NewAccount['typed_name'] }];
  const { status, body } = await t.tap('POST /api/people/:id/make-accounts', name, { accounts });
  expect(status).toBe(202);
  return body.id;
};

/** This write is done and its answer is lost, and from that moment on every look at it fails. */
function unheard(
  service: 'emby' | 'jellyfin',
  call: 'make_account' | 'set_policy',
  { status, ...look }: { readonly call?: 'accounts'; readonly status: number },
) {
  let blind: Injected | null = null;
  const begins = () => {
    blind = t.world.inject({ service, ...look, times: 99, fault: { kind: 'status', status } });
  };
  const lost = t.world.inject({ service, call, fault: { kind: 'lost' } });
  t.world.inject({ service, call, fault: { kind: 'meanwhile', when: 'after', do: begins } });
  return { lost, blind: () => blind! };
}

it('checks an answer that never came, without sending it again', async () => {
  // It was made, and nobody heard of it; and from then on the look fails too.
  const { lost, blind } = unheard('jellyfin', 'make_account', { call: 'accounts', status: 503 });
  const id = await make('pepper_moth');
  await lost.met;
  await t.until(() => t.work(id).state === 'checking');
  // The app looks by itself; the owner is asked when that has gone on for too long.
  expect(await stopped('pepper_moth')).toBeUndefined();
  t.later(31 * MINUTE);
  const asked = await stopped('pepper_moth');
  expect(asked).toMatchObject({ facts: { work_id: id, refusal: { code: 'result_unknown' } } });
  expect(asked!.answers).toEqual(['check', 'leave']);
  // Not known is not failed: it cannot be sent again.
  expect(
    await t.refused('POST /api/work/:id/again', ...about('pepper_moth', id, { names: null })),
  ).toMatchObject({ status: 409, code: 'changed' });
  blind().remove();
  const checked = await t.ask('POST /api/work/:id/check', ...about('pepper_moth', id));
  expect(checked).toMatchObject({ status: 202, body: { id } });
  // The tap is answered when it is known, whatever the app was looking at when it came.
  expect(t.records().steps(id)[0]).toMatchObject({ action: 'make_account', state: 'done' });
  expect(await t.ended(id)).toMatchObject({ state: 'done' });
  expect(calls('make_account')).toBe(1);
  // It is done, so there is nothing to check, to repeat or to stop.
  for (const route of ['check', 'again', 'stop'] as const)
    expect(
      await t.refused(
        `POST /api/work/:id/${route}`,
        ...about('pepper_moth', id, route === 'again' ? { names: null } : {}),
      ),
    ).toMatchObject({ status: 409, code: 'changed' });
});

it('answers a check before the app cuts a connection that is silent', () => {
  // The route itself needs some of the time: it asks who is signed in, and reads the page.
  expect(IDLE_MS - CHECK_ANSWERS_WITHIN_MS).toBeGreaterThanOrEqual(10_000);
});

it('takes another name, for the slots that were refused and no other', async () => {
  const id = await make('pepper_moth', 'admin');
  await t.until(() => t.work(id).state === 'stopped');
  const asked = await stopped('pepper_moth');
  expect(asked).toMatchObject({ facts: { refusal: { code: 'name_taken' } } });
  expect(asked!.answers).toContain('another_name');
  const again = (names: unknown) =>
    t.ask('POST /api/work/:id/again', ...about('pepper_moth', id, { names }));
  expect((await again([{ slot: 1, typed_name: 'a/b' }])).body).toEqual({
    code: 'name_not_valid',
    facts: { slot: 1 },
  });
  for (const names of [
    [],
    [{ slot: 2, typed_name: 'moth_two' }],
    [
      { slot: 1, typed_name: 'moth_one' },
      { slot: 2, typed_name: 'moth_two' },
    ],
  ])
    expect(await again(names)).toMatchObject({ status: 400, body: { code: 'bad_request' } });
  expect(await again([{ slot: 1, typed_name: 'moth_one' }])).toMatchObject({ status: 202 });
  expect(await t.ended(id)).toMatchObject({ state: 'done' });
  expect(t.world.jellyfin.state.get('moth_one')).toBeDefined();
  expect(calls('make_account')).toBe(1);
});

it('asks Discord again before it tries again, when Discord was the reason', async () => {
  await t.world.discord.stop();
  t.world.discord.gateway.disconnect();
  const id = await make('pepper_moth');
  await t.until(() => t.work(id).state === 'waiting' && t.work(id).waits_for === 'discord');
  // An hour of failed readings.
  t.later(61 * MINUTE);
  await t.ask('POST /api/refresh');
  await t.until(() => t.work(id).state === 'stopped');
  expect(await stopped('pepper_moth')).toMatchObject({
    facts: { refusal: { code: 'discord_offline' } },
  });
  const again = () =>
    t.ask('POST /api/work/:id/again', ...about('pepper_moth', id, { names: null }));
  // Still gone: it says so at once, and the work stays as it is.
  expect(await again()).toMatchObject({ status: 502, body: { code: 'discord_offline' } });
  expect(t.work(id).state).toBe('stopped');
  await t.world.discord.start();
  await t.until(async () => (await again()).status === 202, 12_000);
  expect(await t.ended(id)).toMatchObject({ state: 'done' });
}, 40_000);

it('stops work that waits and has sent nothing', async () => {
  const blind = t.world.inject({
    service: 'jellyfin',
    call: 'accounts',
    times: 20,
    fault: { kind: 'status', status: 503 },
  });
  const id = await make('pepper_moth');
  await t.until(() => t.work(id).state === 'waiting' && t.work(id).waits_for === 'jellyfin');
  const { by_hand } = await t.page('pepper_moth');
  expect(by_hand).toEqual([{ code: 'stop_work', facts: { work_id: id, kind: 'make' } }]);
  const stop = await t.ask('POST /api/work/:id/stop', ...about('pepper_moth', id));
  expect(stop).toMatchObject({ status: 202, body: { id } });
  expect(await t.ended(id)).toMatchObject({ state: 'stopped', code: 'stopped_by_owner' });
  blind.remove();
  await t.ask('POST /api/refresh');
  expect(calls('make_account')).toBe(0);
  // Made work can no longer be stopped, and work that sends cannot be.
  const hold = t.world.inject({
    service: 'jellyfin',
    call: 'make_account',
    fault: { kind: 'hold' },
  });
  const other = await make('pepper_moth');
  await hold.met;
  const late = await t.refused('POST /api/work/:id/stop', ...about('pepper_moth', other));
  expect(late).toMatchObject({ status: 409, code: 'changed' });
  hold.release();
  expect(await t.ended(other)).toMatchObject({ state: 'done' });
});

it('leaves stopped work, and refuses an ID that is not there', async () => {
  const id = await make('pepper_moth', 'juniper');
  await t.until(() => t.work(id).state === 'stopped');
  const body = { seen: t.seen('pepper_moth'), question: 'work_stopped', work_id: id };
  const at = { id: t.person('pepper_moth').id };
  const left = await t.ask('POST /api/people/:id/leave', body, at);
  expect(left.status).toBe(200);
  expect(left.body.needs.map(({ code }) => code)).not.toContain('work_stopped');
  for (const route of ['check', 'again', 'stop'] as const)
    expect(
      await t.refused(
        `POST /api/work/:id/${route}`,
        ...about('pepper_moth', 9999 as WorkId, route === 'again' ? { names: null } : {}),
      ),
    ).toMatchObject({ status: 404, code: 'not_found' });
  expect((await t.refused('POST /api/work/:id/check', {}, { id })).code).toBe('bad_request');
  expect((await t.refused('POST /api/work/:id/stop', { seen: uuid(), x: 1 }, { id })).code).toBe(
    'bad_request',
  );
});

/** Refused as `changed`, with nothing saved and nothing sent. */
async function changesNothing(asked: () => Promise<{ status: number; body: unknown }>) {
  const saved = t.saved();
  const calls = t.world.calls.length;
  t.writes();
  expect(await asked()).toMatchObject({ status: 409, body: { code: 'changed' } });
  // An engine that took it would begin at once.
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(t.saved()).toEqual(saved);
  expect(t.writes()).toEqual([]);
  return t.world.calls.slice(calls);
}
const leave = async (name: string, id: WorkId) => {
  const body = { seen: t.seen(name), question: 'work_stopped', work_id: id };
  const left = await t.ask('POST /api/people/:id/leave', body, { id: t.person(name).id });
  expect(left.status).toBe(200);
};

it('does not check work that is no longer asked about, though the engine could', async () => {
  const accounts = [t.account('emby', 'fenwick').id];
  // Not 503, which is asked three times, so that a look of before would still go on.
  const { lost, blind } = unheard('emby', 'set_policy', { status: 500 });
  const off = await t.tap('POST /api/people/:id/turn-off', 'fenwick', { accounts });
  const { id } = off.body;
  await lost.met;
  await t.until(() => t.work(id).state === 'checking');
  // The engine looks once by itself. That one is over before anything is counted.
  await t.until(() => blind().hits > 0 && t.world.calls.every(({ state }) => state !== 'open'));
  t.later(31 * MINUTE);
  expect((await stopped('fenwick'))!.answers).toContain('check');
  await leave('fenwick', id);
  expect(await stopped('fenwick')).toBeUndefined();
  const read = await changesNothing(() =>
    t.ask('POST /api/work/:id/check', ...about('fenwick', id)),
  );
  // Not even looked at.
  expect(read.filter(({ service }) => service === 'emby')).toEqual([]);
  blind().remove();
});

it('takes `again` and another name only while the question has that answer', async () => {
  const again = (id: WorkId, names: unknown) => () =>
    t.ask('POST /api/work/:id/again', ...about('pepper_moth', id, { names }));
  const other = [{ slot: 1, typed_name: 'moth_one' }];
  const id = await make('pepper_moth', 'admin');
  await t.until(() => t.work(id).state === 'stopped');
  expect((await stopped('pepper_moth'))!.answers).toEqual(['again', 'another_name', 'leave']);
  // Asked, but without these answers: without a template nobody is made. The engine would begin.
  const jellyfin = t.records().setting('jellyfin');
  if (jellyfin.state !== 'connected') throw new Error('Not connected.');
  const template = (template_id: typeof jellyfin.template_id) =>
    t.records().change((change) => change.saveSetting('jellyfin', { ...jellyfin, template_id }));
  template(null);
  expect((await stopped('pepper_moth'))!.answers).toEqual(['leave']);
  await changesNothing(again(id, null));
  await changesNothing(again(id, other));
  // Offered again, and then left: it is not asked about at all.
  template(jellyfin.template_id);
  expect((await stopped('pepper_moth'))!.answers).toContain('another_name');
  await leave('pepper_moth', id);
  await changesNothing(again(id, null));
  await changesNothing(again(id, other));
});

it('begins nothing for an owner who signed out while Discord was read', async () => {
  const refused = t.world.inject({
    service: 'discord',
    call: 'member',
    times: 99,
    fault: { kind: 'status', status: 403 },
  });
  const id = await make('pepper_moth');
  await t.until(() => t.work(id).waits_for === 'discord');
  // An hour of failed readings.
  t.later(61 * MINUTE);
  await t.ask('POST /api/refresh');
  await t.until(() => t.work(id).state === 'stopped');
  expect(await stopped('pepper_moth')).toMatchObject({
    facts: { refusal: { code: 'discord_refused' } },
  });
  refused.remove();
  const reading = t.world.inject({ service: 'discord', call: 'roles', fault: { kind: 'hold' } });
  const again = t.ask('POST /api/work/:id/again', ...about('pepper_moth', id, { names: null }));
  await reading.met;
  await t.ask('POST /api/logout', {});
  const before = t.work(id);
  reading.release();
  expect(await again).toMatchObject({ status: 401, body: { code: 'signed_out' } });
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(t.work(id)).toEqual(before);
  expect(t.writes()).toEqual([]);
});

it('tells the owner once of an account that came late, and then goes on', async () => {
  const lost = t.world.inject({
    service: 'jellyfin',
    call: 'make_account',
    fault: { kind: 'lost', applied: false },
  });
  const id = await make('pepper_moth', 'moth_one');
  await lost.met;
  await t.until(() => t.work(id).state === 'checking');
  // Two looks, and the second is long enough after the request: nothing came of it. The time is not
  // moved before the first one is over, or that one would say when to look again.
  await t.until(() => {
    const [step] = t.records().steps(id);
    return step?.action === 'make_account' && step.facts.absent_at !== null;
  });
  t.later(8 * MINUTE);
  await t.ask('POST /api/refresh');
  await t.until(() => t.work(id).state === 'stopped');
  expect(t.work(id).code).toBe('no_effect');
  t.world.jellyfin.state.add({ name: 'moth_one' }, 'landed-late-1');
  const again = async (names: unknown) => {
    const { status } = await t.ask(
      'POST /api/work/:id/again',
      ...about('pepper_moth', id, { names }),
    );
    expect(status).toBe(202);
    await t.until(() => ['stopped', 'done'].includes(t.work(id).state));
    return t.work(id).code ?? t.work(id).state;
  };
  expect(await again(null)).toBe('name_appeared');
  expect(await again([{ slot: 1, typed_name: 'moth_two' }])).toBe('done');
});
