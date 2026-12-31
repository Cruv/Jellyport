/**
 * Whether an account may be turned on or off, asked again directly before the request (D, F): who
 * qualifies now, which accounts the plan covers, and what our own records say. What can come of a
 * request is in `work-access`.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Occasion, Person, RunReading } from '../server/contracts.js';
import type {
  AccountId,
  DiscordId,
  MediaServer,
  PlanId,
  ServerAccountId,
  Slot,
  Time,
  TurnOffBecause,
  WorkId,
} from '../server/http/answers.js';
import type { PretendRole } from '../server/demo.js';
import { createLinks } from '../server/people/links.js';
import { questions } from '../server/people/questions.js';
import { seenOfPerson } from '../server/people/seen.js';
import { createReadings } from '../server/readings.js';
import { createRoleNames } from '../server/role-names.js';
import { accessRules } from '../server/work/access.js';
import { backups, CURRENT, NO_MATCHES } from './fixtures/people-input.js';
import { MINUTE, startWork, type WorkWorld } from './fixtures/work.js';
import type { WorldCall } from './fixtures/world.js';

const WHO = 'fenwick'; // Galleon: three accounts on each server here.
const NAMES = ['fenwick', 'fenwick_2', 'fenwick_3'] as const;
const SERVERS = ['emby', 'jellyfin'] as const;
const PAID: PretendRole[] = ['verified', 'tos'];
let work: WorkWorld;
let again: WorldCall['call'][];
let readings: RunReading;

beforeEach(async () => {
  again = [];
  work = await startWork({
    more: ({ records, gate, discord }) => {
      readings = createReadings({ records, gate, discord, role_names: createRoleNames() }).run;
      const now = () => work?.now() ?? Date.now();
      return accessRules({ gate, discord, read: readings, now });
    },
  });
  for (const name of NAMES.slice(1)) work.world.jellyfin.state.add({ name });
  work.read('jellyfin');
  for (const server of SERVERS)
    NAMES.forEach((name, n) => work.link(server, name, WHO, (n + 1) as Slot));
  // As a complete reading of Discord a minute ago leaves it.
  work.records.change((change) =>
    change.saveReading({
      service: 'discord',
      scope: 'scope',
      started_at: ago(1),
      finished_at: ago(1),
      baseline_at: ago(60 * 24 * 30),
      first_at: ago(60 * 24 * 30),
      code: null,
    }),
  );
});
afterEach(() => work.close({ again }));

const ago = (minutes: number): Time => new Date(work.now() - minutes * MINUTE).toISOString();
const row = (server: MediaServer, name: string = WHO) =>
  work.records.view().accounts.find((each) => each.server === server && each.name === name)!;
const live = (server: MediaServer, name: string = WHO) => work.world[server].state.get(name);
const is_off = (server: MediaServer) =>
  NAMES.map((name) => live(server, name).policy.IsDisabled === true);
/** Every permission request, by server and account. */
const written = () =>
  work.world.writes
    .filter(({ call }) => call === 'set_policy')
    .map(({ service, target }) => `${service} ${live(service as MediaServer, target!).name}`);
const membersRead = () => work.world.calls.filter(({ call }) => call === 'member').length;

/** The roles that Discord has now. The records learn it only from a reading. */
const nowHas = (...roles: PretendRole[]) => {
  const { gateway, roles: ids } = work.world.discord;
  gateway.members.get(work.person(WHO).discord_id!)!.roles = roles.map((role) => ids[role]);
};
const saved = (facts: Partial<Person>, name = WHO) =>
  work.records.change((change) => {
    const {
      id: _id,
      keep: _keep,
      created_at: _at,
      request_id: _request,
      ...known
    } = work.person(name);
    change.readPerson({ ...known, ...facts } as Parameters<typeof change.readPerson>[0]);
  });
const allOff = (off_by: 'owner' | 'plan' | null) => {
  for (const server of SERVERS)
    for (const name of NAMES) {
      live(server, name).policy.IsDisabled = true;
      const off_at = off_by && ago(60);
      work.records.change((change) =>
        change.setAccountOn(row(server, name).id, { is_on: false, off_by, off_at }),
      );
    }
};

const request = () => ({
  person_id: work.person(WHO).id,
  by: 'owner' as const,
  request_id: `request-${Math.random()}`,
});
const turnOn = (...accounts: AccountId[]) =>
  work.create({ ...request(), kind: 'turn_on', asked: { accounts } });
const turnOff = (because: TurnOffBecause, ...accounts: AccountId[]) =>
  work.create({ ...request(), kind: 'turn_off', asked: { accounts, because } });
const every = (...names: readonly string[]) =>
  SERVERS.flatMap((server) => names.map((name) => row(server, name).id));
const tryAgain = async (id: WorkId) => {
  const answer = work.engine.again(id, null);
  await work.engine.idle();
  return answer;
};
/** Does this while the next check reads the account, after our own records were looked at. */
const meanwhile = (what: () => void, server: MediaServer = 'jellyfin') =>
  work.world.inject({
    service: server,
    call: 'account',
    fault: { kind: 'meanwhile', when: 'before', do: what },
  });
/** The same while the member is read, which is the last look before the request. */
const whileReading = (what: () => void) =>
  work.world.inject({
    service: 'discord',
    call: 'member',
    fault: { kind: 'meanwhile', when: 'before', do: what },
  });
/** The request is applied, its answer is lost, and nobody can read the account until `clear`. */
const lostAndUnreadable = (server: MediaServer) => {
  work.world.inject({ service: server, call: 'set_policy', fault: { kind: 'lost' } });
  const before = written().length;
  const unreadable = work.world.inject({
    service: server,
    call: 'account',
    times: Infinity,
    when: () => written().length > before,
    fault: { kind: 'status', status: 503 },
  });
  return { clear: () => unreadable.remove() };
};
/** "Leave it" of 2.3. */
const leave = (id: WorkId) =>
  work.records.change((change) =>
    change.endWork(id, { state: 'stopped', refusal: { code: 'result_unknown', facts: {} } }),
  );
const knownAs = (server: MediaServer, facts: object) =>
  work.records.change((change) => {
    const { id: _id, ...known } = row(server);
    change.readAccount({ ...known, ...facts } as Parameters<typeof change.readAccount>[0]);
  });
const readingSays = (facts: object) =>
  work.records.change((change) =>
    change.saveReading({ ...work.records.view().readings.discord!, ...facts }),
  );
const ERASED = { scope: null, started_at: null, finished_at: null, baseline_at: null };

// --- turning on ----------------------------------------------------------------------------------

