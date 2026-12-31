// The owner's taps on one person, over HTTP against the whole app (task 3.2, decision E).
import { afterEach, beforeEach, expect, it } from 'vitest';
import { MINUTE, startRoutes, uuid, type Routes } from './fixtures/routes.js';
import type { ItemResult } from '../server/http/answers.js';

let t: Routes;
beforeEach(async () => {
  t = await startRoutes();
  await t.signIn();
  await t.open();
  await t.everybody();
});
afterEach(async () => {
  await t.close();
});
const calls = () => t.writes().map(({ call }) => call);
const id = (name: string) => t.person(name).id;
const account = (server: 'emby' | 'jellyfin', name: string) => t.account(server, name).id;

it('makes the accounts that a person is owed, and sends each login', async () => {
  const before = await t.page('pepper_moth');
  expect(before.needs.map(({ code }) => code)).toEqual(['accounts_owed']);
  const accounts = [
    { slot: 1, typed_name: null },
    { slot: 2, typed_name: 'moth_guest' },
  ];
  const { status, body } = await t.tap('POST /api/people/:id/make-accounts', 'pepper_moth', {
    accounts,
  });
  expect(status).toBe(202);
  expect(body).toMatchObject({ kind: 'make', by: 'owner', person_id: id('pepper_moth') });
  expect(await t.ended(body.id)).toMatchObject({ state: 'done', code: null });
  expect(t.world.jellyfin.state.get('moth_guest')).toBeDefined();
  expect(calls().filter((call) => call === 'make_account' || call === 'send_message')).toEqual([
    'make_account',
    'send_message',
    'make_account',
    'send_message',
  ]);
  // Nothing is left to make, so the same tap from another page is refused.
  const again = await t.tap('POST /api/people/:id/make-accounts', 'pepper_moth', { accounts });
  expect(again).toMatchObject({ status: 409, body: { code: 'changed' } });
  // The page shows the work with the names, and no login anywhere.
  const page = await t.page('pepper_moth');
  expect(page.work[0]!.steps.map((step) => [step.action, step.state, step.account])).toEqual([
    ['make_account', 'done', 'pepper_moth'],
    ['apply_template', 'done', 'pepper_moth'],
    ['send_login', 'done', 'pepper_moth'],
    ['make_account', 'done', 'moth_guest'],
    ['apply_template', 'done', 'moth_guest'],
    ['send_login', 'done', 'moth_guest'],
  ]);
});

it('refuses slots and names that cannot be, and never repeats a name', async () => {
  const saved = t.saved();
  const tap = (accounts: unknown) =>
    t.tap('POST /api/people/:id/make-accounts', 'pepper_moth', { accounts });
  expect((await tap([])).body).toEqual({ code: 'bad_request', facts: {} });
  const twice = { slot: 1, typed_name: null };
  expect((await tap([twice, twice])).body).toEqual({ code: 'bad_request', facts: {} });
  const bad = await tap([{ slot: 2, typed_name: 'guest/<script>' }]);
  expect(bad.status).toBe(400);
  expect(bad.body).toEqual({ code: 'name_not_valid', facts: { slot: 2 } });
  // Above the plan: it is not offered.
  expect((await tap([{ slot: 3, typed_name: null }])).body.code).toBe('changed');
  expect(t.saved()).toEqual(saved);
  expect(calls()).toEqual([]);
});

