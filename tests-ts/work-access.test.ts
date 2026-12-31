/**
 * Turning on and off in the test world: both directions on both servers, crossed with everything
 * that can come of the request and with a restart at each point (D). Whether it may be done at all
 * is in `work-access-reason`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Account, StepTargets, WorkOf } from '../server/contracts.js';
import type { AccountId, MediaServer, WorkId } from '../server/http/answers.js';
import { createReadings } from '../server/readings.js';
import { createRoleNames } from '../server/role-names.js';
import { transfer } from '../server/transfer.js';
import { accessRules } from '../server/work/access.js';
import type { StepRules, WorkPlan } from '../server/work/engine.js';
import { makeRules } from '../server/work/make.js';
import { moveRules, turnOffRules } from '../server/work/move.js';
import { PretendFiles } from './fixtures/move.js';
import { MINUTE, startWork, type WorkWorld } from './fixtures/work.js';
import type { Fault, WorldCall } from './fixtures/world.js';

const WHO = 'fenwick'; // Galleon: `fenwick` on both servers, and two more on Emby.
let work: WorkWorld;
let again: WorldCall['call'][];
let end_copy: () => void;

/** A copy that sends nothing and ends when `end_copy` is called. */
const standInCopy = () => {
  const ended = new Promise<void>((resolve) => (end_copy = resolve));
  const rules: StepRules<'copy'> = {
    lane: 'copying',
    first_facts: (item) => ({ item, copy: null }),
    relies_on: () => null,
    async check({ records, work: now, item }) {
      const [pair] = (now as WorkOf<'copy'>).facts.asked.pairs;
      const target = ({ server, server_id, account_id, name }: Account) =>
        ({ server, server_id, account_id, name }) as const;
      const from = target(records.account(pair!.emby)!);
      const to = target(records.account(pair!.jellyfin)!);
      const facts = { item, copy: null };
      return {
        how: 'send',
        target: { from, to } as StepTargets['copy'],
        facts,
        login: null,
        async send() {
          await ended;
          return { how: 'ended', outcome: { state: 'done', value: facts } };
        },
      };
    },
  };
  const plan: WorkPlan<'copy'> = {
    steps: () => [{ n: 1, action: 'copy', item: 0 }],
    reason_gone: () => null,
    may_try_again: () => false,
  };
  return { rules, plan };
};

beforeEach(async () => {
  again = [];
  work = await startWork({
    more: ({ records, gate, discord }) => {
      const access = accessRules({
        gate,
        discord,
        read: createReadings({ records, gate, discord, role_names: createRoleNames() }).run,
        now: () => work?.now() ?? Date.now(),
      });
      const copy = standInCopy();
      return {
        plans: { ...access.plans, copy: copy.plan },
        rules: { ...access.rules, copy: copy.rules },
      };
    },
  });
  for (const server of ['emby', 'jellyfin'] as const) work.link(server, WHO, WHO);
});
afterEach(() => work.close({ again }));

const row = (server: MediaServer, name = WHO) =>
  work.records.view().accounts.find((each) => each.server === server && each.name === name)!;
const live = (server: MediaServer, name = WHO) => work.world[server].state.get(name);
const writes = () =>
  work.world.writes.filter(({ call }) => call === 'set_policy').map((w) => [w.service, w.target]);
/** The account is off (or on) on its server and in the records, as `off_by` says. */
function was(server: MediaServer, is_on: boolean, off_by: 'owner' | 'plan' | null = null): void {
  live(server).policy.IsDisabled = !is_on;
  work.read(server);
  const off_at = off_by && '2030-01-01T00:00:00.000Z';
  work.records.change((change) =>
    change.setAccountOn(
      row(server).id,
      is_on ? { is_on, off_by: null, off_at: null } : { is_on, off_by, off_at },
    ),
  );
}
const ask = (kind: 'turn_on' | 'turn_off', ...accounts: AccountId[]): WorkId => {
  const about = {
    person_id: work.person(WHO).id,
    by: 'owner',
    request_id: `request-${Math.random()}`,
  } as const;
  return kind === 'turn_on'
    ? work.create({ ...about, kind, asked: { accounts } })
    : work.create({ ...about, kind, asked: { accounts, because: 'owner' } });
};

