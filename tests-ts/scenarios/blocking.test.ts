// The eight findings of the first design review that blocked building, B1 to B8, each run against the
// whole app (task 3.4). See docs/rewrite/design/05-architecture-attack.md, and section 7 of the
// design for the rule that closed each of them.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { PretendRole } from '../../server/demo.js';
import type { DiscordId } from '../../server/http/answers.js';
import { HOUR, startScenario, uuid, type Scenario, type ScenarioOptions } from './scenario.js';

let s: Scenario;
afterEach(async () => {
  await s.close();
});
const start = async (options: ScenarioOptions = {}) => {
  s = await startScenario(options);
};

const made = () => s.world.writes.filter(({ call }) => call === 'make_account').length;

describe('B1. A make without an answer, and then a restart', () => {
  // A container that is killed has no time to write down that it does not know what came of it.
  it('ends with one account, whose login works and arrives', async () => {
    await start();
    const { data } = s.world.folders;
    const answer = s.world.inject({
      service: 'jellyfin',
      call: 'make_account',
      fault: { kind: 'hold' },
    });
    const accounts = [{ slot: 1, typed_name: null }];
    const { body } = await s.t.tap('POST /api/people/:id/make-accounts', 'pepper_moth', {
      accounts,
    });
    await answer.met;
    await s.kill();
    // Jellyfin made it, and nobody here knows yet. What only we know is in the files, unreadable.
    expect(s.world.jellyfin.state.find('pepper_moth')).toBeDefined();
    expect(s.t.work(body.id).state).toBe('running');
    expect(s.t.records().steps(body.id)[0]).toMatchObject({
      action: 'make_account',
      state: 'sent',
    });
    const files = readdirSync(data)
      .filter((name) => name.startsWith('jellyport-1.db'))
      .map((name) => readFileSync(join(data, name)));
    answer.remove();

    await s.t.joined.start();
    s.t.forget();
    await s.t.signIn();
    expect(await s.t.ended(body.id)).toMatchObject({ state: 'done' });
    expect(made()).toBe(1);
    expect(s.logins('pepper_moth')).toEqual(['pepper_moth']);
    const password = /Password:\s*(\S+)/.exec(s.messages('pepper_moth')[0]!.content)![1]!;
    expect(files.some((bytes) => bytes.includes(password.replaceAll('\\', '')))).toBe(false);
    expect(s.t.account('jellyfin', 'pepper_moth')).toMatchObject({
      person_id: s.t.person('pepper_moth').id,
      slot: 1,
    });
    expect(await s.asked('pepper_moth')).toEqual(['accounts_owed']);
  }, 30_000);
});

// This proves what comes of it, and not each lock: that no login is asked about, that none is sent
// and the order of the steps hold the same door. Each has its own test: `people-questions`, the table
// of `login_undelivered`, and `work-login`, "because its account has no template yet".
describe('B2. An account whose template failed', () => {
  it('offers no login before it is set up, and "Try again" finishes the same account', async () => {
    // The permissions that failed are sent again by the second try.
    await start({ repeats: true });
    s.world.inject({
      service: 'jellyfin',
      call: 'set_policy',
      fault: { kind: 'status', status: 500 },
    });
    const work = await s.makes('pepper_moth', 1);
    expect(work.finished_at).toBeNull();
    // Nobody knows for certain that nothing happened, until five minutes have passed.
    await s.pass(6);
    const need = await s.need('pepper_moth', 'work_stopped');
    expect(need).toMatchObject({ facts: { refusal: { code: 'no_effect' } } });
    expect(need.answers).toContain('again');

    // The account is there, with Jellyfin's own permissions, and its login is kept.
    const account = s.t.account('jellyfin', 'pepper_moth');
    expect(account.set_up_at).toBeNull();
    expect(await s.asked('pepper_moth')).not.toContain('login_undelivered');
    const id = s.t.person('pepper_moth').id;
    const seen = s.t.seen('pepper_moth');
    const about = { seen, account: account.id };
    for (const [route, body] of [
      ['POST /api/people/:id/login/show', about],
      ['POST /api/people/:id/login/send', { ...about, request_id: uuid() }],
    ] as const)
      expect(await s.t.refused(route, body, { id })).toMatchObject({ status: 409 });
    expect(s.messages('pepper_moth')).toEqual([]);

    expect((await s.about('pepper_moth', 'again', work.id)).status).toBe(202);
    expect(s.t.work(work.id)).toMatchObject({ state: 'done' });
    expect(made()).toBe(1);
    expect(s.logins('pepper_moth')).toEqual(['pepper_moth']);
    const { jellyfin } = s.world;
    const template = jellyfin.state.get(jellyfin.template_id).policy;
    expect(jellyfin.state.get('pepper_moth').policy).toMatchObject({
      EnableContentDownloading: template.EnableContentDownloading,
      MaxActiveSessions: template.MaxActiveSessions,
    });
  }, 30_000);
});