it('answers a repeated request with the first result, and does nothing twice', async () => {
  const request_id = uuid();
  const seen = t.seen('pepper_moth');
  const accounts = [{ slot: 1, typed_name: null }];
  const tap = (body: object) =>
    t.tap('POST /api/people/:id/make-accounts', 'pepper_moth', { seen, request_id, ...body });
  // Two taps at once, with the same old `seen`, and one more after it is done.
  const both = await Promise.all([tap({ accounts }), tap({ accounts })]);
  expect(both.map(({ status }) => status)).toEqual([202, 202]);
  expect(both[1]!.body.id).toBe(both[0]!.body.id);
  await t.ended(both[0]!.body.id);
  const later = await tap({ accounts });
  expect(later).toMatchObject({ status: 202, body: { id: both[0]!.body.id, state: 'done' } });
  expect(calls().filter((call) => call === 'make_account')).toHaveLength(1);
  // Other content under the same ID, and another action.
  const work_id = both[0]!.body.id;
  const other = await tap({ accounts: [{ slot: 2, typed_name: null }] });
  expect(other).toMatchObject({ status: 409, body: { code: 'different_request' } });
  expect(other.body.facts).toEqual({ work_id });
  const off = await t.tap('POST /api/people/:id/turn-off', 'pepper_moth', {
    request_id,
    accounts: [account('jellyfin', 'pepper_moth')],
  });
  expect(off.body).toEqual({ code: 'different_request', facts: { work_id } });
});

it('knows the same request in capitals too', async () => {
  const request_id = uuid();
  const accounts = [{ slot: 1, typed_name: null }];
  const tap = (id: string) =>
    t.tap('POST /api/people/:id/make-accounts', 'pepper_moth', { accounts, request_id: id });
  const first = await tap(request_id.toUpperCase());
  expect(first.status).toBe(202);
  await t.ended(first.body.id);
  for (const id of [request_id, request_id.toUpperCase()])
    expect(await tap(id)).toMatchObject({ status: 202, body: { id: first.body.id } });
  const add = async (id: string) =>
    (await t.ask('POST /api/people', { request_id: id, name: 'grandpa_joe' })).status;
  const other = uuid();
  expect([await add(other), await add(other.toUpperCase())]).toEqual([202, 202]);
  const { people } = t.records().view();
  expect(people.filter(({ name }) => name.startsWith('grandpa'))).toHaveLength(1);
});

it('takes only a UUID as a request, so that nobody can name the work of another answer', async () => {
  const accounts = [{ slot: 1, typed_name: null }];
  for (const request_id of ['1', `keep:${uuid()}`, uuid() + ' ', '', 5, null])
    expect(
      (await t.tap('POST /api/people/:id/make-accounts', 'pepper_moth', { accounts, request_id }))
        .body,
    ).toEqual({ code: 'bad_request', facts: {} });
  const name = 'somebody_new';
  expect((await t.refused('POST /api/people', { request_id: `keep:${uuid()}`, name })).code).toBe(
    'bad_request',
  );
  expect(calls()).toEqual([]);
});

it('turns accounts off by hand and on again, and refuses while there is other work', async () => {
  const accounts = [account('jellyfin', 'old_tide')];
  const off = await t.tap('POST /api/people/:id/turn-off', 'old_tide', { accounts });
  expect(off).toMatchObject({ status: 202, body: { kind: 'turn_off' } });
  await t.ended(off.body.id);
  expect(t.account('jellyfin', 'old_tide')).toMatchObject({ is_on: false, off_by: 'owner' });
  expect(t.work(off.body.id).facts.asked).toEqual({ accounts, because: 'owner' });
  expect(t.world.jellyfin.state.get('old_tide').policy.IsDisabled).toBe(true);
  // It is off: nothing to turn off, and without a plan nothing to turn on.
  for (const route of ['turn-off', 'turn-on'] as const)
    expect((await t.tap(`POST /api/people/:id/${route}`, 'old_tide', { accounts })).body.code).toBe(
      'changed',
    );

  const wood = [account('emby', 'driftwood'), account('jellyfin', 'driftwood')];
  const hold = t.world.inject({ service: 'emby', call: 'set_policy', fault: { kind: 'hold' } });
  const on = await t.tap('POST /api/people/:id/turn-on', 'driftwood', { accounts: wood });
  expect(on.status).toBe(202);
  await hold.met;
  const busy = await t.tap('POST /api/people/:id/turn-on', 'driftwood', { accounts: wood });
  expect(busy).toMatchObject({
    status: 409,
    body: { code: 'busy', facts: { work_id: on.body.id } },
  });
  hold.release();
  expect(await t.ended(on.body.id)).toMatchObject({ state: 'done' });
  expect(calls()).toEqual(['set_policy', 'set_policy', 'set_policy']);
});