/** "Leave it" of 2.3. */
const leave = (id: WorkId) =>
  work.records.change((change) =>
    change.endWork(id, { state: 'stopped', refusal: { code: 'result_unknown', facts: {} } }),
  );
/** So many requests are applied, their answers are lost, and nobody can read until `clear`. */
const lostAndUnreadable = (server: MediaServer, times: number) => {
  work.world.inject({ service: server, call: 'set_policy', times, fault: { kind: 'lost' } });
  const before = writes().length;
  const unreadable = work.world.inject({
    service: server,
    call: 'account',
    times: Infinity,
    when: ({ target }) =>
      writes()
        .slice(before)
        .some(([, written]) => written === target),
    fault: { kind: 'status', status: 503 },
  });
  return { clear: () => unreadable.remove() };
};

const CASES = (['emby', 'jellyfin'] as const).flatMap((server) =>
  (['turn_off', 'turn_on'] as const).map((kind) => ({ server, kind })),
);

describe.each(CASES)('$kind on $server', ({ server, kind }) => {
  const wanted = kind === 'turn_on';
  const inject = (call: WorldCall['call'], fault: Fault, more: { skip?: number } = {}) =>
    work.world.inject({ service: server, call, fault, ...more });
  const start = () => ask(kind, row(server).id);
  let before: Record<string, unknown>;

  beforeEach(() => {
    was(server, !wanted, wanted ? 'owner' : null);
    before = structuredClone(live(server).policy);
  });

  /** Switched once, with nothing else changed, and written down as our own doing. */
  function expectDone(id: WorkId, sends = 1): void {
    expect(work.steps(id).at(-1)).toBe(`${kind} done`);
    expect(work.work(id)).toMatchObject({ state: 'done', code: null });
    expect(live(server).policy).toEqual({ ...before, IsDisabled: !wanted });
    expect(row(server)).toMatchObject(
      wanted
        ? { is_on: true, off_by: null, off_at: null }
        : { is_on: false, off_by: 'owner', off_at: expect.any(String) },
    );
    expect(writes()).toEqual(Array(sends).fill([server, live(server).id]));
    expect(work.history(WHO).filter((code) => code.startsWith('account_'))).toEqual([
      wanted ? 'account_turned_on' : 'account_turned_off',
    ]);
  }
  /** Nothing about the account was written down. */
  const expectAsItWas = () =>
    expect(row(server)).toMatchObject({ is_on: !wanted, off_by: wanted ? 'owner' : null });

  it('switches the account and keeps every other permission', async () => {
    live(server).policy.EnableContentDownloading = false;
    live(server).policy.SomethingNew = { set: ['by', 'somebody'] };
    before = structuredClone(live(server).policy);
    const id = start();
    await work.settle();
    expectDone(id);
    const [line] = work.records.history({
      before: null,
      person_id: work.person(WHO).id,
      find: null,
      limit: 1,
    });
    expect(line!.facts).toEqual({ server, account: WHO, ...(wanted ? {} : { off_by: 'owner' }) });
    // A second look, a second start and a reading find nothing more to do.
    await work.restart();
    await work.later(60 * MINUTE);
    work.read(server);
    expectDone(id);
  });

  it('sends nothing when it is so already, and does not say that it did it', async () => {
    live(server).policy.IsDisabled = !wanted;
    const id = start();
    await work.settle();
    expect(work.work(id)).toMatchObject({ state: 'done', code: null });
    expect(work.records.steps(id)).toMatchObject([{ state: 'done', sent_at: null }]);
    expect(writes()).toEqual([]);
    expect(work.history(WHO)).not.toContain(`account_turned_${wanted ? 'on' : 'off'}`);
    work.read(server);
    expect(row(server)).toMatchObject({ is_on: wanted, off_by: null });
  });

  it('sends nothing when somebody else does it just before', async () => {
    // The first look is for the plan, the second directly before sending.
    const other = inject(
      'account',
      {
        kind: 'meanwhile',
        when: 'before',
        do: () => void (live(server).policy.IsDisabled = !wanted),
      },
      { skip: 1 },
    );
    const id = start();
    await work.settle();
    expect(other.hits).toBe(1);
    expect(work.records.steps(id)).toMatchObject([{ state: 'done', sent_at: null }]);
    expect(work.work(id).state).toBe('done');
    expect(writes()).toEqual([]);
    expectAsItWas();
  });

  it('stops when a permission changes just before, and keeps it on "Try again"', async () => {
    inject(
      'account',
      {
        kind: 'meanwhile',
        when: 'before',
        do: () => void (live(server).policy.EnableContentDownloading = false),
      },
      { skip: 1 },
    );
    const id = start();
    await work.settle();
    expect(work.work(id)).toMatchObject({
      state: 'stopped',
      code: 'changed',
      facts: { stopped: { facts: { account: { id: row(server).id }, is_on: !wanted } } },
    });
    expect(writes()).toEqual([]);
    expectAsItWas();
    before = { ...before, EnableContentDownloading: false };
    expect(work.engine.again(id, null)).toMatchObject({ ok: true });
    await work.engine.idle();
    expectDone(id);
  });

  it.each([401, 403])(
    'stops when it is refused with %i, and can be tried again',
    async (status) => {
      inject('set_policy', { kind: 'status', status });
      const id = start();
      await work.settle();
      expect(work.steps(id)).toEqual([`${kind} refused media_refused`]);
      expect(work.work(id)).toMatchObject({
        state: 'stopped',
        code: 'media_refused',
        facts: { stopped: { facts: { server } } },
      });
      expectAsItWas();
      await work.later(60 * MINUTE);
      expect(writes()).toHaveLength(1);
      work.engine.again(id, null);
      await work.engine.idle();
      expect(work.steps(id)).toEqual([`${kind} refused media_refused`, `${kind} done`]);
      expectDone(id, 2);
    },
  );

  const did: [string, Fault][] = [
    ['lost', { kind: 'lost' }],
    ['cut off', { kind: 'cut' }],
    ['a 500', { kind: 'status', status: 500, applied: true }],
    ['later than we waited', { kind: 'slow', ms: 1_500 }],
  ];
  it.each(did)('reads what a request did whose answer was %s', async (_, fault) => {
    inject('set_policy', fault);
    const id = start();
    await work.settle();
    await work.later(6_000);
    expectDone(id);
  });

  it.each([
    ['lost', { kind: 'lost', applied: false }],
    ['a 500', { kind: 'status', status: 500 }],
  ] as [string, Fault][])(
    'never repeats a request by itself that did nothing (%s)',
    async (_, fault) => {
      inject('set_policy', fault);
      const id = start();
      await work.settle();
      expect(work.steps(id)[0]).toMatch(`${kind} unknown`);
      expect(work.engine.again(id, null)).toMatchObject({ refusal: { code: 'changed' } });
      expect(work.engine.stop(id)).toMatchObject({ refusal: { code: 'changed' } });
      await work.later(2 * MINUTE);
      await work.restart();
      await work.settle();
      expect(work.work(id).state).toBe('checking');
      expectAsItWas();
      await work.later(4 * MINUTE);
      expect(work.steps(id)).toEqual([`${kind} not_done no_effect`]);
      expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'no_effect' });
      await work.later(60 * MINUTE);
      expect(writes()).toHaveLength(1);
      expectAsItWas();
      again = ['set_policy'];
      work.engine.again(id, null);
      await work.engine.idle();
      expectDone(id, 2);
    },
  );

  it('says `changed` when a lost request shows something else, with what was read', async () => {
    inject('set_policy', { kind: 'lost' });
    inject('set_policy', {
      kind: 'meanwhile',
      when: 'after',
      do: () => void (live(server).policy.EnableContentDownloading = false),
    });
    const id = start();
    await work.settle();
    await work.later(6 * MINUTE);
    expect(work.steps(id)).toEqual([`${kind} not_done changed`]);
    expect(work.records.steps(id)[0]!.facts).toMatchObject({ is_on: wanted });
    expect(work.work(id)).toMatchObject({
      state: 'stopped',
      code: 'changed',
      facts: { stopped: { facts: { account: { id: row(server).id }, is_on: wanted } } },
    });
    expect(work.history(WHO)).not.toContain(`account_turned_${wanted ? 'on' : 'off'}`);
    expect(writes()).toHaveLength(1);
  });

  describe('with a result that nobody can read', () => {
    async function unknown() {
      const held = inject('set_policy', { kind: 'hold' });
      const id = start();
      work.engine.run();
      await held.met;
      const unreadable = work.world.inject({
        service: server,
        call: 'account',
        times: Infinity,
        fault: { kind: 'status', status: 503 },
      });
      held.release();
      await work.engine.idle();
      return { id, unreadable };
    }

    it('stays unknown, keeps the person busy, and is found by "Check"', async () => {
      const { id, unreadable } = await unknown();
      for (let n = 0; n < 4; n++) await work.later(20 * MINUTE);
      await work.restart();
      await work.settle();
      expect(work.steps(id)[0]).toMatch(`${kind} unknown`);
      expect(work.work(id).state).toBe('checking');
      expect(work.engine.again(id, null)).toMatchObject({ refusal: { code: 'changed' } });
      expect(() => ask('turn_on', row(server).id)).toThrow('busy');
      unreadable.remove();
      expect(await work.engine.check(id)).toMatchObject({ ok: true, value: { state: 'done' } });
      expectDone(id);
    });

    it('stays as it is after "Leave it", until "Check"', async () => {
      const { id, unreadable } = await unknown();
      work.records.change((change) =>
        change.endWork(id, {
          state: 'stopped',
          refusal: { code: 'result_unknown', facts: {} },
        }),
      );
      unreadable.remove();
      await work.later(60 * MINUTE);
      await work.restart();
      await work.settle();
      expect(work.steps(id)[0]).toMatch(`${kind} unknown`);
      expect(work.work(id).state).toBe('stopped');
      expect(work.engine.again(id, null)).toMatchObject({ refusal: { code: 'changed' } });
      expectAsItWas();
      await work.engine.check(id);
      await work.engine.idle();
      expectDone(id);
    });
  });

  describe('when the app stops', () => {
    it('while it looks, begins again', async () => {
      const read = inject('account', { kind: 'hold' });
      const id = start();
      work.engine.run();
      await read.met;
      await work.kill();
      read.release();
      await work.start();
      await work.settle();
      expectDone(id);
    });

    it('just before the request, does not guess', async () => {
      const id = start();
      const reached = work.stall(kind, 'before');
      work.engine.run();
      await reached;
      await work.restart();
      await work.settle();
      expect(work.steps(id)[0]).toMatch(`${kind} unknown`);
      expect(writes()).toEqual([]);
      await work.later(6 * MINUTE);
      expect(work.steps(id)).toEqual([`${kind} not_done no_effect`]);
      expect(writes()).toEqual([]);
      work.engine.again(id, null);
      await work.engine.idle();
      expectDone(id);
    });

    it('just after the answer, reads it', async () => {
      const id = start();
      const reached = work.stall(kind, 'after');
      work.engine.run();
      await reached;
      await work.restart();
      await work.settle();
      expectDone(id);
    });

    it('while the request is out, reads what came of it', async () => {
      const held = inject('set_policy', { kind: 'hold' });
      const id = start();
      work.engine.run();
      await held.met;
      await work.kill();
      held.release();
      await work.start();
      await work.settle();
      expectDone(id);
    });

    it('or cannot save the answer, reads it', async () => {
      const id = start();
      work.failAfter(kind);
      await work.settle();
      await work.later(MINUTE);
      expectDone(id);
      expect(work.log).not.toEqual([]);
    });
  });

  it('waits for a server that cannot be read, for an hour, and sends once', async () => {
    await work.world[server].stop();
    const id = start();
    await work.settle();
    expect(work.work(id)).toMatchObject({ state: 'waiting', waits_for: server });
    await work.later(30 * MINUTE);
    await work.world[server].start();
    await work.later(MINUTE);
    expectDone(id);
  });

  it('stops when the hour is over', async () => {
    await work.world[server].stop();
    const id = start();
    await work.settle();
    await work.later(61 * MINUTE);
    expect(work.work(id)).toMatchObject({
      state: 'stopped',
      code: 'media_offline',
      facts: { stopped: { facts: { server } } },
    });
    await work.world[server].start();
    await work.later(60 * MINUTE);
    expect(writes()).toEqual([]);
    expectAsItWas();
  });

  it('stops and frees the lane when the server is disconnected while it waits', async () => {
    await work.world[server].stop();
    const id = start();
    await work.settle();
    const connected = work.records.setting(server);
    work.records.change((change) =>
      change.saveSetting(server, { ...connected, state: 'not_connected', key: null } as never),
    );
    await work.later(MINUTE);
    expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'not_connected' });
    await work.world[server].start();
    const make = work.make('pepper_moth', 1);
    await work.settle();
    expect(work.work(make).state === 'done').toBe(server === 'emby');
    expect(writes().filter(([, target]) => target === live(server).id)).toEqual([]);
  });

  it('starts nothing while the app only observes', async () => {
    const id = start();
    await work.stop();
    await work.start(true);
    await work.settle();
    expect(work.steps(id)).toEqual([]);
    expect(work.work(id).state).toBe('waiting');
    expect(writes()).toEqual([]);
  });

  it('writes to nobody who was not named', async () => {
    const others = () =>
      (['emby', 'jellyfin'] as const).flatMap((each) =>
        [...work.world[each].state.accounts.values()]
          .filter((account) => each !== server || account.name !== WHO)
          .map((account) => structuredClone({ ...account.policy, id: account.id })),
      );
    const as_they_were = others();
    for (const [name, slot] of [
      ['fenwick_2', 2],
      ['fenwick_3', 3],
    ] as const)
      work.link('emby', name, WHO, slot);
    const id = start();
    await work.settle();
    expectDone(id);
    expect(others()).toEqual(as_they_were);
  });
});