// These too prove what comes of it, and not each lock. Any one of these is enough by itself, and has a
// test of its own: an occasion that was used, in automation (`automation-once`, "the three loops");
// the same occasion, the request ID and the unique index in the records (`db-records`, "accepts a make
// and a turn-off for one occasion, and neither twice" and "refuses a second piece of work for one
// person, kind and occasion by itself"); what the owner is still asked about (`automation-day`,
// "before the change makes it his while it is still asked about"); and an account that is missing still
// counts as theirs (`automation`, the table with "on", "off" and "missing").
describe('B3. Automatic work happens once for one change', () => {
  it('asks Jellyfin once for a make that fails, and then the owner', async () => {
    await start();
    await s.switchOn('make');
    await s.member('new_sail', 'sloop');
    const no = s.world.inject({
      service: 'jellyfin',
      call: 'make_account',
      times: Infinity,
      fault: { kind: 'status', status: 403 },
    });
    for (let round = 0; round < 4; round++) await s.pass(5);
    expect(no.hits).toBe(1);
    expect(await s.asked('new_sail')).toEqual(['work_stopped']);
  }, 30_000);

  it('makes no second account when the owner deleted the first in Jellyfin', async () => {
    await start();
    await s.switchOn('make');
    await s.member('new_sail', 'sloop');
    await s.pass(5);
    expect(s.logins('new_sail')).toEqual(['new_sail']);
    const { accounts } = s.world.jellyfin.state;
    accounts.delete(s.world.jellyfin.state.get('new_sail').id);
    for (let round = 0; round < 3; round++) await s.pass(6);
    expect(made()).toBe(1);
    expect(s.messages('new_sail')).toHaveLength(1);
    expect(s.world.jellyfin.state.find('new_sail')).toBeUndefined();
  }, 30_000);

  it('turns nobody off again whom the owner turned on in Jellyfin', async () => {
    await start();
    await s.switchOn('turn_off');
    s.roles('old_tide', 'sloop');
    await s.pass(5);
    s.roles('old_tide');
    await s.pass(5);
    await s.pass(16);
    expect(s.wrote()).toEqual(['jellyfin set_policy old_tide']);
    s.setOn('jellyfin', 'old_tide', true);
    for (const minutes of [5, 16, 60]) await s.pass(minutes);
    expect(s.wrote()).toEqual([]);
    expect(s.isOn('jellyfin', 'old_tide')).toBe(true);
    // It is on without a plan, so the owner is asked.
    expect(await s.asked('old_tide')).toEqual(['lost_plan']);
  }, 30_000);
});