it('refuses accounts that are not theirs, and an empty or repeated list', async () => {
  const saved = t.saved();
  const theirs = account('jellyfin', 'old_tide');
  const other = account('jellyfin', 'juniper');
  for (const route of ['POST /api/people/:id/turn-off', 'POST /api/people/:id/turn-on'] as const) {
    const wrong = await t.tap(route, 'old_tide', { accounts: [other] });
    expect(wrong).toMatchObject({
      status: 409,
      body: { code: 'not_linked', facts: { account: { id: other, name: 'juniper' } } },
    });
    expect((await t.tap(route, 'old_tide', { accounts: [9999] })).body).toEqual({
      code: 'not_linked',
      facts: { account: null },
    });
    for (const accounts of [[], [theirs, theirs]])
      expect((await t.tap(route, 'old_tide', { accounts })).body.code).toBe('bad_request');
  }
  const nobody = { seen: t.seen('old_tide'), request_id: uuid(), accounts: [theirs] };
  expect(await t.refused('POST /api/people/:id/turn-off', nobody, { id: 9999 })).toMatchObject({
    status: 404,
    code: 'not_found',
  });
  expect(t.saved()).toEqual(saved);
});

it('a turn-off while a lost plan is asked about is the plan, and only for the accounts asked', async () => {
  // A household of a payer: one account the plan covers, and one that somebody else turned off.
  await t.losesPlan('juniper');
  const page = await t.page('juniper');
  const [need] = page.needs;
  expect(need).toMatchObject({ code: 'lost_plan', facts: { why: 'late' } });
  expect(need!.answers).toContain('turn_off');
  expect(page.by_hand.map(({ code }) => code)).not.toContain('turn_off');
  const accounts = [account('emby', 'juniper'), account('jellyfin', 'juniper')];
  const off = await t.tap('POST /api/people/:id/turn-off', 'juniper', { accounts });
  await t.ended(off.body.id);
  expect(t.work(off.body.id).facts.asked).toEqual({ accounts, because: 'plan' });
  expect(t.account('emby', 'juniper').off_by).toBe('plan');
  // Paying again asks, and does nothing by itself.
  await t.roles('juniper', 'sloop', 'verified', 'tos');
  expect((await t.page('juniper')).needs.map(({ code }) => code)).toEqual(['qualifies_again']);
  const on = await t.tap('POST /api/people/:id/turn-on', 'juniper', { accounts });
  expect(await t.ended(on.body.id)).toMatchObject({ state: 'done' });
  expect(t.account('emby', 'juniper').is_on).toBe(true);
});

it('a turn-off while Discord refuses to be read is by hand, though a lost plan is asked about', async () => {
  await t.losesPlan('juniper');
  const refused = t.world.inject({
    service: 'discord',
    call: 'roles',
    times: 99,
    fault: { kind: 'status', status: 403 },
  });
  await t.ask('POST /api/refresh');
  expect(t.records().view().readings.discord).toMatchObject({ code: 'discord_refused' });
  // By the plan nobody can be turned off now, so the question does not offer it.
  const page = await t.page('juniper');
  expect(page.needs).toMatchObject([{ code: 'lost_plan', answers: ['give_free', 'leave'] }]);
  const accounts = [account('emby', 'juniper'), account('jellyfin', 'juniper')];
  const off = await t.tap('POST /api/people/:id/turn-off', 'juniper', { accounts });
  expect(off.status).toBe(202);
  expect(await t.ended(off.body.id)).toMatchObject({
    state: 'done',
    code: null,
    facts: { asked: { accounts, because: 'owner' } },
  });
  for (const server of ['emby', 'jellyfin'] as const)
    expect(t.account(server, 'juniper')).toMatchObject({ is_on: false, off_by: 'owner' });
  refused.remove();
});