describe('turning on', () => {
  beforeEach(() => allOff('plan'));

  it('turns on what the plan covers, and nothing that was not named', async () => {
    const id = turnOn(...every('fenwick_2'));
    await work.settle();
    expect(work.work(id)).toMatchObject({ state: 'done', code: null });
    expect(written()).toEqual(['jellyfin fenwick_2', 'emby fenwick_2']);
    for (const server of SERVERS) expect(is_off(server)).toEqual([true, false, true]);
    expect(row('jellyfin')).toMatchObject({ is_on: false, off_by: 'plan' });
  });

  it.each(SERVERS)(
    'refuses on %s what is above the number of the plan they have now',
    async (server) => {
      nowHas(...PAID, 'brigantine'); // The records still say Galleon.
      const id = turnOn(row(server).id, row(server, 'fenwick_3').id, row(server, 'fenwick_2').id);
      await work.settle();
      expect(written()).toEqual([`${server} fenwick`, `${server} fenwick_2`]);
      expect(work.work(id)).toMatchObject({
        state: 'stopped',
        code: 'not_allowed_on',
        facts: {
          stopped: {
            facts: {
              slot: 3,
              allowed: 2,
              account: { name: 'fenwick_3', id: row(server, 'fenwick_3').id },
            },
          },
        },
      });
      // Again after they pay for more, and only that one.
      nowHas(...PAID, 'galleon');
      await tryAgain(id);
      expect(work.work(id).state).toBe('done');
      expect(written()).toHaveLength(3);
    },
  );

  it.each([
    ['two plan roles', () => nowHas(...PAID, 'sloop', 'galleon'), 'changed'],
    ['no plan role', () => nowHas(...PAID), 'not_allowed_on'],
    ['a required role missing', () => nowHas('verified', 'galleon'), 'not_allowed_on'],
    ['no roles', () => nowHas(), 'not_allowed_on'],
    ['left the server', () => work.world.discord.leave(WHO), 'not_a_member'],
  ])('turns nothing on for somebody with %s', async (_, happens, code) => {
    const accounts = every(...NAMES);
    const id = turnOn(...accounts);
    happens();
    await work.settle();
    expect(work.work(id)).toMatchObject({ state: 'stopped', code });
    expect(written()).toEqual([]);
    await tryAgain(id);
    expect(work.work(id)).toMatchObject({ state: 'stopped', code });
    expect(written()).toEqual([]);
    // Turning off stays possible for all of them.
    live('jellyfin').policy.IsDisabled = false;
    const off = turnOff('owner', row('jellyfin').id);
    await work.settle();
    expect(work.work(off).state).toBe('done');
    expect(written()).toEqual(['jellyfin fenwick']);
  });

  it('turns nothing on while Discord cannot say who somebody is', async () => {
    const { unverifiable } = work.world.discord.gateway.faults;
    unverifiable.add(work.person(WHO).discord_id!);
    const id = turnOn(row('jellyfin').id);
    await work.settle();
    expect(work.work(id)).toMatchObject({ state: 'waiting', waits_for: 'discord' });
    await work.later(61 * MINUTE);
    expect(work.work(id).state).toBe('stopped');
    expect(written()).toEqual([]);
    unverifiable.clear();
    await tryAgain(id);
    expect(work.work(id).state).toBe('done');
  });

  it('turns nothing on for the plan when Discord is switched off', async () => {
    work.records.change((change) =>
      change.saveSetting('discord', { ...work.connection, on: false }),
    );
    const id = turnOn(row('jellyfin').id);
    await work.settle();
    expect(work.work(id)).toMatchObject({
      state: 'stopped',
      code: 'not_connected',
      facts: { stopped: { facts: { service: 'discord' } } },
    });
    expect(written()).toEqual([]);
  });

  it.each([
    ['two plan roles', () => nowHas(...PAID, 'sloop', 'galleon')],
    ['no plan', () => nowHas()],
    ['Discord unreachable', () => void work.world.discord.stop()],
    ['left the server', () => work.world.discord.leave(WHO)],
  ])('covers three with free access, whatever Discord says: %s', async (_, happens) => {
    work.keep(WHO, 'free');
    happens();
    const reads = membersRead();
    const id = turnOn(...every(...NAMES));
    await work.settle();
    expect(work.work(id).state).toBe('done');
    for (const server of SERVERS) expect(is_off(server)).toEqual([false, false, false]);
    expect(membersRead()).toBe(reads);
  });

  it('covers nothing for somebody who is not in Discord and has no free access', async () => {
    const { person } = work.records.change((change) => change.addPerson('aunt', null));
    work.records.change((change) => {
      const { id } = row('jellyfin', 'juniper');
      change.linkAccount(id, person, 1);
      change.setKeep(person, 'plan');
    });
    live('jellyfin', 'juniper').policy.IsDisabled = true;
    const id = work.create({
      ...request(),
      person_id: person,
      kind: 'turn_on',
      asked: { accounts: [row('jellyfin', 'juniper').id] },
    });
    await work.settle();
    expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'not_allowed_on' });
    expect(written()).toEqual([]);
  });

  it('counts the number that Setup saves while it looks', async () => {
    meanwhile(() =>
      work.records.change((change) =>
        change.saveSetting('plans', {
          ...work.records.setting('plans'),
          plans: [work.plan('sloop', 1), work.plan('brigantine', 2), work.plan('galleon', 2)],
        }),
      ),
    );
    const id = turnOn(row('jellyfin', 'fenwick_3').id);
    await work.settle();
    expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'not_allowed_on' });
    expect(written()).toEqual([]);
  });
});

describe('what changes while the member is read counts, when turning on', () => {
  beforeEach(() => allOff('owner'));

  it.each([
    [
      'another role stands for the plan',
      () =>
        work.records.change((change) => {
          const plans = work.records.setting('plans');
          const { sloop, galleon } = work.world.discord.roles;
          const other = { sloop: galleon, galleon: sloop } as Record<string, string>;
          change.saveSetting('plans', {
            ...plans,
            plans: plans.plans.map((plan) => ({
              ...plan,
              role_id: (other[plan.id] ?? plan.role_id) as DiscordId,
            })),
          });
        }),
      'not_allowed_on',
    ],
    [
      'Discord is switched off',
      () =>
        work.records.change((change) =>
          change.saveSetting('discord', { ...work.connection, on: false }),
        ),
      'not_connected',
    ],
    [
      'the account is found missing',
      () => knownAs('jellyfin', { missing_since: ago(0) }),
      'account_missing',
    ],
    [
      'the account is found to be protected',
      () => knownAs('jellyfin', { protected: true }),
      'protected_account',
    ],
    [
      'the account becomes somebody else’s, in the same slot',
      () =>
        work.records.change((change) => {
          const { id } = row('jellyfin');
          change.unlinkAccount(id);
          change.linkAccount(id, work.person('juniper').id, 3);
        }),
      'changed',
    ],
  ])('%s', async (_, happens, code) => {
    // In slot 3, which only Galleon covers.
    const { id: account } = row('jellyfin');
    work.records.change((change) => {
      for (const name of ['fenwick', 'fenwick_3']) change.unlinkAccount(row('jellyfin', name).id);
      change.linkAccount(account, work.person(WHO).id, 3);
    });
    const id = turnOn(account);
    const happened = whileReading(happens);
    await work.settle();
    expect(happened.hits).toBe(1);
    expect(work.work(id)).toMatchObject({ state: 'stopped', code });
    expect(written()).toEqual([]);
  });
});

// --- the account ---------------------------------------------------------------------------------