describe('B4. The first reading with other roles is only a baseline', () => {
  it('turns no switch on before it, and then acts on nobody who qualified at it', async () => {
    // Galleon has no role yet, so whoever holds it does not pay as far as the app knows.
    await start({
      prepare: (change) => {
        const { plans, required_role_ids } = change.setting('plans');
        change.saveSetting('plans', {
          required_role_ids,
          plans: plans.map((plan) =>
            (plan.id as string) === 'galleon' ? { ...plan, role_id: null } : plan,
          ),
        });
      },
    });
    const crew = ['one_oar', 'two_oars', 'three_oars', 'four_oars', 'five_oars'];
    for (const name of crew) await s.member(name, 'galleon');
    await s.pass(5);
    await s.switchOn('make');
    await s.switchOn('turn_off');

    // The owner chooses the role, and turns the switch on again two seconds later.
    const { seen, required_role_ids, plans } = (await s.settings()).plans;
    // Saving asks for the roles once. The reading after it is slower than the owner.
    const roster = s.world.inject({
      service: 'discord',
      call: 'roles',
      times: Infinity,
      skip: 1,
      fault: { kind: 'status', status: 500 },
    });
    const saved = await s.ask('PUT /api/settings/plans', {
      seen,
      required_role_ids,
      plans: plans.map((plan) =>
        (plan.id as string) === 'galleon'
          ? { ...plan, role_id: s.world.discord.roles.galleon as DiscordId }
          : plan,
      ),
    });
    expect(saved).toMatchObject({
      status: 200,
      body: { switches: { make: { on_since: null }, turn_off: { on_since: null } } },
    });
    expect(await s.switch('make', true)).toMatchObject({
      status: 409,
      body: { code: 'no_baseline' },
    });
    roster.remove();

    await s.pass(5);
    await s.switchOn('make');
    for (let round = 0; round < 3; round++) await s.pass(5);
    expect(s.t.person('one_oar')).toMatchObject({ qualifies: true, qualifies_changed_at: null });
    expect(s.wrote()).toEqual([]);
    expect(await s.asked('one_oar')).toEqual(['accounts_owed']);
  }, 30_000);

  it('asks first when a role bot gives a plan to many people at once', async () => {
    await start();
    await s.switchOn('make');
    const crew = ['one_oar', 'two_oars', 'three_oars', 'four_oars'];
    for (const name of crew) await s.member(name);
    await s.pass(5);
    for (const name of crew) s.roles(name, 'sloop');
    await s.pass(5);
    await s.pass(5);
    expect(s.wrote()).toEqual([]);
    const { needs } = await s.state();
    const many = needs.filter(({ code }) => code === 'many_new');
    expect(many).toHaveLength(1);
    expect(many[0]!.about).toMatchObject({
      people: expect.arrayContaining(crew.map((name) => s.t.person(name).id)) as unknown,
    });
  }, 30_000);
});

describe('B5. What the plan turned off, and what a smaller plan is', () => {
  it('leaves on what the owner had let somebody keep before the switch', async () => {
    await start();
    // Juniper pays for one, and the owner gave them a second long ago.
    s.world.emby.state.add({ name: 'junipers_boat' });
    await s.pass(5);
    const account = s.t.account('emby', 'junipers_boat').id;
    const linked = await s.ask('POST /api/matches/accept', {
      seen: (await s.ask('GET /api/matches')).body.seen,
      links: [{ account, person_id: s.t.person('juniper').id, slot: 2 }],
    });
    expect(linked.body.results).toMatchObject([{ refusal: null }]);
    await s.switchOn('turn_off');
    for (const minutes of [5, 16, 60]) await s.pass(minutes);
    expect(s.wrote()).toEqual([]);
    expect(await s.asked('juniper')).toEqual([]);
  }, 30_000);

  it('turns off only the slots above a smaller plan, and does not offer them back', async () => {
    await start();
    await s.switchOn('turn_off');
    s.roles('fenwick', 'sloop');
    await s.pass(5);
    await s.pass(16);
    expect(s.wrote().sort()).toEqual(['emby set_policy fenwick_2', 'emby set_policy fenwick_3']);
    expect(await s.asked('fenwick')).toEqual([]);
    const { by_hand } = await s.t.page('fenwick');
    expect(by_hand.map(({ code }) => code)).not.toContain('turn_on');
    const accounts = s.ids('emby', 'fenwick_2');
    const back = await s.t.tap('POST /api/people/:id/turn-on', 'fenwick', { accounts });
    expect(back.status).toBe(409);
    for (const minutes of [5, 16]) await s.pass(minutes);
    expect(s.wrote()).toEqual([]);
  }, 30_000);

  it('turns on again only what the plan had turned off, not what the owner had', async () => {
    await start();
    // The owner turned this one off in Emby himself.
    s.setOn('emby', 'fenwick_2', false);
    await s.pass(5);
    await s.switchOn('turn_off');
    s.roles('fenwick');
    await s.pass(5);
    await s.pass(16);
    expect(s.wrote().sort()).toEqual([
      'emby set_policy fenwick',
      'emby set_policy fenwick_3',
      'jellyfin set_policy fenwick',
    ]);
    s.roles('fenwick', 'galleon');
    await s.pass(5);
    // Nothing is turned on by itself.
    expect(s.wrote()).toEqual([]);
    const { facts } = await s.need('fenwick', 'qualifies_again');
    expect(facts.accounts.map(({ server, name }) => `${server} ${name}`).sort()).toEqual([
      'emby fenwick',
      'emby fenwick_3',
      'jellyfin fenwick',
    ]);
    const accounts = facts.accounts.map(({ id }) => id);
    const work = await s.does('POST /api/people/:id/turn-on', 'fenwick', { accounts });
    expect(work.state).toBe('done');
    expect(s.isOn('emby', 'fenwick')).toBe(true);
    expect(s.isOn('emby', 'fenwick_2')).toBe(false);
  }, 30_000);
});

