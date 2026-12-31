// Moves and End Emby over HTTP, with both real nightly files: the app asks its helper, the helper
// reads the two backup folders of the world, and the copy is written from it (task 3.2).
import { afterAll, beforeAll, expect, it } from 'vitest';
import { MINUTE, startRoutes, uuid, type Routes } from './fixtures/routes.js';

let t: Routes;
beforeAll(async () => {
  t = await startRoutes({
    helper: true,
    prepare: (_change, world) => world.files.makeEmby(),
  });
  await t.signIn();
  await t.open();
  await t.everybody();
}, 30_000);
afterAll(async () => {
  await t?.close();
});
const id = (name: string) => t.person(name).id;
const account = (server: 'emby' | 'jellyfin', name: string) => t.account(server, name).id;
const marks = (name: string) => {
  const { id } = t.world.jellyfin.state.get(name);
  return t.writes().filter(({ call, target }) => call === 'set_marks' && target === id).length;
};

it('reads both files, and says so in the status', async () => {
  const status = async () => (await t.ask('GET /api/settings')).body.backups.status;
  /** Until this file was read. The other one may be on its way, and only one is at a time. */
  const read = async (file: 'jellyfin' | 'emby_history') => {
    const until = Date.now() + 20_000;
    for (;;) {
      const now = (await status())[file];
      if (now.last_good_at) return;
      if (!now.running) {
        const { status, body } = await t.ask('POST /api/backups/run', { file });
        if (status !== 200) expect(body).toMatchObject({ code: 'busy' });
      }
      if (Date.now() > until) throw new Error(JSON.stringify(now));
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };
  await read('jellyfin');
  await read('emby_history');
  expect(await status()).toMatchObject({ helper: true });
  expect(t.writes().map(({ call }) => call)).toEqual(['make_backup']);
}, 30_000);

it('copies one pair and makes one account in one tap, and offers the step after it', async () => {
  const page = await t.page('juniper');
  const [copy] = page.next.filter(({ code }) => code === 'copy');
  expect(copy).toMatchObject({ code: 'copy' });
  const pairs = [{ emby: account('emby', 'juniper'), jellyfin: account('jellyfin', 'juniper') }];
  const tapped = await t.tap('POST /api/people/:id/move', 'juniper', { pairs });
  expect(tapped).toMatchObject({ status: 202, body: { kind: 'copy' } });
  expect(await t.ended(tapped.body.id)).toMatchObject({ state: 'done' });
  expect(marks('juniper')).toBeGreaterThan(0);
  const after = await t.page('juniper');
  expect(after.next.map(({ code }) => code)).toEqual(['copy_again', 'end_emby']);

  // An account that is made and copied to in one go.
  const made = await t.tap('POST /api/people/:id/move', 'bramble', {
    pairs: [{ emby: account('emby', 'bramble'), jellyfin: { slot: 1, typed_name: null } }],
  });
  expect(made).toMatchObject({ status: 202, body: { kind: 'move' } });
  await t.ended(made.body.id);
  expect(t.world.jellyfin.state.get('bramble')).toBeDefined();
  t.writes();
}, 30_000);

it('refuses pairs that cannot be, are not theirs, or are not offered', async () => {
  const saved = t.saved();
  const move = async (name: string, pairs: unknown) =>
    (await t.tap('POST /api/people/:id/move', name, { pairs })).body;
  const emby = account('emby', 'fenwick');
  const jellyfin = account('jellyfin', 'fenwick');
  expect((await move('fenwick', [])).code).toBe('bad_request');
  expect(
    (
      await move('fenwick', [
        { emby, jellyfin },
        { emby, jellyfin },
      ])
    ).code,
  ).toBe('bad_request');
  // Two people's accounts cannot both be moved to one.
  const twice = [
    { emby, jellyfin },
    { emby: account('emby', 'fenwick_2'), jellyfin },
  ];
  expect((await move('fenwick', twice)).code).toBe('bad_request');
  const typed = [{ emby, jellyfin: { slot: 1, typed_name: 'no/good' } }];
  expect(await move('fenwick', typed)).toEqual({ code: 'name_not_valid', facts: { slot: 1 } });
  expect(await move('cobalt', [{ emby, jellyfin }])).toMatchObject({
    code: 'not_linked',
    facts: { account: { name: 'fenwick' } },
  });
  // The two servers the wrong way round.
  expect((await move('fenwick', [{ emby: jellyfin, jellyfin: emby }])).code).toBe('not_linked');
  // It is there: it is not made again.
  expect((await move('fenwick', [{ emby, jellyfin: { slot: 1, typed_name: null } }])).code).toBe(
    'changed',
  );
  expect(t.saved()).toEqual(saved);
  expect(t.writes()).toEqual([]);
});

it('ends Emby after a last copy, tells the person once, and is refused after that', async () => {
  const pairs = [{ emby: account('emby', 'juniper'), jellyfin: account('jellyfin', 'juniper') }];
  const end = (name: string, wanted: unknown, more: object = {}) =>
    t.tap('POST /api/people/:id/end-emby', name, { pairs: wanted, ...more });
  // Not copied yet, so there is no End Emby.
  const fenwick = [{ emby: account('emby', 'fenwick'), jellyfin: account('jellyfin', 'fenwick') }];
  expect((await end('fenwick', fenwick)).body.code).toBe('changed');
  expect((await end('fenwick', pairs)).body.code).toBe('not_linked');
  expect((await end('juniper', [])).body.code).toBe('bad_request');

  const request_id = uuid();
  const seen = t.seen('juniper');
  const ended = await end('juniper', pairs, { request_id, seen });
  expect(ended).toMatchObject({ status: 202, body: { kind: 'end_emby' } });
  // The last copy wants a file from after this tap. Emby is off as soon as that one is read.
  await t.until(() => t.account('emby', 'juniper').is_on === false);
  expect(t.world.emby.state.get('juniper').policy.IsDisabled).toBe(true);
  const { work } = await t.page('juniper');
  expect(work[0]).toMatchObject({ kind: 'end_emby' });
  expect((await end('juniper', pairs, { request_id, seen })).body.id).toBe(ended.body.id);
  expect((await end('juniper', pairs)).status).toBe(409);
  const calls = t.writes().map(({ call }) => call);
  expect(calls.filter((call) => call === 'set_policy')).toHaveLength(1);
  expect(calls.filter((call) => call === 'send_message')).toHaveLength(1);
}, 30_000);

it('stops an End Emby whose file never came, and asks only about somebody who still may watch', async () => {
  // Juniper's Emby went off above, and no file from after that has come. Bramble ends as well.
  const pairs = [{ emby: account('emby', 'bramble'), jellyfin: account('jellyfin', 'bramble') }];
  // Somebody turned it off in Emby a moment ago and Discord is switched off, so the work has
  // nothing to send before it waits.
  t.world.emby.state.get('bramble').policy.IsDisabled = true;
  const discord = t.records().setting('discord');
  const use = (on: boolean) =>
    t.records().change((change) => change.saveSetting('discord', { ...discord, on }));
  use(false);
  const ended = await t.tap('POST /api/people/:id/end-emby', 'bramble', { pairs });
  expect(ended.status).toBe(202);
  await t.until(() => t.work(ended.body.id).waits_for === 'next_emby_file');
  use(true);
  // It waits and has sent nothing, so the engine would stop it. But no page offers that.
  expect(
    t
      .records()
      .steps(ended.body.id)
      .map(({ sent_at }) => sent_at),
  ).toEqual(
    t
      .records()
      .steps(ended.body.id)
      .map(() => null),
  );
  const saved = t.saved();
  expect((await t.page('bramble')).by_hand.map(({ code }) => code)).not.toContain('stop_work');
  const stop = { seen: t.seen('bramble') };
  expect(await t.refused('POST /api/work/:id/stop', stop, { id: ended.body.id })).toMatchObject({
    status: 409,
    code: 'changed',
  });
  expect(t.saved()).toEqual(saved);
  // Bramble stops paying meanwhile; Juniper goes on.
  await t.losesPlan('bramble');
  t.later(73 * 60 * MINUTE);
  t.forget();
  await t.signIn();
  await t.ask('POST /api/refresh');
  await t.until(() => t.work(ended.body.id).state === 'stopped');
  const codes = async (name: string) =>
    (await t.page(name)).needs.map((need) =>
      need.code === 'work_stopped' ? [need.code, need.facts.refusal.code] : [need.code],
    );
  // Whoever still pays is asked about; somebody who does not is asked about the plan alone.
  expect(await codes('juniper')).toEqual([['work_stopped', 'history_not_ready']]);
  expect(await codes('bramble')).toEqual([['lost_plan']]);
  // It is not hidden: the work and the history say it. With free access it is asked about.
  expect((await t.page('bramble')).work[0]).toMatchObject({
    kind: 'end_emby',
    state: 'stopped',
    refusal: { code: 'history_not_ready' },
  });
  const free = { seen: t.seen('bramble'), request_id: uuid(), keep: 'free' };
  await t.ask('POST /api/people/:id/keep', free, { id: id('bramble') });
  expect(await codes('bramble')).toEqual([['work_stopped', 'history_not_ready']]);
}, 30_000);