describe.each(SERVERS)('an account on %s', (server) => {
  const KINDS = ['turn_on', 'turn_off'] as const;
  const ask = (kind: (typeof KINDS)[number], id: AccountId) => {
    const on = kind === 'turn_on';
    live(server).policy.IsDisabled = on;
    return on ? turnOn(id) : turnOff('owner', id);
  };
  /** Stopped with this about the account, and nothing was sent, now or on "Try again". */
  async function expectLeft(id: WorkId, code: string, account = row(server).id) {
    for (let n = 0; n < 2; n++) {
      expect(work.work(id)).toMatchObject({
        state: 'stopped',
        code,
        facts: { stopped: { facts: { account: { id: account } } } },
      });
      expect(written()).toEqual([]);
      await tryAgain(id);
    }
  }
  const relink = (person: string | null, slot: Slot = 1) =>
    work.records.change((change) => {
      const { id } = row(server);
      change.unlinkAccount(id);
      if (person) change.linkAccount(id, work.person(person).id, slot);
    });

  it.each(KINDS)('of somebody else by now is left alone (%s)', async (kind) => {
    const id = ask(kind, row(server).id);
    relink('pepper_moth');
    await work.settle();
    await expectLeft(id, 'changed');
  });

  it.each(KINDS)(
    'of nobody by now is left alone, also when it happens during the check (%s)',
    async (kind) => {
      const id = ask(kind, row(server).id);
      const happened = meanwhile(() => relink(null), server);
      await work.settle();
      expect(happened.hits).toBe(1);
      await expectLeft(id, 'changed');
    },
  );

  it('in another slot is judged by that slot', async () => {
    nowHas(...PAID, 'sloop');
    const third = row(server, 'fenwick_3').id;
    const id = ask('turn_on', row(server).id);
    meanwhile(() => {
      work.records.change((change) => {
        change.unlinkAccount(third);
        change.linkAccount(row(server).id, work.person(WHO).id, 3);
      });
    }, server);
    await work.settle();
    expect(work.work(id)).toMatchObject({
      code: 'not_allowed_on',
      facts: { stopped: { facts: { slot: 3 } } },
    });
    expect(written()).toEqual([]);
  });

  it.each(KINDS)('of an administrator is never written to (%s)', async (kind) => {
    const id = ask(kind, row(server).id);
    live(server).policy.IsAdministrator = true;
    await work.settle();
    await expectLeft(id, 'protected_account');
  });

  it.each(KINDS)(
    'that becomes one just before the request is not written to (%s)',
    async (kind) => {
      const id = ask(kind, row(server).id);
      work.world.inject({
        service: server,
        call: 'account',
        skip: 1,
        fault: {
          kind: 'meanwhile',
          when: 'before',
          do: () => void (live(server).policy.IsAdministrator = true),
        },
      });
      await work.settle();
      await expectLeft(id, 'protected_account');
    },
  );

  it.each(KINDS)('whose flag cannot be read is not written to (%s)', async (kind) => {
    const id = ask(kind, row(server).id);
    delete live(server).policy.IsAdministrator;
    await work.settle();
    await expectLeft(id, 'protected_account');
  });

  it.each(KINDS)('that we know to be protected gets no request at all (%s)', async (kind) => {
    const id = ask(kind, row(server).id);
    work.records.change((change) => {
      const { id: _id, ...known } = row(server);
      change.readAccount({ ...known, protected: true } as Parameters<typeof change.readAccount>[0]);
    });
    const calls = work.world.calls.length;
    await work.settle();
    expect(work.world.calls.length).toBe(calls);
    await expectLeft(id, 'protected_account');
  });

  it.each(KINDS)('that we know to be missing gets no request at all (%s)', async (kind) => {
    const id = ask(kind, row(server).id);
    work.records.change((change) => {
      const { id: _id, ...known } = row(server);
      change.readAccount({ ...known, missing_since: ago(5) } as Parameters<
        typeof change.readAccount
      >[0]);
    });
    const calls = work.world.calls.length;
    await work.settle();
    expect(work.world.calls.length).toBe(calls);
    await expectLeft(id, 'account_missing');
  });

  it.each(KINDS)('that is gone from its server stops with that (%s)', async (kind) => {
    const id = ask(kind, row(server).id);
    work.world[server].state.accounts.delete(live(server).id);
    await work.settle();
    const { stopped } = work.work(id).facts;
    expect(stopped).toMatchObject({ code: 'account_missing', facts: { account: { name: WHO } } });
    work.read(server);
    await tryAgain(id);
    expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'account_missing' });
    expect(written()).toEqual([]);
  });

  it.each(KINDS)('with another name is not taken for the one that was named (%s)', async (kind) => {
    const account = row(server);
    const id = ask(kind, account.id);
    if (server === 'jellyfin') {
      live(server).name = 'renamed';
      await work.settle();
      await expectLeft(id, 'changed', account.id);
      work.read(server);
      await tryAgain(id);
    } else {
      // The list is read before every write on Emby, so the new name is known by then.
      live(server).name = 'renamed';
      await work.settle();
    }
    expect(work.work(id).state).toBe('done');
    expect(written()).toEqual([`${server} renamed`]);
  });

  it('of the same ID on another server is not written to', async () => {
    const id = ask('turn_off', row(server).id);
    work.world[server].state.id = 'another-server';
    await work.settle();
    expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'wrong_server' });
    expect(written()).toEqual([]);
  });
});

it('the template is never written to, also when its ID was saved with dashes', async () => {
  const setting = work.records.setting('jellyfin');
  const { id } = row('jellyfin');
  const plain = row('jellyfin').account_id;
  const dashed = plain.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5').toUpperCase();
  expect(dashed).not.toBe(plain);
  const work_id = turnOff('owner', id);
  work.records.change((change) =>
    change.saveSetting('jellyfin', {
      ...setting,
      template_id: dashed as ServerAccountId<'jellyfin'>,
    }),
  );
  await work.settle();
  expect(work.work(work_id)).toMatchObject({ state: 'stopped', code: 'protected_account' });
  expect(written()).toEqual([]);
});

it('an account of the same name that nobody linked is not touched', async () => {
  work.records.change((change) => change.unlinkAccount(row('jellyfin').id));
  const id = turnOff('owner', row('emby').id);
  await work.settle();
  expect(work.work(id).state).toBe('done');
  expect(written()).toEqual(['emby fenwick']);
});

// --- turning off by hand -------------------------------------------------------------------------

describe('turning off by hand', () => {
  it.each([
    ['while Discord cannot be reached', () => work.world.discord.stop()],
    ['of somebody who left the server', () => work.world.discord.leave(WHO)],
    ['of somebody who pays', () => {}],
    ['of somebody with two plan roles', () => nowHas(...PAID, 'sloop', 'galleon')],
    ['with free access', () => work.keep(WHO, 'free')],
  ])('needs no reason: %s', async (_, happens) => {
    await happens();
    const reads = membersRead();
    const id = turnOff('owner', ...every(WHO));
    await work.settle();
    expect(work.work(id).state).toBe('done');
    for (const server of SERVERS)
      expect(row(server)).toMatchObject({ is_on: false, off_by: 'owner' });
    expect(membersRead()).toBe(reads);
  });

  it('goes the whole way off and on again with the same account and permissions', async () => {
    const policies = () => SERVERS.map((server) => structuredClone(live(server).policy));
    const count = () => SERVERS.map((server) => work.world[server].state.accounts.size);
    const [before, accounts] = [policies(), count()];
    turnOff('owner', ...every(WHO));
    await work.settle();
    const id = turnOn(...every(WHO));
    await work.settle();
    expect(work.work(id).state).toBe('done');
    expect(policies()).toEqual(before);
    expect(count()).toEqual(accounts);
    expect(work.delivered(WHO)).toEqual([]);
    for (const server of SERVERS)
      expect(row(server)).toMatchObject({ is_on: true, off_by: null, off_at: null });
  });
});