describe('B6. A chosen role that was deleted in Discord', () => {
  it.each<[string, PretendRole]>([
    ['the role of a plan', 'galleon'],
    ['a role that everybody needs', 'tos'],
  ])(
    '%s turns nobody off, stops automation, and is said in Setup',
    async (_what, role) => {
      await start();
      await s.switchOn('turn_off');
      await s.switchOn('make');
      await s.member('new_sail', 'sloop');
      const { discord } = s.world;
      for (const member of discord.gateway.members.values())
        discord.gateway.update(
          member.id,
          member.roles.filter((id) => id !== discord.roles[role]),
          true,
        );
      discord.deleteRole(role);
      for (const minutes of [5, 16, 5]) await s.pass(minutes);
      expect(s.wrote()).toEqual([]);
      const { people, needs, services } = await s.state();
      expect(people.find(({ name }) => name === 'fenwick')).toMatchObject({
        qualifies: true,
        plan: 'galleon',
      });
      expect(needs.map(({ code }) => code)).not.toContain('lost_plan');
      expect(services.discord.refusal).toMatchObject({ code: 'role_missing' });
      // Which one it is, is not kept: an empty list says so (2.4, decided by the manager).
      expect((await s.settings()).facts).toContainEqual({ code: 'role_missing', role_ids: [] });
      // And no switch can be turned on over it.
      await s.switch('make', false);
      expect((await s.switch('make', true)).status).toBe(409);
    },
    30_000,
  );
});

describe('B7. A stranger with the name of somebody else’s account', () => {
  it('is a single guess with the date they joined, and is refused in a list', async () => {
    await start({
      unanswered: true,
      prepare: (_change, world) => {
        world.emby.state.add({ name: 'finn', watched: 8 });
        world.discord.gateway.join('finn', [], {
          silent: true,
          joined_at: new Date(Date.now() - 60_000).toISOString(),
        });
      },
    });
    const list = (await s.ask('GET /api/matches')).body;
    const named = (found: { account: { name: string } }) => found.account.name;
    expect(list.same_name.map(named)).toContain('bramble');
    expect(list.same_name.map(named)).not.toContain('finn');
    const guess = list.guesses.find((one) => named(one) === 'finn')!;
    expect(guess.reasons).toContain('newcomer');
    expect(guess.newcomer_since).not.toBeNull();

    const link = ({ account, person_id, slot }: (typeof list.same_name)[number]) => ({
      account: account.id,
      person_id,
      slot,
    });
    const bramble = list.same_name.find((one) => named(one) === 'bramble')!;
    const both = await s.ask('POST /api/matches/accept', {
      seen: list.seen,
      links: [link(bramble), link(guess)],
    });
    expect(both.body.results.map(({ refusal }) => refusal?.code ?? null)).toEqual([
      null,
      'newcomer',
    ]);
    expect(s.t.account('emby', 'finn').person_id).toBeNull();

    // Asked about alone, the owner may say that it is theirs.
    const { seen } = (await s.ask('GET /api/matches')).body;
    const alone = await s.ask('POST /api/matches/accept', { seen, links: [link(guess)] });
    expect(alone.body.results).toMatchObject([{ refusal: null }]);
    expect(s.wrote()).toEqual([]);
  }, 30_000);

  it('is one for good who joined after the first complete reading, however long ago', async () => {
    await start();
    await s.pass(5 * 24 * 60);
    // Both joined more than a day ago: one before the app read the server at all, and one after it.
    for (const name of ['old_salt', 'late_salt']) s.world.emby.state.add({ name });
    await s.member('old_salt');
    s.world.discord.gateway.join('late_salt', [], {
      joined_at: new Date(Date.now() - 3 * 24 * HOUR).toISOString(),
    });
    await s.pass(5);
    const { same_name, guesses } = (await s.ask('GET /api/matches')).body;
    expect(same_name.map(({ account }) => account.name)).toEqual(['old_salt']);
    expect(guesses.map(({ account }) => account.name)).toEqual(['late_salt']);
    expect(guesses[0]!.reasons).toContain('newcomer');
  }, 30_000);
});