// --- several accounts ----------------------------------------------------------------------------

describe('several accounts of one person', () => {
  const ids = () => [row('emby').id, row('emby', 'fenwick_2').id, row('jellyfin').id];
  beforeEach(() => work.link('emby', 'fenwick_2', WHO, 2));

  it('go off one after the other, each in a step of its own', async () => {
    const id = ask('turn_off', ...ids());
    await work.settle();
    expect(work.steps(id)).toEqual(Array(3).fill('turn_off done'));
    // Jellyfin first, and each step has the number of its place in what was asked.
    expect(writes()).toEqual([
      ['jellyfin', live('jellyfin').id],
      ['emby', live('emby').id],
      ['emby', live('emby', 'fenwick_2').id],
    ]);
    expect(work.records.steps(id).map(({ n, facts }) => [n, facts])).toMatchObject([
      [1, { item: 0 }],
      [2, { item: 1 }],
      [3, { item: 2 }],
    ]);
    expect(work.records.steps(id).map(({ target }) => target)).toMatchObject([
      { name: 'fenwick' },
      { name: 'fenwick_2' },
      { server: 'jellyfin' },
    ]);
  });

  it.each(['turn_off', 'turn_on'] as const)(
    'do not wait for an Emby that does not answer (%s)',
    async (kind) => {
      const off = kind === 'turn_off';
      if (!off) was('jellyfin', false, 'owner');
      const held = work.world.inject({
        service: 'emby',
        call: 'accounts',
        times: Infinity,
        fault: { kind: 'hold' },
      });
      ask(kind, ...ids());
      work.engine.run();
      await held.met;
      // The first request to Emby is still out.
      expect(live('jellyfin').policy.IsDisabled).toBe(off);
      expect(row('jellyfin').is_on).toBe(!off);
      held.release();
      held.remove();
      await work.engine.idle();
    },
  );

  it('end when one stops, also while Emby is down', async () => {
    await work.world.emby.stop();
    work.world.inject({
      service: 'jellyfin',
      call: 'account',
      skip: 1,
      fault: {
        kind: 'meanwhile',
        when: 'before',
        do: () => void (live('jellyfin').policy.EnableContentDownloading = false),
      },
    });
    const id = ask('turn_off', ...ids());
    await work.settle();
    expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'changed' });
    await work.world.emby.start();
    await work.later(MINUTE);
    expect(writes()).toEqual([]);
    expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'changed' });
  });

  it('do not wait for Emby while it is down', async () => {
    await work.world.emby.stop();
    const id = ask('turn_off', ...ids());
    await work.settle();
    expect(live('jellyfin').policy.IsDisabled).toBe(true);
    expect(row('jellyfin')).toMatchObject({ is_on: false, off_by: 'owner' });
    expect(work.work(id)).toMatchObject({ state: 'waiting', waits_for: 'emby' });
    await work.world.emby.start();
    await work.later(MINUTE);
    expect(work.work(id).state).toBe('done');
    expect(writes()).toHaveLength(3);
  });

  it.each([
    ['refused', { kind: 'status', status: 403 }, 'media_refused'],
    ['unknown', { kind: 'lost', applied: false }, 'no_effect'],
  ] as [string, Fault, string][])('do not wait for one that is %s', async (_, fault, code) => {
    work.world.inject({ service: 'emby', call: 'set_policy', fault });
    const id = ask('turn_off', ...ids());
    await work.settle();
    const [first, ...rest] = work.steps(id);
    expect(first).not.toBe('turn_off done');
    expect(rest).toEqual(['turn_off done', 'turn_off done']);
    await work.later(6 * MINUTE);
    expect(work.work(id)).toMatchObject({ state: 'stopped', code });
    // Which account it was stands in its step.
    expect(work.records.steps(id)[0]!.target).toMatchObject({ server: 'emby', name: WHO });
    expect(row('emby')).toMatchObject({ is_on: true, off_by: null });
    expect(writes()).toHaveLength(3);
    // Only that one is tried again.
    if (code === 'no_effect') again = ['set_policy'];
    work.engine.again(id, null);
    await work.engine.idle();
    expect(work.work(id).state).toBe('done');
    expect(writes()).toHaveLength(4);
    expect(row('emby')).toMatchObject({ is_on: false, off_by: 'owner' });
  });

  it('go off while a long copy has the other lane', async () => {
    const copy = work.create({
      person_id: work.person('juniper').id,
      kind: 'copy',
      asked: {
        pairs: [
          {
            emby: row('emby', 'juniper').id as AccountId<'emby'>,
            jellyfin: row('jellyfin', 'juniper').id as AccountId<'jellyfin'>,
          },
        ],
      },
      by: 'owner',
      request_id: 'request-copy',
    });
    work.engine.run();
    await expect.poll(() => work.steps(copy)).toEqual(['copy sent']);
    const id = ask('turn_off', ...ids());
    work.engine.run();
    await expect.poll(() => work.work(id).state).toBe('done');
    expect(work.work(copy).state).toBe('running');
    end_copy();
    await work.engine.idle();
    expect(work.work(copy).state).toBe('done');
  });
});