// --- turning off because of the plan -------------------------------------------------------------

/** The plan ended, or got smaller, half an hour ago; the switch is on since yesterday. */
const LOST = 30;
let since: Occasion;
const switchOn = (on_since: Time | null = ago(24 * 60)) =>
  work.records.change((change) =>
    change.saveSetting('switches', {
      ...work.records.setting('switches'),
      turn_off: { on_since, ever_on: true },
    }),
  );
const lostPlan = () => {
  since = ago(LOST) as Occasion;
  nowHas(...PAID);
  const roles = [...work.world.discord.gateway.members.get(work.person(WHO).discord_id!)!.roles];
  saved({
    roles: roles as DiscordId[],
    plan: null,
    plan_was: 'galleon' as PlanId,
    plan_changed_at: since,
    qualifies: false,
    qualifies_changed_at: since,
    ever_qualified: true,
  });
};
/** From Galleon to this plan. `list` is what the decrease left uncovered when it was seen. */
const smallerPlan = (to: 'sloop' | 'brigantine', list: readonly AccountId[]) => {
  since = ago(LOST) as Occasion;
  nowHas(...PAID, to);
  saved({
    roles: work.world.discord.gateway.members.get(work.person(WHO).discord_id!)!
      .roles as DiscordId[],
    plan: to as PlanId,
    plan_was: 'galleon' as PlanId,
    plan_smaller: true,
    plan_smaller_accounts: list,
    plan_changed_at: since,
  });
};
const automatic = (...accounts: AccountId[]) =>
  work.create({
    person_id: work.person(WHO).id,
    kind: 'turn_off',
    asked: { accounts, because: 'plan' },
    by: 'automatic',
    occasion: since,
    held: false,
  });
const left = (fact: string) =>
  work.records.change((change) =>
    change.saveAnswer({
      person_id: work.person(WHO).id,
      question: 'lost_plan',
      fact,
      at: ago(0),
    }),
  );
/** Passed over: finished, nothing sent, one line, no question. */
const expectPassed = (id: WorkId, code = 'changed') => {
  expect(work.work(id)).toMatchObject({ state: 'done', code });
  expect(written()).toEqual([]);
  expect(work.history(WHO).filter((line) => line === 'work_ended')).toHaveLength(1);
};