it('refuses an account that the question about a smaller plan does not name', async () => {
  await t.roles('fenwick', 'sloop', 'verified', 'tos');
  t.later(16 * MINUTE);
  await t.ask('POST /api/refresh');
  const [need] = (await t.page('fenwick')).needs;
  expect(need).toMatchObject({ code: 'lost_plan' });
  const named = [account('emby', 'fenwick_2'), account('emby', 'fenwick_3')];
  expect(need!.code === 'lost_plan' && need!.facts.accounts.map((one) => one.id)).toEqual(named);
  const saved = t.saved();
  const covered = [account('emby', 'fenwick')];
  const no = await t.tap('POST /api/people/:id/turn-off', 'fenwick', { accounts: covered });
  expect(no).toMatchObject({ status: 409, body: { code: 'changed' } });
  expect(t.saved()).toEqual(saved);
  const off = await t.tap('POST /api/people/:id/turn-off', 'fenwick', { accounts: named });
  await t.ended(off.body.id);
  expect(t.account('emby', 'fenwick').is_on).toBe(true);
  expect(t.account('emby', 'fenwick_2')).toMatchObject({ is_on: false, off_by: 'plan' });
});

it('gives free access and ends it, once for each request', async () => {
  const request_id = uuid();
  const seen = t.seen('old_tide');
  const give = () =>
    t.ask('POST /api/people/:id/keep', { seen, request_id, keep: 'free' }, { id: id('old_tide') });
  const given = await give();
  expect(given).toMatchObject({
    status: 202,
    body: { work: null, person: { person: { keep: 'free' } } },
  });
  expect((await give()).status).toBe(202);
  const history = (await t.page('old_tide')).history.map(({ code }) => code);
  expect(history.filter((code) => code === 'keep_changed')).toHaveLength(1);

  const end = await t.ask(
    'POST /api/people/:id/keep',
    { seen: t.seen('old_tide'), request_id: uuid(), keep: 'plan' },
    { id: id('old_tide') },
  );
  expect(end.body.work).toMatchObject({ kind: 'turn_off' });
  await t.ended(end.body.work!.id);
  expect(t.account('jellyfin', 'old_tide')).toMatchObject({ is_on: false, off_by: 'plan' });
  const old = { seen, request_id: uuid(), keep: 'free' };
  expect(await t.refused('POST /api/people/:id/keep', old, { id: id('old_tide') })).toMatchObject({
    status: 409,
    code: 'changed',
    facts: { seen: t.seen('old_tide') },
  });
});

it('leaves a question, and refuses one that is not asked', async () => {
  const leave = (question: string, more: object = {}) =>
    t.ask(
      'POST /api/people/:id/leave',
      { seen: t.seen('pepper_moth'), question, ...more },
      { id: id('pepper_moth') },
    );
  expect(await leave('lost_plan')).toMatchObject({ status: 409, body: { code: 'changed' } });
  expect(await leave('many_new')).toMatchObject({ status: 400, body: { code: 'bad_request' } });
  expect(await leave('work_stopped')).toMatchObject({ status: 400 });
  expect(await leave('accounts_owed', { work_id: 1 })).toMatchObject({ status: 400 });
  const left = await leave('accounts_owed');
  expect(left).toMatchObject({ status: 200, body: { needs: [] } });
  expect(left.body.history[0]).toMatchObject({
    code: 'question_left',
    facts: { question: 'accounts_owed' },
  });
  // It is left already, so the same answer is done and is not written twice.
  const lines = t.records().history({ before: null, person_id: null, find: null, limit: 9 });
  expect(await leave('accounts_owed')).toMatchObject({ status: 200, body: { needs: [] } });
  expect(t.records().history({ before: null, person_id: null, find: null, limit: 9 })).toEqual(
    lines,
  );
});