describe('B8. Readings that overlap, and accounts that changed', () => {
  it('reads again after an event that came during a reading, and records no loss', async () => {
    await start();
    await s.switchOn('turn_off');
    const seconds = (many: number) => new Promise((resolve) => setTimeout(resolve, many * 1000));
    // The app reads by itself five seconds after its start, as after each event.
    await seconds(6);
    // The list is made, and on its way when the bot changes the role.
    const { gateway, roles } = s.world.discord;
    const slow = s.world.inject({ service: 'discord', call: 'members', fault: { kind: 'hold' } });
    const reading = s.ask('POST /api/refresh');
    await slow.met;
    gateway.update(s.world.discord.id('juniper'), [roles.galleon, roles.verified, roles.tos]);
    // The reading that follows the event is asked for while the older list is still not here.
    await seconds(6);
    slow.release();
    await reading;
    await s.t.until(() => s.t.person('juniper').plan === 'galleon', 12_000);
    for (const minutes of [5, 16]) await s.pass(minutes);
    expect(s.wrote()).toEqual([]);
    const { history } = await s.t.page('juniper');
    const changes = history.filter(({ code }) => code === 'plan_changed');
    expect(changes.map(({ facts }) => facts)).toEqual([
      { qualifies: true, was: 'sloop', plan: 'galleon', missing: [] },
    ]);
  }, 30_000);

  it('saves nothing of a list that was asked for before the roles were changed', async () => {
    await start();
    const members = { service: 'discord', call: 'members', fault: { kind: 'hold' } } as const;
    const older = s.world.inject(members);
    const reading = s.ask('POST /api/refresh');
    await older.met;
    const newer = s.world.inject(members);
    const { seen, required_role_ids, plans } = (await s.settings()).plans;
    const saved = await s.ask('PUT /api/settings/plans', {
      seen,
      required_role_ids: required_role_ids.slice(0, 1),
      plans,
    });
    expect(saved.status).toBe(200);
    const before = s.t.records().view().readings.discord;
    older.release();
    // It is asked for again, and until that one is here nothing was read with these roles.
    await newer.met;
    expect(s.t.records().view().readings.discord).toEqual(before);
    expect(await s.switch('make', true)).toMatchObject({
      status: 409,
      body: { code: 'no_baseline' },
    });
    newer.release();
    await reading;
    await s.t.until(async () => (await s.switch('make', true)).status === 200);
    expect(s.wrote()).toEqual([]);
  }, 30_000);

  it('keeps a renamed account, and touches neither a missing one nor an administrator', async () => {
    await start();
    await s.switchOn('turn_off');
    const { emby, jellyfin } = s.world;
    const juniper = s.t.account('emby', 'juniper');
    emby.state.get('juniper').name = 'juniper_berry';
    jellyfin.state.get('juniper').policy.IsAdministrator = true;
    emby.state.accounts.delete(emby.state.get('fenwick_2').id);
    await s.pass(5);
    expect(s.t.account('emby', 'juniper_berry')).toMatchObject({
      id: juniper.id,
      person_id: juniper.person_id,
      slot: 1,
    });
    const codes = async (name: string) =>
      (await s.t.page(name)).history.map(({ code }) => code) as string[];
    expect(await codes('juniper')).toEqual(
      expect.arrayContaining(['account_renamed', 'account_protected']),
    );
    expect(await codes('fenwick')).toContain('account_gone');

    s.roles('juniper');
    s.roles('fenwick');
    await s.pass(5);
    await s.pass(16);
    expect(s.wrote().sort()).toEqual([
      'emby set_policy fenwick',
      'emby set_policy fenwick_3',
      'emby set_policy juniper_berry',
      'jellyfin set_policy fenwick',
    ]);
  }, 30_000);
});