describe('automation, after the plan ended', () => {
  beforeEach(() => {
    lostPlan();
    switchOn();
  });

  it('turns off everything of theirs on both servers, because of the plan', async () => {
    const id = automatic(...every(...NAMES));
    await work.settle();
    expect(work.work(id)).toMatchObject({ state: 'done', code: null });
    for (const server of SERVERS) {
      expect(is_off(server)).toEqual([true, true, true]);
      expect(row(server)).toMatchObject({ is_on: false, off_by: 'plan' });
    }
    expect(membersRead()).toBeGreaterThanOrEqual(6); // A fresh read directly before each.
  });

  it('also for somebody who left Discord', async () => {
    work.world.discord.leave(WHO);
    const id = automatic(...every(WHO));
    await work.settle();
    expect(work.work(id).state).toBe('done');
    expect(written()).toHaveLength(2);
  });

  it('turns off Jellyfin while Emby cannot be read', async () => {
    await work.world.emby.stop();
    const id = automatic(...every(WHO));
    await work.settle();
    expect(written()).toEqual(['jellyfin fenwick']);
    expect(row('jellyfin')).toMatchObject({ is_on: false, off_by: 'plan' });
    expect(work.work(id)).toMatchObject({ state: 'waiting', waits_for: 'emby' });
    // They pay again before Emby is back: the rest does not happen, and is told.
    nowHas(...PAID, 'galleon');
    await work.world.emby.start();
    await work.later(MINUTE);
    expect(written()).toEqual(['jellyfin fenwick']);
    expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'changed' });
  });

  it.each([
    ['pays again, which no reading saw yet', () => nowHas(...PAID, 'galleon')],
    ['pays for less than before', () => nowHas(...PAID, 'sloop')],
    ['has two plan roles', () => nowHas(...PAID, 'sloop', 'galleon')],
    [
      'pays again, as a reading saw',
      () => saved({ qualifies: true, qualifies_changed_at: ago(2) as Occasion }),
    ],
    ['lost it another time', () => saved({ qualifies_changed_at: ago(20) as Occasion })],
    [
      'has two plan roles, as a reading saw',
      () => {
        const { sloop, galleon } = work.world.discord.roles;
        saved({ roles: [sloop, galleon] as DiscordId[] });
      },
    ],
    ['has free access', () => work.keep(WHO, 'free')],
    ['is out of reach of the switch, which is off', () => switchOn(null)],
    ['lost it before the switch was turned on', () => switchOn(ago(LOST - 1))],
    // The first reading that could have seen it was before the switch, or just at that time.
    ['lost it at the time the switch was turned on', () => switchOn(since)],
  ])('turns nothing off for somebody who %s', async (_, happens) => {
    const id = automatic(...every(...NAMES));
    happens();
    await work.settle();
    expectPassed(id);
    for (const server of SERVERS) expect(is_off(server)).toEqual([false, false, false]);
  });

  it('turns nothing off while the loss is not confirmed', async () => {
    const reading = work.records.view().readings.discord!;
    const id = automatic(...every(WHO));
    work.records.change((change) => change.saveReading({ ...reading, started_at: ago(LOST - 14) }));
    await work.settle();
    expectPassed(id);
  });

  it('turns nothing off after "leave it"', async () => {
    const id = automatic(...every(...NAMES));
    left(since);
    await work.settle();
    expectPassed(id, 'left_alone');
  });

  it('is stopped by what happens while it looks', async () => {
    const id = automatic(row('jellyfin').id);
    const happened = meanwhile(() => switchOn(null));
    await work.settle();
    expect(happened.hits).toBe(1);
    expectPassed(id);
  });

  it('waits when Discord cannot say who somebody is, and stops after an hour', async () => {
    work.world.discord.gateway.faults.unverifiable.add(work.person(WHO).discord_id!);
    const id = automatic(...every(WHO));
    await work.settle();
    expect(work.work(id)).toMatchObject({ state: 'waiting', waits_for: 'discord' });
    await work.later(61 * MINUTE);
    expect(work.work(id).state).toBe('stopped');
    expect(written()).toEqual([]);
  });

  it('turns nobody off when the Discord server was changed and not read yet', async () => {
    // Everybody seems to have left the new server.
    work.world.discord.leave(WHO);
    const id = automatic(...every(WHO));
    readingSays(ERASED);
    await work.settle();
    expectPassed(id);
    // Nor by an answer that the owner gave before.
    const by_hand = turnOff('plan', ...every(WHO));
    await work.settle();
    expect(work.work(by_hand)).toMatchObject({ state: 'stopped', code: 'changed' });
    expect(written()).toEqual([]);
  });

  it('turns nothing off when the baseline is erased while the member is read', async () => {
    const id = turnOff('plan', row('jellyfin').id);
    const happened = whileReading(() => readingSays(ERASED));
    await work.settle();
    expect(happened.hits).toBe(1);
    expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'changed' });
    expect(written()).toEqual([]);
  });

  it('turns nothing off for somebody who had only lost a required role and has it again', async () => {
    // The plan stayed in the records, so it is the same as the one they have now.
    const { verified, galleon } = work.world.discord.roles;
    saved({ roles: [verified, galleon] as DiscordId[], plan: 'galleon' as PlanId });
    nowHas(...PAID, 'galleon');
    expect(work.person(WHO)).toMatchObject({ plan: 'galleon', qualifies: false });
    const id = automatic(...every(WHO));
    await work.settle();
    expect(membersRead()).toBeGreaterThan(0);
    expectPassed(id);
  });

  describe('when a chosen role does not exist', () => {
    /** They pay again, but nobody has the role that was deleted. */
    const deleted = () => {
      nowHas('verified', 'galleon');
      readingSays({ code: 'role_missing' });
    };

    it('turns nothing off that had waited for its server', async () => {
      await work.world.jellyfin.stop();
      const id = automatic(row('jellyfin').id);
      await work.settle();
      expect(work.work(id)).toMatchObject({ state: 'waiting', waits_for: 'jellyfin' });
      deleted();
      await work.world.jellyfin.start();
      await work.later(MINUTE);
      expectPassed(id);
    });

    it('nor when a reading finds that while the member is read', async () => {
      const id = automatic(row('jellyfin').id);
      const happened = whileReading(deleted);
      await work.settle();
      expect(happened.hits).toBe(1);
      expectPassed(id);
    });

    it.each(['plan', 'free_ended'] as const)('nor by hand because of `%s`', async (because) => {
      deleted();
      const id = turnOff(because, row('jellyfin').id);
      await work.settle();
      expect(work.work(id)).toMatchObject({
        state: 'stopped',
        code: 'role_missing',
        facts: { stopped: { facts: { role_ids: [] } } },
      });
      expect(written()).toEqual([]);
      // What needs no reason goes on.
      turnOff('owner', row('jellyfin').id);
      await work.settle();
      expect(written()).toEqual(['jellyfin fenwick']);
    });
  });

  describe('when the last reading of Discord failed', () => {
    const ask = {
      automatic: (id: AccountId) => automatic(id),
      plan: (id: AccountId) => turnOff('plan', id),
      free_ended: (id: AccountId) => turnOff('free_ended', id),
    };
    const KINDS = ['automatic', 'plan', 'free_ended'] as const;
    const fails = async (code: 'discord_offline' | 'discord_refused' = 'discord_offline') => {
      const down = work.world.inject({
        service: 'discord',
        times: Infinity,
        fault: { kind: 'status', status: code === 'discord_offline' ? 503 : 403 },
      });
      expect(await readings('discord')).toMatchObject({ refusal: { code } });
      expect(down.hits).toBeGreaterThan(0);
      down.remove();
    };
    const WAITS = { state: 'waiting', waits_for: 'discord' };
    beforeEach(async () => {
      // With what is chosen now, so that the next whole reading goes on from this baseline.
      expect((await readings('discord')).ok).toBe(true);
      readingSays({ baseline_at: ago(60 * 24 * 30), first_at: ago(60 * 24 * 30) });
      lostPlan();
    });

    it.each(KINDS)('a role that was missing before counts as missing still (%s)', async (kind) => {
      work.world.discord.deleteRole('tos');
      nowHas('verified', 'galleon'); // They pay again.
      expect(await readings('discord')).toMatchObject({ refusal: { code: 'role_missing' } });
      await fails();
      const id = ask[kind](row('jellyfin').id);
      await work.settle();
      expect(work.work(id)).toMatchObject(WAITS);
      expect(await readings('discord')).toMatchObject({ refusal: { code: 'role_missing' } });
      await work.later(MINUTE);
      if (kind === 'automatic') expectPassed(id);
      else expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'role_missing' });
      expect(written()).toEqual([]);
    });

    it.each(KINDS)('it goes on after a whole reading (%s)', async (kind) => {
      await fails();
      const id = ask[kind](row('jellyfin').id);
      await work.settle();
      expect(work.work(id)).toMatchObject(WAITS);
      expect(written()).toEqual([]);
      expect((await readings('discord')).ok).toBe(true);
      // As a reading leaves it that began now, by the clock of this test.
      readingSays({ started_at: ago(0) });
      await work.later(MINUTE);
      expect(work.work(id)).toMatchObject({ state: 'done', code: null });
      expect(written()).toEqual(['jellyfin fenwick']);
    });

    it.each(KINDS)('it stops at once when Discord refused it (%s)', async (kind) => {
      await fails('discord_refused');
      const id = ask[kind](row('jellyfin').id);
      await work.settle();
      expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'discord_refused' });
      // The same while nothing was mended, and at once again.
      await tryAgain(id);
      expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'discord_refused' });
      expect(written()).toEqual([]);
      expect((await readings('discord')).ok).toBe(true);
      await tryAgain(id);
      expect(work.work(id)).toMatchObject({ state: 'done', code: null });
      expect(written()).toEqual(['jellyfin fenwick']);
      expect(row('jellyfin').off_by).toBe('plan');
    });

    it('it stops also when Discord refuses it while the member is read', async () => {
      const id = automatic(row('jellyfin').id);
      const happened = whileReading(() => readingSays({ code: 'discord_refused' }));
      await work.settle();
      expect(happened.hits).toBe(1);
      expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'discord_refused' });
      expect(written()).toEqual([]);
    });

    it.each(['discord_offline', 'unexpected'])(
      'it waits also when that happens while the member is read, for an hour (%s)',
      async (code) => {
        const id = automatic(row('jellyfin').id);
        const happened = whileReading(() => readingSays({ code }));
        await work.settle();
        expect(happened.hits).toBe(1);
        expect(work.work(id)).toMatchObject(WAITS);
        await work.later(61 * MINUTE);
        expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'discord_offline' });
        expect(written()).toEqual([]);
      },
    );

    it.each(KINDS)('it asks no media server meanwhile (%s)', async (kind) => {
      const asked = () => work.world.calls.filter(({ service }) => service !== 'discord').length;
      await fails();
      const before = asked();
      const id =
        kind === 'automatic' ? automatic(...every(...NAMES)) : turnOff(kind, ...every(...NAMES));
      await work.settle();
      for (let n = 0; n < 3; n++) await work.later(MINUTE);
      expect(work.work(id)).toMatchObject(WAITS);
      expect(asked()).toBe(before);
      await fails('discord_refused');
      await work.later(MINUTE);
      expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'discord_refused' });
      expect(asked()).toBe(before);
    });

    it('it does not hold back what has no reason any more because of free access', async () => {
      await fails();
      const id = automatic(row('jellyfin').id);
      work.keep(WHO, 'free');
      await work.settle();
      expectPassed(id);
      const by_hand = turnOff('plan', row('jellyfin').id);
      await work.settle();
      expect(work.work(by_hand)).toMatchObject({ state: 'stopped', code: 'changed' });
      expect(written()).toEqual([]);
    });

    it('it does not wait when Discord is switched off', async () => {
      await fails();
      work.records.change((change) =>
        change.saveSetting('discord', { ...work.connection, on: false }),
      );
      const id = turnOff('plan', row('jellyfin').id);
      await work.settle();
      expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'not_connected' });
      expect(written()).toEqual([]);
    });

    it('nor when Discord has no server', async () => {
      await fails();
      work.records.change((change) =>
        change.saveSetting('discord', { ...work.connection, server_id: null }),
      );
      const id = turnOff('plan', row('jellyfin').id);
      await work.settle();
      expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'not_connected' });
      expect(written()).toEqual([]);
    });
  });

  it.each([
    ['the baseline is erased', () => readingSays(ERASED)],
    ['a chosen role is missing', () => readingSays({ code: 'role_missing' })],
    ['the last reading failed', () => readingSays({ code: 'discord_offline' })],
  ])('turns off somebody who is not in Discord also while %s', async (_, happens) => {
    const { person } = work.records.change((change) => change.addPerson('aunt', null));
    const { id: account } = row('jellyfin', 'juniper');
    work.records.change((change) => {
      change.linkAccount(account, person, 1);
      change.setKeep(person, 'plan');
    });
    happens();
    const id = work.create({
      ...request(),
      person_id: person,
      kind: 'turn_off',
      asked: { accounts: [account], because: 'free_ended' },
    });
    await work.settle();
    expect(work.work(id)).toMatchObject({ state: 'done', code: null });
    expect(written()).toEqual(['jellyfin juniper']);
  });

  describe.each(['owner', 'free_ended'] as const)('when the work says `%s`', (because) => {
    const automatically = () =>
      work.create({
        person_id: work.person(WHO).id,
        kind: 'turn_off',
        asked: { accounts: [row('jellyfin').id], because },
        by: 'automatic',
        occasion: since,
        held: false,
      });

    it('still turns nothing off for somebody who pays again', async () => {
      nowHas(...PAID, 'galleon');
      const id = automatically();
      await work.settle();
      expectPassed(id);
    });

    it('says that it was the plan, also after "Try again"', async () => {
      work.world.inject({
        service: 'jellyfin',
        call: 'set_policy',
        fault: { kind: 'status', status: 403 },
      });
      const id = automatically();
      await work.settle();
      expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'media_refused' });
      nowHas(...PAID, 'galleon');
      await tryAgain(id);
      expect(work.work(id)).toMatchObject({ by: 'owner', state: 'stopped', code: 'changed' });
      expect(written()).toHaveLength(1);
      nowHas(...PAID);
      await tryAgain(id);
      expect(work.work(id).state).toBe('done');
      expect(row('jellyfin')).toMatchObject({ is_on: false, off_by: 'plan' });
    });
  });

  it('tells which account it left because it is protected', async () => {
    const id = automatic(...every(WHO));
    live('jellyfin').policy.IsAdministrator = true;
    work.read('jellyfin');
    await work.settle();
    expect(written()).toEqual(['emby fenwick']);
    expect(work.work(id)).toMatchObject({
      state: 'stopped',
      code: 'protected_account',
      facts: { stopped: { facts: { account: { id: row('jellyfin').id } } } },
    });
  });

  it('does not say that it did what somebody else did', async () => {
    live('jellyfin').policy.IsDisabled = true;
    live('emby').policy.IsDisabled = true;
    work.read('emby'); // Of Jellyfin we do not know it yet.
    const id = automatic(...every(WHO));
    await work.settle();
    expect(work.work(id)).toMatchObject({ state: 'done', code: null });
    expect(written()).toEqual([]);
    work.read('jellyfin');
    for (const server of SERVERS) expect(row(server)).toMatchObject({ is_on: false, off_by: null });
    // So they are not offered as ours when the plan is back.
    const { roles } = work.world.discord;
    saved({
      roles: [roles.verified, roles.tos, roles.galleon] as DiscordId[],
      plan: 'galleon' as PlanId,
      qualifies: true,
      qualifies_changed_at: ago(1) as Occasion,
    });
    const asked = () =>
      questions(work.records.view(), NO_MATCHES, CURRENT, backups(), ago(0)).filter(
        ({ code }) => code === 'qualifies_again',
      );
    expect(asked()).toEqual([]);
    // The control: one that this app turned off is.
    const { id: ours } = row('emby');
    work.records.change((change) =>
      change.setAccountOn(ours, { is_on: false, off_by: 'plan', off_at: ago(1) }),
    );
    expect(asked()).toHaveLength(1);
  });

  it('keeps `owner` on an account that the owner had turned off', async () => {
    allOff('owner');
    const id = automatic(...every(...NAMES));
    await work.settle();
    expect(work.work(id).state).toBe('done');
    expect(written()).toEqual([]);
    for (const server of SERVERS) expect(row(server).off_by).toBe('owner');
  });

  it('asks the same again when the owner tries again', async () => {
    work.world.inject({
      service: 'jellyfin',
      call: 'set_policy',
      fault: { kind: 'status', status: 403 },
    });
    const id = automatic(row('jellyfin').id);
    await work.settle();
    expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'media_refused' });
    nowHas(...PAID, 'galleon');
    await tryAgain(id);
    expect(work.work(id)).toMatchObject({ by: 'owner', state: 'stopped', code: 'changed' });
    expect(written()).toHaveLength(1);
    nowHas(...PAID);
    work.keep(WHO, 'free');
    await tryAgain(id);
    expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'changed' });
    expect(written()).toHaveLength(1);
    work.keep(WHO, 'plan');
    await tryAgain(id);
    expect(work.work(id).state).toBe('done');
    expect(row('jellyfin')).toMatchObject({ is_on: false, off_by: 'plan' });
  });
});