it('unlinks an account, and never offers it to them again', async () => {
  const body = { seen: t.seen('cobalt'), account: account('emby', 'Cobalt') };
  const at = { id: id('cobalt') };
  const done = await t.ask('POST /api/people/:id/not-theirs', body, at);
  expect(done).toMatchObject({ status: 200, body: { person: { accounts: [] } } });
  // A second tap of the same page does no harm.
  expect((await t.refused('POST /api/people/:id/not-theirs', body, at)).code).toBe('changed');
  const { rest, guesses } = (await t.ask('GET /api/matches')).body;
  expect(guesses).toEqual([]);
  expect(rest.map(({ name }) => name)).toContain('Cobalt');
  const twice = { ...body, seen: t.seen('cobalt') };
  expect((await t.refused('POST /api/people/:id/not-theirs', twice, at)).code).toBe('not_linked');
});

it('sends, shows and deletes a kept login, only while it is asked about', async () => {
  // Discord does not let the bot write to this one.
  const made = await t.tap('POST /api/people/:id/make-accounts', 'shut_door', {
    accounts: [{ slot: 1, typed_name: null }],
  });
  await t.ended(made.body.id);
  const at = { id: id('shut_door') };
  const own = account('jellyfin', 'shut_door');
  const asked = async () =>
    (await t.page('shut_door')).needs.map(({ code, answers }) => [code, answers]);
  expect(await asked()).toEqual([['login_undelivered', ['send', 'show', 'received']]]);

  const show = (body: object) =>
    t.ask('POST /api/people/:id/login/show', { seen: t.seen('shut_door'), ...body }, at);
  const shown = await show({ account: own });
  expect(shown).toMatchObject({
    status: 200,
    body: { name: 'shut_door', public_url: 'https://watch.example.test', still_kept: true },
  });
  const { password } = shown.body;
  expect(await t.canSignIn('shut_door', password)).toBe(true);
  expect((await show({ account: own })).body.password).toBe(password);
  expect(await show({ account: account('jellyfin', 'juniper') })).toMatchObject({
    status: 409,
    body: { code: 'not_linked' },
  });
  // In no other answer.
  for (const { text } of [
    await t.ask('GET /api/state'),
    await t.ask('GET /api/people/:id', undefined, at),
    await t.ask('GET /api/history'),
    await t.ask('GET /api/settings'),
  ])
    expect(text).not.toContain(password);
  expect(t.log.join('\n')).not.toContain(password);

  // Sending it again is refused again, and it is still kept.
  const sent = await t.tap('POST /api/people/:id/login/send', 'shut_door', { account: own });
  expect(sent).toMatchObject({ status: 202, body: { kind: 'send_login' } });
  await t.ended(sent.body.id);
  expect((await asked())[0]![0]).toBe('login_undelivered');
  t.world.discord.gateway.refused.clear();
  const again = await t.tap('POST /api/people/:id/login/send', 'shut_door', { account: own });
  await t.ended(again.body.id);
  expect(await asked()).toEqual([]);
  // Delivered: there is nothing to send, to show or to delete.
  for (const route of ['send', 'show', 'received'] as const) {
    const body = {
      seen: t.seen('shut_door'),
      account: own,
      ...(route === 'send' && { request_id: uuid() }),
    };
    expect(await t.refused(`POST /api/people/:id/login/${route}`, body, at)).toMatchObject({
      status: 409,
      code: 'changed',
    });
  }
});

it('neither shows nor deletes a login that open work still sends', async () => {
  const sending = t.world.inject({
    service: 'discord',
    call: 'open_chat',
    fault: { kind: 'hold' },
  });
  const made = await t.tap('POST /api/people/:id/make-accounts', 'pepper_moth', {
    accounts: [{ slot: 1, typed_name: null }],
  });
  await sending.met;
  // It is kept and the account is ready, so only the question is missing.
  const own = account('jellyfin', 'pepper_moth');
  expect(t.records().view().logins).toMatchObject([{ account_id: own }]);
  expect(t.account('jellyfin', 'pepper_moth').set_up_at).not.toBeNull();
  expect((await t.page('pepper_moth')).needs).toEqual([]);
  const saved = t.saved();
  const at = { id: id('pepper_moth') };
  for (const route of ['show', 'received'] as const) {
    const body = { seen: t.seen('pepper_moth'), account: own };
    const answer = await t.ask(`POST /api/people/:id/login/${route}`, body, at);
    expect([route, answer.status, answer.body]).toMatchObject([route, 409, { code: 'changed' }]);
    expect(answer.text).not.toContain('password');
  }
  expect(t.saved()).toEqual(saved);
  sending.release();
  expect(await t.ended(made.body.id)).toMatchObject({ state: 'done' });
});

