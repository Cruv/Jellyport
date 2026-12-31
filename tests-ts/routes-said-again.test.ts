/**
 * An answer of the owner that was lost on its way, and that he gives again (task S1; 7, "Sketch
 * check"): "leave it" is done and not `changed`, and a name typed again makes no second person. Over
 * HTTP against the whole app.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { NewWork, Occasion } from '../server/contracts.js';
import type { ItemResult, PersonSeen, Route } from '../server/http/answers.js';
import { ago, MINUTE, startRoutes, uuid, type Routes } from './fixtures/routes.js';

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
const id = (name: string) => t.person(name).id;
const codes = async (name: string) => (await t.page(name)).needs.map(({ code }) => code);
const people = (...names: string[]): PersonSeen[] =>
  names.map((name) => ({ person_id: id(name), seen: t.seen(name) }));
const results = (rows: readonly ItemResult[]) => rows.map(({ refusal }) => refusal?.code ?? null);

describe('"leave it" sent again', () => {
  const leave = async (question: 'lost_plan' | 'many_new', asked: readonly PersonSeen[]) => {
    const body = { request_id: uuid(), people: asked, question, answer: 'leave' };
    return results((await t.ask('POST /api/group', body)).body.results);
  };
  const one = (name: string, seen = t.seen(name)) =>
    t.ask('POST /api/people/:id/leave', { seen, question: 'lost_plan' }, { id: id(name) });

  it('is done for a group, and saves nothing more', async () => {
    await t.losesPlan('juniper');
    await t.losesPlan('blank_page');
    const asked = people('juniper', 'blank_page');
    expect(await leave('lost_plan', asked)).toEqual([null, null]);
    const saved = t.saved();
    expect(await leave('lost_plan', asked)).toEqual([null, null]);
    expect(t.saved()).toEqual(saved);
    // Only one of the first answers had arrived.
    await t.losesPlan('fenwick');
    const three = [...asked, ...people('fenwick')];
    expect(await leave('lost_plan', three)).toEqual([null, null, null]);
    expect(await codes('fenwick')).not.toContain('lost_plan');
    expect(t.writes()).toEqual([]);
  });

  it('is `changed` for whoever changed in between, and done for the others', async () => {
    await t.losesPlan('juniper');
    await t.losesPlan('blank_page');
    const asked = people('juniper', 'blank_page');
    expect(await leave('lost_plan', asked)).toEqual([null, null]);
    // Pays again, and loses it again: the same question about another occasion.
    await t.roles('juniper', 'sloop', 'verified', 'tos');
    t.later(MINUTE);
    await t.losesPlan('juniper');
    expect(await codes('juniper')).toContain('lost_plan');
    expect(await leave('lost_plan', asked)).toEqual(['changed', null]);
    expect(await codes('juniper')).toContain('lost_plan');
  });

  it('is done where the first one ended work that was held for it', async () => {
    t.make({
      kind: 'make',
      asked: { accounts: [{ slot: 1, typed_name: null }] },
      person_id: id('pepper_moth'),
      by: 'automatic',
      occasion: ago(MINUTE) as Occasion,
      held: true,
    } as NewWork);
    const asked = people('pepper_moth');
    expect(await leave('many_new', asked)).toEqual([null]);
    const saved = t.saved();
    expect(await leave('many_new', asked)).toEqual([null]);
    expect(t.saved()).toEqual(saved);
    // Another plan, so another number of accounts.
    const { seen } = asked[0]!;
    await t.roles('pepper_moth', 'sloop', 'verified', 'tos');
    expect(t.seen('pepper_moth')).not.toBe(seen);
    expect(await leave('many_new', asked)).toEqual(['changed']);
  });

  it('is `changed` for "many new people" from a page that showed no held work', async () => {
    const asked = people('pepper_moth');
    expect(await leave('many_new', asked)).toEqual(['changed']);
    const body = { seen: asked[0]!.seen, question: 'accounts_owed' };
    const at = { id: id('pepper_moth') };
    expect((await t.ask('POST /api/people/:id/leave', body, at)).status).toBe(200);
    const saved = t.saved();
    expect(await leave('many_new', asked)).toEqual(['changed']);
    expect((await t.ask('POST /api/people/:id/leave', body, at)).status).toBe(200);
    expect(t.saved()).toEqual(saved);
  });

  it('is done for one person, and `changed` after a real change', async () => {
    await t.losesPlan('juniper');
    const seen = t.seen('juniper');
    expect((await one('juniper', seen)).status).toBe(200);
    const saved = t.saved();
    const again = await one('juniper', seen);
    expect(again).toMatchObject({ status: 200, body: { person: { name: 'juniper' } } });
    expect(again.body.needs.map(({ code }) => code)).not.toContain('lost_plan');
    expect(t.saved()).toEqual(saved);
    const account = t.account('jellyfin', 'juniper');
    t.records().change((change) =>
      change.setAccountOn(account.id, { is_on: false, off_by: 'owner', off_at: ago(MINUTE) }),
    );
    expect(await one('juniper', seen)).toMatchObject({
      status: 409,
      body: { code: 'changed', facts: { seen: t.seen('juniper') } },
    });
  });
});

describe('a name typed again', () => {
  const add = (name: string, request_id = uuid()) =>
    t.ask('POST /api/people', { request_id, name });
  /** Refused, with nothing saved and nothing sent. */
  async function refused(name: string, code: string) {
    const saved = t.saved();
    t.writes();
    expect(await add(name)).toMatchObject({
      status: 409,
      body: { code, facts: { slot: 1, name } },
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(t.saved()).toEqual(saved);
    expect(t.writes()).toEqual([]);
  }

  it('is no second person, whether or not the first has an account by now', async () => {
    // Jellyfin says no, so this person never gets one.
    const no = t.world.inject({
      service: 'jellyfin',
      call: 'make_account',
      fault: { kind: 'status', status: 403 },
    });
    const request_id = uuid();
    const first = await add('grandpa_joe', request_id);
    expect(first.status).toBe(202);
    expect(await t.ended(first.body.work.id)).toMatchObject({ code: 'media_refused' });
    no.remove();
    await refused('grandpa_joe', 'name_taken');
    await refused('Grandpa_Joe', 'name_taken');
    // The lost answer asked for again with its own ID is the same person and the same work.
    const same = await add('grandpa_joe', request_id);
    expect(same).toMatchObject({
      status: 202,
      body: {
        person: { person: { id: first.body.person.person.id } },
        work: { id: first.body.work.id },
      },
    });
    const found = t.records().view().people;
    expect(found.filter(({ name }) => name.toLowerCase() === 'grandpa_joe')).toHaveLength(1);
  });

  /** The IDs of everybody of this name in the People list. */
  const listed = async (name: string) => {
    const { body } = await t.ask('GET /api/state');
    if (body.unchanged) throw new Error('It was not asked for.');
    return body.people.filter((one) => one.name === name).map((one) => one.id);
  };
  const matching = async (route: Route, body: object) => {
    const { seen } = (await t.ask('GET /api/matches')).body;
    expect((await t.ask(route, { seen, ...body })).status).toBe(200);
  };

  it('is free again once the owner has left a make that failed', async () => {
    const no = t.world.inject({
      service: 'jellyfin',
      call: 'make_account',
      fault: { kind: 'status', status: 403 },
    });
    const first = (await add('grandpa_joe')).body;
    await t.ended(first.work.id);
    no.remove();
    expect(await listed('grandpa_joe')).toEqual([first.person.person.id]);
    await refused('grandpa_joe', 'name_taken');
    const leave = {
      seen: t.seen('grandpa_joe'),
      question: 'work_stopped',
      work_id: first.work.id,
    };
    const at = { id: first.person.person.id };
    expect((await t.ask('POST /api/people/:id/leave', leave, at)).status).toBe(200);
    // Nobody can see this person now, so their name is nobody's.
    expect(await listed('grandpa_joe')).toEqual([]);
    const second = await add('grandpa_joe');
    expect(second.status).toBe(202);
    expect(second.body.person.person.id).not.toBe(first.person.person.id);
    expect(await t.ended(second.body.work.id)).toMatchObject({ state: 'done' });
    expect(await listed('grandpa_joe')).toEqual([second.body.person.person.id]);
    expect(t.account('jellyfin', 'grandpa_joe').person_id).toBe(second.body.person.person.id);
    await refused('grandpa_joe', 'name_taken');
  });

  it('is refused while the make of the first one is under way', async () => {
    const slow = t.world.inject({
      service: 'jellyfin',
      call: 'make_account',
      fault: { kind: 'hold' },
    });
    const first = (await add('grandpa_joe')).body;
    await slow.met;
    expect(await add('grandpa_joe')).toMatchObject({ status: 409, body: { code: 'name_taken' } });
    expect(await listed('grandpa_joe')).toEqual([first.person.person.id]);
    slow.release();
    expect(await t.ended(first.work.id)).toMatchObject({ state: 'done' });
    t.writes();
  });

  it('is free again once a wrong "not in Discord" was corrected', async () => {
    t.world.emby.state.add({ name: 'aunt_may' });
    await t.ask('POST /api/refresh');
    const { id: account } = t.account('emby', 'aunt_may');
    await matching('POST /api/matches/not-in-discord', { accounts: [account] });
    expect(await listed('aunt_may')).toHaveLength(1);
    await refused('aunt_may', 'name_taken');
    const links = [{ account, person_id: id('pepper_moth'), slot: 1 }];
    await matching('POST /api/matches/accept', { links });
    expect(t.account('emby', 'aunt_may').person_id).toBe(id('pepper_moth'));
    expect(await listed('aunt_may')).toEqual([]);
    expect((await add('aunt_may')).status).toBe(202);
    expect(await listed('aunt_may')).toHaveLength(1);
  });

  it('is free again after "not theirs" on somebody who was added by name', async () => {
    const first = (await add('grandpa_joe')).body;
    expect(await t.ended(first.work.id)).toMatchObject({ state: 'done' });
    const { id: account, account_id } = t.account('jellyfin', 'grandpa_joe');
    const at = { id: first.person.person.id };
    const body = { seen: t.seen('grandpa_joe'), account };
    expect((await t.ask('POST /api/people/:id/not-theirs', body, at)).status).toBe(200);
    expect(await listed('grandpa_joe')).toEqual([]);
    // Jellyfin still has the account, and then that is what is in the way.
    await refused('grandpa_joe', 'name_taken');
    t.world.jellyfin.state.accounts.delete(account_id);
    await t.ask('POST /api/refresh');
    expect((await add('grandpa_joe')).status).toBe(202);
  });

  it('is refused for a member, and for an account that Jellyfin has already', async () => {
    await refused('pepper_moth', 'name_is_member');
    await refused('PEPPER_MOTH', 'name_is_member');
    t.world.jellyfin.state.add({ name: 'found_later' });
    await t.ask('POST /api/refresh');
    expect(t.account('jellyfin', 'found_later').person_id).toBeNull();
    await refused('Found_Later', 'name_taken');
  });
});