it('turns nothing off after a real reading found that a chosen role is gone', async () => {
  nowHas(...PAID, 'galleon');
  for (let n = 0; n < 2; n++) expect((await readings('discord')).ok).toBe(true);
  switchOn(ago(0));
  await new Promise((resolve) => setTimeout(resolve, 5));
  nowHas(...PAID);
  expect((await readings('discord')).ok).toBe(true);
  expect(work.person(WHO).qualifies).toBe(false);
  since = work.person(WHO).qualifies_changed_at!;
  // As a second reading leaves it that began a quarter of an hour later.
  readingSays({ started_at: new Date(Date.parse(since) + 16 * MINUTE).toISOString() });
  await work.world.jellyfin.stop();
  const id = automatic(row('jellyfin').id);
  await work.settle();
  expect(work.work(id)).toMatchObject({ state: 'waiting', waits_for: 'jellyfin' });
  work.world.discord.deleteRole('tos');
  nowHas('verified', 'galleon');
  expect(await readings('discord')).toMatchObject({ refusal: { code: 'role_missing' } });
  await work.world.jellyfin.start();
  await work.later(MINUTE);
  expectPassed(id);
});

describe('automation, after the plan got smaller', () => {
  const third = () => every('fenwick_3');
  beforeEach(() => switchOn());

  it('turns off what the decrease left uncovered, and nothing else', async () => {
    smallerPlan('brigantine', third());
    const id = automatic(...third());
    await work.settle();
    expect(work.work(id).state).toBe('done');
    for (const server of SERVERS) {
      expect(is_off(server)).toEqual([false, false, true]);
      expect(row(server, 'fenwick_3').off_by).toBe('plan');
    }
  });

  it.each([
    ['they pay for more again', () => nowHas(...PAID, 'galleon')],
    ['they pay for something else', () => nowHas(...PAID, 'sloop')],
    ['they have two plan roles', () => nowHas(...PAID, 'brigantine', 'sloop')],
    [
      'the number was raised',
      () =>
        work.records.change((change) =>
          change.saveSetting('plans', {
            ...work.records.setting('plans'),
            plans: [work.plan('sloop', 1), work.plan('brigantine', 3), work.plan('galleon', 3)],
          }),
        ),
    ],
    ['the list is empty by now', () => saved({ plan_smaller_accounts: [] })],
  ])('turns nothing off when %s', async (_, happens) => {
    smallerPlan('brigantine', third());
    const id = automatic(...third());
    happens();
    await work.settle();
    expectPassed(id);
  });

  it('turns off nothing that is only above the number of today', async () => {
    // Lowered in Setup, or linked after the decrease: above the number, and not on the list.
    smallerPlan('sloop', third());
    const id = automatic(...every('fenwick_2', 'fenwick_3'));
    await work.settle();
    expect(written()).toEqual(['jellyfin fenwick_3', 'emby fenwick_3']);
    expect(work.work(id)).toMatchObject({
      state: 'stopped',
      code: 'changed',
      facts: { stopped: { facts: { account: { name: 'fenwick_2' } } } },
    });
    // The same after "Try again", when nobody asks `reason_gone` any more.
    await tryAgain(id);
    expect(work.work(id)).toMatchObject({ by: 'owner', state: 'stopped', code: 'changed' });
    expect(written()).toHaveLength(2);
  });

  it('leaves an account that was unlinked and linked again, also on "Try again"', async () => {
    smallerPlan('brigantine', third());
    await work.world.jellyfin.stop();
    const { id: account } = row('jellyfin', 'fenwick_3');
    const id = automatic(account);
    await work.settle();
    await work.later(61 * MINUTE);
    expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'media_offline' });
    await work.world.jellyfin.start();
    work.records.change((change) => {
      change.unlinkAccount(account);
      change.linkAccount(account, work.person(WHO).id, 3);
    });
    await tryAgain(id);
    expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'changed' });
    expect(written()).toEqual([]);
  });

  describe('goes by the list for `plan`, whatever the request ID says', () => {
    const byHand = (because: TurnOffBecause, ...accounts: AccountId[]) =>
      work.create({
        ...request(),
        request_id: `keep:${Math.random()}`,
        kind: 'turn_off',
        asked: { accounts, because },
      });

    it('leaves an account that was linked again on', async () => {
      const { id: account } = row('jellyfin', 'fenwick_3');
      smallerPlan('brigantine', [account]);
      await work.world.jellyfin.stop();
      const id = byHand('plan', account);
      await work.settle();
      work.records.change((change) => {
        change.unlinkAccount(account);
        change.linkAccount(account, work.person(WHO).id, 3);
      });
      await work.world.jellyfin.start();
      await work.later(MINUTE);
      expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'changed' });
      expect(written()).toEqual([]);
    });

    it('leaves an account on that only a number lowered in Setup leaves uncovered', async () => {
      const [second, last] = ['fenwick_2', 'fenwick_3'].map((name) => row('jellyfin', name).id);
      smallerPlan('brigantine', [last!]);
      work.records.change((change) =>
        change.saveSetting('plans', {
          ...work.records.setting('plans'),
          plans: [work.plan('sloop', 1), work.plan('brigantine', 1), work.plan('galleon', 3)],
        }),
      );
      const id = byHand('plan', second!, last!);
      await work.settle();
      expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'changed' });
      expect(written()).toEqual(['jellyfin fenwick_3']);
    });
  });

  it('sees that it left the list while the member is read', async () => {
    smallerPlan('brigantine', third());
    const { id: account } = row('jellyfin', 'fenwick_3');
    const id = turnOff('plan', account);
    const happened = work.world.inject({
      service: 'discord',
      call: 'member',
      fault: {
        kind: 'meanwhile',
        when: 'before',
        do: () =>
          work.records.change((change) => {
            change.unlinkAccount(account);
            change.linkAccount(account, work.person(WHO).id, 3);
          }),
      },
    });
    await work.settle();
    expect(happened.hits).toBe(1);
    expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'changed' });
    expect(written()).toEqual([]);
  });

  it('goes on for somebody who lost the rest too', async () => {
    smallerPlan('brigantine', third());
    const id = automatic(...third());
    nowHas(...PAID);
    await work.settle();
    expect(work.work(id).state).toBe('done');
    expect(written()).toEqual(['jellyfin fenwick_3', 'emby fenwick_3']);
  });
});