it('deletes a login when the owner says they have it', async () => {
  const made = await t.tap('POST /api/people/:id/make-accounts', 'shut_door', {
    accounts: [{ slot: 1, typed_name: null }],
  });
  await t.ended(made.body.id);
  const body = { seen: t.seen('shut_door'), account: account('jellyfin', 'shut_door') };
  const at = { id: id('shut_door') };
  const done = await t.ask('POST /api/people/:id/login/received', body, at);
  expect(done).toMatchObject({ status: 200, body: { needs: [] } });
  expect(done.body.history[0]!.code).toBe('login_received');
  expect((await t.refused('POST /api/people/:id/login/received', body, at)).code).toBe('changed');
  expect(t.records().view().logins).toEqual([]);
});

it('adds somebody who is not in Discord, once for each request', async () => {
  const body = { request_id: uuid(), name: 'grandpa_joe' };
  const [one, two] = await Promise.all([
    t.ask('POST /api/people', body),
    t.ask('POST /api/people', body),
  ]);
  expect(one).toMatchObject({
    status: 202,
    body: { person: { person: { name: 'grandpa_joe', keep: 'free', in_discord: false } } },
  });
  expect(two.body.work.id).toBe(one.body.work.id);
  await t.ended(one.body.work.id);
  expect(await t.refused('POST /api/people', { ...body, name: 'grandpa_jim' })).toMatchObject({
    code: 'different_request',
    facts: { work_id: one.body.work.id },
  });
  expect(await t.refused('POST /api/people', { request_id: uuid(), name: ' x ' })).toMatchObject({
    status: 400,
    code: 'name_not_valid',
  });
  expect(
    t
      .records()
      .view()
      .people.filter(({ name }) => name.startsWith('grandpa')),
  ).toHaveLength(1);
  expect(calls().filter((call) => call === 'make_account')).toHaveLength(1);
});

it('answers for several people with a result for each', async () => {
  await t.losesPlan('juniper');
  await t.losesPlan('blank_page');
  const request_id = uuid();
  const people = ['juniper', 'blank_page', 'marlowe'].map((name) => ({
    person_id: id(name),
    seen: t.seen(name),
  }));
  people.push({ person_id: id('bramble'), seen: t.seen('marlowe') });
  const body = { request_id, people, question: 'lost_plan', answer: 'turn_off' };
  const all = await t.ask('POST /api/group', body);
  expect(all.status).toBe(202);
  const brief = ({ work, refusal }: ItemResult) => work?.kind ?? refusal?.code;
  expect(all.body.results.map(brief)).toEqual(['turn_off', 'turn_off', 'changed', 'changed']);
  const ids = all.body.results.slice(0, 2).map(({ work }) => work!.id);
  for (const one of ids)
    expect((await t.ended(one)).facts.asked).toMatchObject({ because: 'plan' });
  // The same tap again: the same work, and nothing more is done.
  const repeat = await t.ask('POST /api/group', body);
  expect(repeat.body.results.slice(0, 2).map(({ work }) => work!.id)).toEqual(ids);
  expect(calls()).toEqual(['set_policy', 'set_policy', 'set_policy']);
  for (const wrong of [
    { ...body, people: [] },
    { ...body, people: [people[0], people[0]] },
    { ...body, question: 'many_new' },
    { ...body, question: 'accounts_owed', answer: 'leave' },
  ])
    expect((await t.refused('POST /api/group', wrong)).code).toBe('bad_request');
});
