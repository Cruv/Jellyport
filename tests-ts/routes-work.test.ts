// Work that stopped: check, again, another name and stop (task 3.2, decisions D and F).
import { afterEach, beforeEach, expect, it } from 'vitest';
import { MINUTE, startRoutes, uuid, type Routes } from './fixtures/routes.js';
import type { Need, NewAccount, WorkId } from '../server/http/answers.js';

let t: Routes;
beforeEach(async () => {
  t = await startRoutes({ timeoutMs: 400 });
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

it('checks an answer that never came, without sending it again', async () => {
  // It was made, and nobody heard of it; and the look afterwards fails too.
  const hold = t.world.inject({
    service: 'jellyfin',
    call: 'make_account',
    fault: { kind: 'hold' },
  });
  const id = await make('pepper_moth');
  await hold.met;
  const blind = t.world.inject({
    service: 'jellyfin',
    call: 'accounts',
    times: 20,
    fault: { kind: 'status', status: 503 },
  });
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
  blind.remove();
  const checked = await t.ask('POST /api/work/:id/check', ...about('pepper_moth', id));
  expect(checked).toMatchObject({ status: 202, body: { id } });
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