// --- free access ---------------------------------------------------------------------------------

describe('what `keep` asks for', () => {
  const keep = (answer: 'free' | 'plan') => {
    const { records } = work;
    const links = createLinks({
      records,
      now: () => ago(0),
      leftHolds: () => null,
      listed: ({ people }) => people,
      observe_only: false,
    });
    const person = work.person(WHO);
    const made = links.keep({
      person_id: person.id,
      seen: seenOfPerson(records.view(), person),
      request_id: `request-${Math.random()}`,
      keep: answer,
    } as Parameters<typeof links.keep>[0]);
    if (!made.ok) throw new Error(made.refusal.code);
    return made.value!.id;
  };
  beforeEach(() => work.keep(WHO, 'free'));

  it('turns off what the plan does not cover, without any decrease', async () => {
    nowHas(...PAID, 'sloop');
    work.read('discord');
    const id = keep('plan');
    await work.settle();
    expect(work.work(id).state).toBe('done');
    for (const server of SERVERS) {
      expect(is_off(server)).toEqual([false, true, true]);
      expect(row(server, 'fenwick_2').off_by).toBe('plan');
    }
  });

  it('is known by its reason, whatever its request ID says', async () => {
    work.keep(WHO, 'plan');
    nowHas(...PAID, 'sloop');
    work.read('discord');
    const id = turnOff('free_ended', ...every('fenwick_2'));
    await work.settle();
    expect(work.work(id).state).toBe('done');
    for (const server of SERVERS) {
      expect(is_off(server)).toEqual([false, true, false]);
      expect(row(server, 'fenwick_2').off_by).toBe('plan');
    }
    expect(work.history(WHO)).toContain('account_turned_off');
  });

  it('goes by the plan that Discord says now', async () => {
    nowHas(...PAID, 'sloop');
    work.read('discord');
    const id = keep('plan');
    nowHas(...PAID, 'brigantine');
    await work.settle();
    for (const server of SERVERS) expect(is_off(server)).toEqual([false, false, true]);
    expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'changed' });
  });

  it('turns nothing off for somebody with two plan roles now', async () => {
    nowHas(...PAID, 'sloop');
    work.read('discord');
    const id = keep('plan');
    nowHas(...PAID, 'sloop', 'galleon');
    await work.settle();
    expect(written()).toEqual([]);
    expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'changed' });
  });

  it('turns off everything of somebody without a plan, and passes over what is off', async () => {
    nowHas(...PAID);
    work.read('discord');
    live('emby', 'fenwick_2').policy.IsDisabled = true;
    work.read('emby');
    const id = keep('plan');
    await work.settle();
    expect(work.work(id).state).toBe('done');
    expect(written()).toHaveLength(5);
    expect(row('emby', 'fenwick_2')).toMatchObject({ is_on: false, off_by: null });
  });

  it('turns on again what the plan had turned off, and never what the owner had', async () => {
    work.keep(WHO, 'plan');
    allOff('plan');
    nowHas();
    work.read('discord');
    const by_owner = row('jellyfin', 'fenwick_2').id;
    work.records.change((change) =>
      change.setAccountOn(by_owner, { is_on: false, off_by: 'owner', off_at: ago(5) }),
    );
    const id = keep('free');
    await work.settle();
    expect(work.work(id).state).toBe('done');
    expect(is_off('emby')).toEqual([false, false, false]);
    expect(is_off('jellyfin')).toEqual([false, true, false]);
    expect(row('jellyfin', 'fenwick_2').off_by).toBe('owner');
  });

  it('ends what stands on a server that was disconnected, without waiting for it', async () => {
    nowHas(...PAID);
    work.read('discord');
    work.records.change((change) =>
      change.saveSetting('emby', {
        ...work.records.setting('emby'),
        state: 'not_connected',
        key: null,
      }),
    );
    const id = keep('plan');
    await work.settle();
    expect(is_off('jellyfin')).toEqual([true, true, true]);
    expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'not_connected' });
  });
});