// --- later work about the same account -----------------------------------------------------------

it('a request that the owner left does not write over newer work when it is checked', async () => {
  const { id } = row('jellyfin');
  const held = work.world.inject({
    service: 'jellyfin',
    call: 'set_policy',
    fault: { kind: 'lost', applied: false },
  });
  const old = ask('turn_off', id);
  await work.settle();
  expect(held.hits).toBe(1);
  work.records.change((change) =>
    change.endWork(old, {
      state: 'stopped',
      refusal: { code: 'result_unknown', facts: {} },
    }),
  );
  again = ['set_policy'];
  await work.later(MINUTE);
  const newer = ask('turn_off', id);
  await work.settle();
  expect(work.work(newer).state).toBe('done');
  const as_written = row('jellyfin');
  await work.later(MINUTE);
  await work.engine.check(old);
  await work.engine.idle();
  expect(work.steps(old)).toEqual(['turn_off done']);
  expect(row('jellyfin')).toEqual(as_written);
  expect(writes()).toHaveLength(2);
  // Nor is it told a second time.
  expect(work.history(WHO).filter((code) => code === 'account_turned_off')).toHaveLength(1);
});

it('the newer of two requests is written down, also when the clock was set back between them', async () => {
  ask('turn_off', row('jellyfin').id);
  await work.settle();
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() - 10 * MINUTE });
  try {
    ask('turn_on', row('jellyfin').id);
    await work.settle();
  } finally {
    vi.useRealTimers();
  }
  expect(live('jellyfin').policy.IsDisabled).toBe(false);
  expect(row('jellyfin')).toMatchObject({ is_on: true, off_by: null, off_at: null });
  expect(
    work
      .history(WHO)
      .filter((code) => code.startsWith('account_'))
      .sort(),
  ).toEqual(['account_turned_off', 'account_turned_on']);
});