// --- a last copy that waits ----------------------------------------------------------------------

describe('turning Emby on again while a last copy waits', () => {
  const pair = (name: string) => ({
    emby: row('emby', name).id as AccountId<'emby'>,
    jellyfin: row('jellyfin', name).id as AccountId<'jellyfin'>,
  });
  const ended = (...names: string[]) => {
    for (const name of names) {
      live('emby', name).policy.IsDisabled = true;
      const { id } = row('emby', name);
      work.records.change((change) =>
        change.setAccountOn(id, { is_on: false, off_by: 'emby_ended', off_at: ago(60) }),
      );
    }
    const id = work.create({ ...request(), kind: 'end_emby', asked: { pairs: names.map(pair) } });
    const waiting = { waits_for: null, code: null, finished_at: null } as const;
    work.records.change((change) => {
      change.moveWork(id, { ...waiting, state: 'running' });
      change.moveWork(id, { ...waiting, state: 'waiting', waits_for: 'next_emby_file' });
    });
    return id;
  };
  const expectEnded = (id: WorkId) => {
    expect(work.work(id)).toMatchObject({
      state: 'stopped',
      code: 'stopped_by_owner',
      facts: { stopped: { facts: { copy: null } } },
    });
    expect(work.history(WHO).filter((line) => line === 'work_ended')).toHaveLength(1);
  };
  const expectWaits = (id: WorkId) =>
    expect(work.work(id)).toMatchObject({ state: 'waiting', waits_for: 'next_emby_file' });

  it('ends the wait', async () => {
    const waiting = ended(WHO);
    const id = turnOn(row('emby').id);
    await work.settle();
    expect(work.work(id).state).toBe('done');
    expectEnded(waiting);
  });

  it('ends it also when somebody else had turned it on', async () => {
    const waiting = ended(WHO);
    live('emby').policy.IsDisabled = false;
    const id = turnOn(row('emby').id);
    await work.settle();
    expect(work.work(id).state).toBe('done');
    expect(written()).toEqual([]);
    expectEnded(waiting);
  });

  it('ends it also when the answer was lost', async () => {
    const waiting = ended(WHO);
    const reached = work.stall('turn_on', 'after');
    turnOn(row('emby').id);
    work.engine.run();
    await reached;
    expectWaits(waiting);
    await work.restart();
    await work.settle();
    expectEnded(waiting);
  });

  it('only when every pair of it is on again', async () => {
    const waiting = ended(WHO, 'fenwick_2');
    turnOn(row('emby').id);
    await work.settle();
    expect(is_off('emby').slice(0, 2)).toEqual([false, true]);
    expectWaits(waiting);
    turnOn(row('emby', 'fenwick_2').id);
    await work.settle();
    expectEnded(waiting);
  });

  it('leaves an End Emby alone that is done', async () => {
    const id = ended(WHO);
    work.records.change((change) => {
      const now = { waits_for: null, code: null, finished_at: null } as const;
      change.moveWork(id, { ...now, state: 'running' });
      change.endWork(id, { state: 'done', code: null });
    });
    const as_it_was = work.work(id);
    const on = turnOn(row('emby').id);
    await work.settle();
    expect(work.work(on).state).toBe('done');
    expect(is_off('emby')[0]).toBe(false);
    expect(work.work(id)).toEqual(as_it_was);
  });

  it('and not for another account, for Jellyfin, for turning off, or for a request refused', async () => {
    const waiting = ended(WHO);
    live('emby', 'fenwick_3').policy.IsDisabled = true;
    live('jellyfin').policy.IsDisabled = true;
    turnOn(row('emby', 'fenwick_3').id, row('jellyfin').id);
    await work.settle();
    expect(written()).toHaveLength(2);
    expectWaits(waiting);
    turnOff('owner', row('emby').id);
    await work.settle();
    expectWaits(waiting);
    expect(row('emby').off_by).toBe('emby_ended');
    work.world.inject({
      service: 'emby',
      call: 'set_policy',
      fault: { kind: 'status', status: 403 },
    });
    turnOn(row('emby').id);
    await work.settle();
    expectWaits(waiting);
  });
});

// --- older work ----------------------------------------------------------------------------------

it('"Check" on a turn-on that was left does not turn on what was turned off since', async () => {
  allOff('owner');
  nowHas(...PAID, 'sloop');
  const { clear } = lostAndUnreadable('jellyfin');
  const [first, second] = ['fenwick', 'fenwick_2'].map((name) => row('jellyfin', name).id);
  const old = turnOn(first!, second!);
  await work.settle();
  expect(work.work(old).state).toBe('checking');
  leave(old);
  clear();
  nowHas(...PAID, 'galleon');
  turnOn(second!);
  await work.settle();
  turnOff('owner', second!);
  await work.settle();
  const before = written();
  expect(before).toEqual(['jellyfin fenwick', 'jellyfin fenwick_2', 'jellyfin fenwick_2']);
  const expectLeft = (code: string) => {
    expect(written()).toEqual(before);
    expect(is_off('jellyfin')).toEqual([false, true, true]);
    expect(row('jellyfin', 'fenwick_2').off_by).toBe('owner');
    expect(work.work(old)).toMatchObject({ state: 'stopped', code });
  };
  await work.engine.check(old);
  await work.engine.idle();
  expect(work.steps(old)[0]).toBe('turn_on done');
  expectLeft('result_unknown'); // As the owner left it.
  expect(await tryAgain(old)).toMatchObject({ ok: true });
  expectLeft('changed');
});