it.each([
  ['Emby', ['emby'], 'turn_off done'],
  // The old request shows no effect any more.
  ['both', ['emby', 'jellyfin'], 'turn_off not_done no_effect'],
] as const)(
  '"Check" on a turn-off that was left does not turn off what is on again (%s)',
  async (_, on_again, settled) => {
    const { clear } = lostAndUnreadable('jellyfin', 1);
    await work.world.emby.stop();
    const old = ask('turn_off', row('jellyfin').id, row('emby').id);
    await work.settle();
    expect(work.steps(old)[0]).toMatch('turn_off unknown');
    leave(old);
    clear();
    await work.world.emby.start();
    ask('turn_off', row('emby').id);
    await work.settle();
    ask('turn_on', ...on_again.map((server) => row(server).id));
    await work.settle();
    const before = writes();
    expect(before).toHaveLength(2 + on_again.length);
    await work.later(6 * MINUTE);
    const expectLeft = (code: string) => {
      expect(writes()).toEqual(before);
      for (const server of on_again) {
        expect(live(server).policy.IsDisabled).toBe(false);
        expect(row(server)).toMatchObject({ is_on: true, off_by: null });
      }
      expect(work.work(old)).toMatchObject({ state: 'stopped', code });
    };
    await work.engine.check(old);
    await work.engine.idle();
    expect(work.steps(old)[0]).toBe(settled);
    expectLeft('result_unknown'); // As the owner left it.
    expect(work.engine.again(old, null)).toMatchObject({ ok: true });
    await work.engine.idle();
    expectLeft('changed');
  },
);

it("an account that is somebody else's when its old request is checked gets no reason", async () => {
  const { id } = row('jellyfin');
  const held = work.world.inject({
    service: 'jellyfin',
    call: 'set_policy',
    fault: { kind: 'hold' },
  });
  const old = ask('turn_off', id);
  work.engine.run();
  await held.met;
  const unreadable = work.world.inject({
    service: 'jellyfin',
    call: 'account',
    times: Infinity,
    fault: { kind: 'status', status: 503 },
  });
  held.release();
  await work.engine.idle();
  const { id: pepper_moth } = work.person('pepper_moth');
  work.records.change((change) => {
    change.endWork(old, {
      state: 'stopped',
      refusal: { code: 'result_unknown', facts: {} },
    });
    change.unlinkAccount(id);
    change.linkAccount(id, pepper_moth, 1);
  });
  unreadable.remove();
  await work.engine.check(old);
  await work.engine.idle();
  expect(work.steps(old)).toEqual(['turn_off done']);
  expect(row('jellyfin')).toMatchObject({ person_id: pepper_moth, is_on: false, off_by: null });
  expect(work.history('pepper_moth')).not.toContain('account_turned_off');
});

// --- beside the real End Emby --------------------------------------------------------------------

describe('beside an End Emby whose last copy waits', () => {
  let files: PretendFiles;
  /** One title on both servers, which they have not watched when their history is first copied. */
  const titles = () => {
    const { emby, jellyfin } = work.world;
    const [found] = emby.state.titles.flatMap(({ Id, Name, Type }) => {
      const same = jellyfin.state.titles.filter((title) => title.Name === Name);
      return Type === 'Movie' && same.length === 1 ? [{ emby: Id, jellyfin: same[0]!.Id }] : [];
    });
    return found!;
  };

  /** The rules of 2.5, 2.6 and 2.7 in one engine, as the app joins them. */
  async function startJoined(timeoutMs = 700): Promise<void> {
    await work.close();
    const now = () => work?.now() ?? Date.now();
    files = new PretendFiles(() => work.world, now);
    work = await startWork({
      timeoutMs,
      sends: ['openTransfer'],
      more({ records, gate, discord, guard }) {
        const read = createReadings({ records, gate, discord, role_names: createRoleNames() }).run;
        const make = makeRules({ gate, discord, read, unanswered: () => 0, now });
        const sent = guard({ ...transfer }, ['copy']);
        const move = moveRules({ gate, discord, transfer: sent, files, read, make, now });
        const access = accessRules({ gate, discord, read, now });
        return {
          plans: { ...access.plans, copy: move.copy_again, end_emby: move.end_emby },
          rules: {
            copy: move.copy,
            send_emby_off: move.send_emby_off,
            turn_on: access.rules.turn_on,
            turn_off: turnOffRules(move.turn_off, access.rules.turn_off),
          },
        };
      },
    });
    work.records.change((change) => change.saveSetting('folders', work.world.folder_pairs));
    for (const server of ['emby', 'jellyfin'] as const) work.link(server, WHO, WHO);
    work.link('emby', 'fenwick_2', WHO, 2);
    for (const server of ['emby', 'jellyfin'] as const) live(server).marks.delete(titles()[server]);
    files.night();
    const copy = work.create({ ...about(), kind: 'copy', asked: { pairs: pairs() } });
    await work.settle();
    expect(work.work(copy)).toMatchObject({ state: 'done' });
  }
  const about = () => ({
    person_id: work.person(WHO).id,
    by: 'owner' as const,
    request_id: `request-${Math.random()}`,
  });
  const pairs = () => [
    {
      emby: row('emby').id as AccountId<'emby'>,
      jellyfin: row('jellyfin').id as AccountId<'jellyfin'>,
    },
  ];
  const endEmby = () => work.create({ ...about(), kind: 'end_emby', asked: { pairs: pairs() } });
  const WAITS = { state: 'waiting', waits_for: 'next_emby_file' };
  /** The next night comes, and what they watched on the last day arrives. */
  async function expectLastCopy(id: WorkId): Promise<void> {
    const seen = () => live('jellyfin').marks.get(titles().jellyfin)?.Played === true;
    expect(seen()).toBe(false);
    live('emby').marks.set(titles().emby, { Played: true });
    await work.later(6 * 60 * MINUTE);
    files.night();
    await work.settle();
    expect(work.work(id).state).toBe('done');
    expect(seen()).toBe(true);
  }

  it('"Check" on a turn-on that was left sends nothing, and the last copy still comes', async () => {
    await startJoined();
    ask('turn_off', row('emby').id, row('jellyfin').id);
    await work.settle();
    const { clear } = lostAndUnreadable('jellyfin', 1);
    await work.world.emby.stop();
    const old = ask('turn_on', row('jellyfin').id, row('emby').id);
    await work.settle();
    expect(work.steps(old)[0]).toMatch('turn_on unknown');
    leave(old);
    clear();
    await work.world.emby.start();
    const end = endEmby();
    await work.settle();
    expect(work.work(end)).toMatchObject(WAITS);
    const before = writes();
    const expectLeft = (code: string) => {
      expect(work.work(old)).toMatchObject({ state: 'stopped', code });
      expect(writes()).toEqual(before);
      expect(live('emby').policy.IsDisabled).toBe(true);
      expect(work.work(end)).toMatchObject(WAITS);
    };
    await work.engine.check(old);
    await work.engine.idle();
    expect(work.steps(old)[0]).toBe('turn_on done');
    expectLeft('result_unknown'); // As the owner left it.
    expect(work.engine.again(old, null)).toMatchObject({ ok: true });
    await work.engine.idle();
    expectLeft('changed');
    await expectLastCopy(end);
  });

  it('an "it is on" that was read before End Emby does not end the wait', async () => {
    await startJoined(5_000);
    const both = [row('emby').id, row('emby', 'fenwick_2').id];
    ask('turn_off', ...both);
    await work.settle();
    const { clear } = lostAndUnreadable('emby', 2);
    const old = ask('turn_on', ...both);
    await work.settle();
    expect(work.steps(old)).toEqual([
      expect.stringMatching('turn_on unknown'),
      expect.stringMatching('turn_on unknown'),
    ]);
    leave(old);
    clear();
    // The first is read as on, and while the second is read, End Emby turns the first off.
    const second = work.world.inject({
      service: 'emby',
      call: 'account',
      when: ({ target }) => target === row('emby', 'fenwick_2').account_id,
      fault: { kind: 'hold' },
    });
    const checked = work.engine.check(old);
    await second.met;
    const end = endEmby();
    work.engine.run();
    await expect.poll(() => work.work(end), { timeout: 4_000 }).toMatchObject(WAITS);
    second.release();
    await checked;
    await work.engine.idle();
    expect(work.steps(old)).toEqual(['turn_on done', 'turn_on done']);
    expect(row('emby')).toMatchObject({ is_on: false, off_by: 'emby_ended' });
    expect(row('emby', 'fenwick_2')).toMatchObject({ is_on: true, off_by: null });
    expect(work.work(end)).toMatchObject(WAITS);
    await expectLastCopy(end);
    again = ['set_policy'];
  });
});
