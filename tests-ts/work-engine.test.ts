/**
 * The engine itself: lanes, waiting, stopping, closing and observe-only. The actions of 2.6 and 2.7
 * are stood in for by small rules that send nothing outside; the real makes and messages come from
 * the test world. What each real action does with each result is in `work-make` and `work-login`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  Account,
  FileId,
  MediaGate,
  Records,
  StepKey,
  StepRef,
  StepTargets,
} from '../server/contracts.js';
import type { AccountId, WorkId } from '../server/http/answers.js';
import { refuse } from '../server/refuse.js';
import {
  createEngine,
  endWithCode,
  isOvertaken,
  type AllStepRules,
  type Ended,
  type Halt,
  type StepRules,
  type WorkPlan,
  type WorkPlans,
} from '../server/work/engine.js';
import { MINUTE, startWork, type WorkOptions, type WorkWorld } from './fixtures/work.js';

let work: WorkWorld;
const start = async (options: WorkOptions = {}) => (work = await startWork(options));
afterEach(() => work.close());

const id_of = (server: 'emby' | 'jellyfin', name: string): AccountId =>
  work.records.view().accounts.find((each) => each.server === server && each.name === name)!.id;
const discordOffFor = (name: string) =>
  void work.world.discord.gateway.faults.unverifiable.add(work.person(name).discord_id!);

// --- stand-ins -----------------------------------------------------------------------------------

const targetOf = ({ server, server_id, account_id, name }: Account) =>
  ({ server, server_id, account_id, name }) as StepTargets['turn_off'];
type SwitchEnded = Ended<'turn_off'>['outcome'] | { readonly throws: true };

/** What the stand-ins say, by the name of the account, and what they were asked. */
function script() {
  const says = {
    check: new Map<string, Halt | 'already' | 'throws' | (() => void)>(),
    send: new Map<string, SwitchEnded>(),
    settle: new Map<string, Ended<'turn_off'>['outcome']>(),
    settle_stops: new Map<string, Ended<'turn_off'>['stops']>(),
    /** What happens during a look, between what it has seen and its end. */
    during_look: null as (() => void | Promise<void>) | null,
    /** The same for what the send, or a check that found it so already, says. */
    stops: new Map<string, Ended<'turn_off'>['stops']>(),
    may_try_again: true,
    reason_gone: null as ReturnType<WorkPlan<'turn_off'>['reason_gone']>,
    goes_on: false,
    file_is_usable: true,
    switches_after: false,
    /** The number of the work whose plan fails. */
    broken: null as WorkId | null,
    plan_check: 'passes' as 'passes' | 'throws' | Halt,
    copy_check: 'passes' as 'passes' | 'throws',
    copy: null as
      ((step: StepRef<'copy'>, stop: AbortSignal) => Promise<Ended<'copy'> | null>) | null,
    settled_copy: {
      state: 'unknown',
      refusal: refuse('result_unknown'),
    } as Ended<'copy'>['outcome'],
  };
  const sent: string[] = [];
  const checked: string[] = [];
  /** Every look at a request without a result, by the name of the account. */
  const looked: string[] = [];
  const stops: unknown[] = [];

  const accountsOf = (records: { account(id: AccountId): Account | null }, asked: unknown) => {
    const { accounts, pairs } = asked as {
      accounts?: AccountId[];
      pairs?: { emby: AccountId; jellyfin: AccountId }[];
    };
    return (accounts ?? pairs!.map(({ emby }) => emby)).map((id) => records.account(id)!);
  };
  const turn_off: StepRules<'turn_off'> = {
    lane: 'other',
    independent: true,
    first_facts: (item) => ({ item, planned: null, is_on: null }),
    relies_on: (records, { facts }, item) => accountsOf(records, facts.asked)[item],
    async check({ records, work: now, item }) {
      const account = accountsOf(records, now.facts.asked)[item]!;
      checked.push(account.name);
      const stopping = says.stops.has(account.name) ? { stops: says.stops.get(account.name)! } : {};
      const verdict = says.check.get(account.name);
      if (verdict === 'throws') throw new Error(`about ${account.name}`);
      if (typeof verdict === 'function') verdict();
      else if (verdict === 'already')
        return {
          how: 'nothing_to_send',
          ...stopping,
          write: (change, key) =>
            change.settleStep<'turn_off'>(key, { state: 'already', target: targetOf(account) }),
        };
      else if (verdict) return verdict;
      const facts = {
        item,
        planned: { before: 'before' as never, after: 'after' as never },
        is_on: null,
      };
      return {
        how: 'send',
        target: targetOf(account),
        facts,
        login: null,
        async send() {
          sent.push(account.name);
          await new Promise((resolve) => setTimeout(resolve, 5));
          const outcome = says.send.get(account.name) ?? { state: 'done', value: facts };
          if ('throws' in outcome) throw new Error(`about ${account.name}`);
          return { how: 'ended', ...stopping, outcome };
        },
      };
    },
    async settle({ target }) {
      looked.push(target.name);
      const seen: Ended<'turn_off'> = {
        how: 'ended',
        ...(says.settle_stops.has(target.name)
          ? { stops: says.settle_stops.get(target.name)! }
          : {}),
        outcome: says.settle.get(target.name) ?? {
          state: 'unknown',
          refusal: refuse('result_unknown'),
        },
      };
      await says.during_look?.();
      return seen;
    },
  };
  const copy: StepRules<'copy'> = {
    lane: 'copying',
    stoppable: true,
    first_facts: (item) => ({ item, copy: null }),
    relies_on: () => null,
    async check({ records, work: now, item, stop }) {
      if (now.kind === 'end_emby') {
        checked.push('the file');
        if (!says.goes_on || !says.file_is_usable) return { how: 'wait_for_file' };
      }
      const pair = (now.facts.asked as { pairs: { emby: AccountId; jellyfin: AccountId }[] }).pairs[
        item
      ]!;
      const [from, to] = [records.account(pair.emby)!, records.account(pair.jellyfin)!].map(
        targetOf,
      );
      stop.addEventListener('abort', () => stops.push(stop.reason));
      return {
        how: 'send',
        target: { from, to } as StepTargets['copy'],
        facts: { item, copy: null },
        login: null,
        async send(step) {
          sent.push('copy');
          return says.copy
            ? says.copy(step, stop)
            : { how: 'ended', outcome: { state: 'done', value: { item, copy: null } } };
        },
      };
    },
    settle: async () => ({ how: 'ended', outcome: says.settled_copy }),
  };
  const plans: WorkPlans = {
    turn_off: {
      steps: ({ id, facts }) => {
        if (id === says.broken) throw new Error('about somebody');
        return facts.asked.accounts.map((_, item) => ({ n: item + 1, action: 'turn_off', item }));
      },
      check: async () => {
        if (says.plan_check === 'throws') throw new Error('about somebody');
        return says.plan_check === 'passes' ? null : says.plan_check;
      },
      reason_gone: () => says.reason_gone,
      may_try_again: () => says.may_try_again,
    },
    copy: {
      steps: ({ id, facts }) => {
        if (id === says.broken) throw new Error('about somebody');
        return facts.asked.pairs.map((_, item) => ({ n: item + 1, action: 'copy', item }));
      },
      check: async () => {
        if (says.copy_check === 'throws') throw new Error('about somebody');
        return null;
      },
      reason_gone: () => null,
      may_try_again: () => true,
    },
    end_emby: {
      steps: ({ id }) => {
        if (id === says.broken) throw new Error('about somebody');
        return [
          { n: 1, action: 'turn_off', item: 0 },
          { n: 2, action: 'copy', item: 0 },
          // As the message about one account, which comes before the turn-off of the next.
          ...(says.switches_after ? [{ n: 3, action: 'turn_off', item: 1 } as const] : []),
        ];
      },
      reason_gone: () => null,
      may_try_again: () => true,
      goes_on: () => says.goes_on,
    },
  };
  const rules: AllStepRules = { turn_off, copy };
  return { says, sent, checked, looked, stops, more: () => ({ plans, rules }) };
}

const turnOff = (person: string, ...accounts: AccountId[]): WorkId =>
  work.create({
    person_id: work.person(person).id,
    kind: 'turn_off',
    asked: { accounts, because: 'owner' },
    by: 'owner',
    request_id: `request-${Math.random()}`,
  });
const pairOf = (emby: string, jellyfin: string) => [
  {
    emby: id_of('emby', emby) as AccountId<'emby'>,
    jellyfin: id_of('jellyfin', jellyfin) as AccountId<'jellyfin'>,
  },
];
const withPair = (kind: 'copy' | 'end_emby', person: string): WorkId =>
  work.create({
    person_id: work.person(person).id,
    kind,
    asked: { pairs: pairOf('Aunt Rosalind', 'fenwick') },
    by: 'owner',
    request_id: `request-${Math.random()}`,
  });
const names = () => ({
  a: id_of('emby', 'Aunt Rosalind'),
  b: id_of('emby', 'blank_page'),
  c: id_of('emby', 'shut_door'),
});

// --- lanes ---------------------------------------------------------------------------------------

describe('the lanes', () => {
  it('do one piece of work at a time, in the order in which it came', async () => {
    await start();
    const list = work.world.inject({
      service: 'jellyfin',
      call: 'accounts',
      fault: { kind: 'hold' },
    });
    const ids = [
      work.make('pepper_moth', 2),
      work.make('brass_anchor_2', 1),
      work.make('fenwick', 2),
    ];
    work.engine.run();
    await list.met;
    work.engine.run();
    expect(ids.map((id) => work.work(id).state)).toEqual(['running', 'waiting', 'waiting']);
    list.release();
    await work.engine.idle();
    expect(ids.map((id) => work.work(id).code)).toEqual([null, null, null]);
    expect(ids.map((id) => work.work(id).state)).toEqual(['done', 'done', 'done']);
    const made = work.world.writes.filter(({ call }) => call === 'make_account');
    expect(made.map(({ target }) => target)).toEqual([
      'pepper_moth_2',
      'brass_anchor_2',
      'fenwick_2',
    ]);
  });

  it('are two: a long copy keeps nobody else waiting', async () => {
    const { says, more } = script();
    await start({ more });
    let end = () => {};
    const ended = new Promise<void>((resolve) => (end = resolve));
    says.copy = async () => {
      await ended;
      return { how: 'ended', outcome: { state: 'done', value: { item: 0, copy: null } } };
    };
    const copies = ['fenwick', 'old_tide'].map((name) => withPair('copy', name));
    const make = work.make('pepper_moth', 1);
    work.engine.run();
    await expect.poll(() => work.work(make).state).toBe('done');
    expect(copies.map((id) => work.work(id).state)).toEqual(['running', 'waiting']);
    end();
    await work.engine.idle();
    expect(copies.map((id) => work.work(id).state)).toEqual(['done', 'done']);
  });

  it('are freed by a result that is not known', async () => {
    await start();
    work.world.inject({ service: 'jellyfin', call: 'make_account', fault: { kind: 'lost' } });
    const proof = work.world.inject({
      service: 'jellyfin',
      call: 'sign_in',
      times: Infinity,
      fault: { kind: 'status', status: 403 }, // It proves nothing.
    });
    const first = work.make('pepper_moth', 1);
    const second = work.make('brass_anchor_2', 1);
    await work.settle();
    expect(work.work(first).state).toBe('checking');
    expect(work.work(second).state).toBe('done');
    // The person stays busy: a second make could be a second account.
    expect(() => work.make('pepper_moth', 2)).toThrow('busy');
    proof.remove();
    await work.later(6_000);
    expect(work.work(first).state).toBe('done');
  });

  it('are freed by a read that fails, and nobody is kept from their turn by it', async () => {
    await start();
    discordOffFor('pepper_moth');
    discordOffFor('fenwick');
    const dead = [work.make('pepper_moth', 1), work.make('fenwick', 2)];
    const fine = work.make('brass_anchor_2', 1);
    for (let n = 0; n < 4; n++) await work.later(MINUTE);
    expect(dead.map((id) => work.work(id).waits_for)).toEqual(['discord', 'discord']);
    expect(work.work(fine).state).toBe('done');
    expect(() => work.make('pepper_moth', 2)).toThrow('busy');
    // They are asked in turn, and not only the first one of them.
    const asked = work.world.calls.filter(({ call }) => call === 'member');
    for (const name of ['pepper_moth', 'fenwick'])
      expect(asked.filter(({ target }) => target === work.person(name).discord_id)).not.toEqual([]);
  });

  it.each(['waiting', 'checking', 'running'])(
    'are not held up by work whose plan fails while it is %s',
    async (state) => {
      const { says, sent, more } = script();
      await start({ more });
      says.send.set('Aunt Rosalind', { throws: true });
      const bad = turnOff('shut_door', names().a);
      if (state === 'checking') await work.settle();
      if (state === 'running') {
        // As a killed process leaves it.
        work.records.change((change) =>
          change.moveWork(bad, {
            state: 'running',
            waits_for: null,
            code: null,
            finished_at: null,
          }),
        );
      }
      says.broken = bad;
      const good = work.make('pepper_moth', 1);
      await work.settle();
      expect(work.work(good).state).toBe('done');
      expect(work.log).toContain(`unexpected work/turn_off ${bad} Error`);
      // It is not asked again at every look, and goes on when its plan works.
      const lines = work.log.length;
      await work.settle();
      expect(work.log).toHaveLength(lines);
      says.broken = null;
      const outcome = { state: 'not_done', refusal: refuse('no_effect') } as const;
      says.settle.set('Aunt Rosalind', outcome);
      await work.later(MINUTE);
      await work.later(MINUTE);
      expect(work.steps(bad)).toEqual(['turn_off not_done no_effect']);
      expect(sent).toEqual(['Aunt Rosalind']);
    },
  );

  it('leave alone what they do not know', async () => {
    await start();
    const id = turnOff('shut_door', id_of('emby', 'shut_door'));
    await work.settle();
    await work.restart();
    await work.settle();
    expect(work.work(id).state).toBe('waiting');
    expect(work.engine.again(id, null)).toMatchObject({ refusal: { code: 'changed' } });
    expect(work.engine.again(9_999 as WorkId, null)).toMatchObject({
      refusal: { code: 'not_found' },
    });
  });
});

// --- steps that do not depend on each other ------------------------------------------------------

describe('steps that are independent', () => {
  it('go on after one that was refused, and "Try again" does only that one', async () => {
    const { says, sent, more } = script();
    await start({ more });
    const { a, b, c } = names();
    says.send.set('Aunt Rosalind', {
      state: 'refused',
      refusal: refuse('media_refused', { server: 'emby' }),
    });
    const id = turnOff('shut_door', a, b, c);
    await work.settle();
    expect(work.steps(id)).toEqual([
      'turn_off refused media_refused',
      'turn_off done',
      'turn_off done',
    ]);
    expect(work.work(id)).toMatchObject({
      state: 'stopped',
      code: 'media_refused',
      facts: { stopped: { facts: { server: 'emby' } } },
    });
    says.send.clear();
    work.engine.again(id, null);
    await work.engine.idle();
    expect(work.work(id).state).toBe('done');
    expect(sent).toEqual(['Aunt Rosalind', 'blank_page', 'shut_door', 'Aunt Rosalind']);
    expect(work.steps(id)).toHaveLength(4);
  });

  it('stop the work when one of them stopped, also while another waits for its server', async () => {
    const { says, sent, more } = script();
    await start({ more });
    const { a, b, c } = names();
    const wait = { how: 'wait', for: 'emby', refusal: refuse('media_offline', { server: 'emby' }) };
    says.check.set('Aunt Rosalind', wait as Halt);
    says.check.set('blank_page', { how: 'stop', refusal: refuse('no_effect') });
    const id = turnOff('shut_door', a, b, c);
    await work.settle();
    expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'no_effect' });
    // What stopped is not tried again by itself (D), although its check would pass by now.
    says.check.clear();
    await work.later(2 * MINUTE);
    expect(sent).toEqual(['shut_door']);
    expect(work.work(id).state).toBe('stopped');
  });

  describe('of which one has no result while another one stopped at its check', () => {
    const PAIR = { pair: null, reason: 'jellyfin_off' } as const;
    const EMBY_WAITS = refuse('media_offline', { server: 'emby' });
    /** The first is sent and its answer is lost. The second stops, and its check would pass later. */
    async function lostAndStopped() {
      const { says, sent, checked, more } = script();
      await start({ more });
      const { a, b, c } = names();
      says.send.set('Aunt Rosalind', { throws: true });
      says.check.set('blank_page', { how: 'stop', refusal: refuse('jellyfin_not_ready', PAIR) });
      const id = turnOff('shut_door', a, b, c);
      await work.settle();
      expect(work.steps(id)).toEqual(['turn_off unknown result_unknown', 'turn_off done']);
      expect(work.work(id).state).toBe('checking');
      says.check.clear();
      const facts = { item: 0, planned: { before: 'before' as never, after: 'after' as never } };
      const read = (how: 'done' | 'not_done') =>
        void says.settle.set(
          'Aunt Rosalind',
          how === 'done'
            ? { state: 'done', value: { ...facts, is_on: null } }
            : { state: 'not_done', refusal: refuse('no_effect') },
        );
      return { says, sent, checked, id, read };
    }
    const FIRST = ['Aunt Rosalind', 'shut_door'];
    const STOPPED = {
      state: 'stopped',
      code: 'jellyfin_not_ready',
      facts: { stopped: { facts: PAIR } },
    };

    it.each(['', 'and the app is started again, '])(
      '%sthe work stops when the result is read, and nothing more is sent by itself',
      async (restarted) => {
        const { sent, checked, id, read } = await lostAndStopped();
        await work.later(10 * MINUTE); // Read once more, and still not known.
        if (restarted) await work.restart();
        await work.settle();
        expect(work.work(id).state).toBe('checking');
        read('done');
        await work.later(10 * MINUTE);
        expect(work.work(id)).toMatchObject(STOPPED);
        for (let hours = 0; hours < 3; hours++) await work.later(60 * MINUTE);
        expect(work.work(id)).toMatchObject(STOPPED);
        expect(sent).toEqual(FIRST);
        expect(checked.filter((name) => name === 'blank_page')).toHaveLength(1);
        expect(work.history('shut_door')).toEqual(['work_ended']);
      },
    );

    it('"Try again" after that asks its check anew, and sends when it may', async () => {
      const { says, sent, id, read } = await lostAndStopped();
      read('done');
      await work.later(10 * MINUTE);
      says.check.set('blank_page', { how: 'stop', refusal: refuse('no_effect') });
      expect(work.engine.again(id, null)).toMatchObject({ ok: true });
      await work.engine.idle();
      // The new reason, and not the old one.
      expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'no_effect' });
      expect(sent).toEqual(FIRST);
      says.check.clear();
      expect(work.engine.again(id, null)).toMatchObject({ ok: true });
      await work.engine.idle();
      expect(work.work(id)).toMatchObject({ state: 'done', code: null });
      expect(sent).toEqual([...FIRST, 'blank_page']);
    });

    it('the work stops with the code of the first when that did nothing', async () => {
      const { sent, id, read } = await lostAndStopped();
      read('not_done');
      await work.later(10 * MINUTE);
      await work.later(60 * MINUTE);
      expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'no_effect' });
      expect(sent).toEqual(FIRST);
    });

    it('"Check" on the work that the owner left ends it with that stop, and sends nothing', async () => {
      const { sent, id, read } = await lostAndStopped();
      work.records.change((change) =>
        change.endWork(id, { state: 'stopped', refusal: refuse('result_unknown') }),
      );
      read('done');
      expect(await work.engine.check(id)).toMatchObject({ ok: true });
      await work.later(MINUTE);
      expect(work.steps(id)).toEqual(['turn_off done', 'turn_off done']);
      expect(work.work(id)).toMatchObject(STOPPED);
      expect(sent).toEqual(FIRST);
    });

    it.each(['', 'and the owner has left it, '])(
      '%sthe work keeps the first stop when the reading stops it too',
      async (left) => {
        const { says, sent, id, read } = await lostAndStopped();
        if (left) leave(id);
        read('done');
        says.settle_stops.set('Aunt Rosalind', CHANGED);
        await work.engine.check(id);
        await work.later(MINUTE);
        expect(work.steps(id)).toEqual(['turn_off done', 'turn_off done']);
        expect(work.work(id)).toMatchObject(STOPPED);
        expect(sent).toEqual(FIRST);
      },
    );

    it('left work keeps that stop also when the first did nothing', async () => {
      const { sent, id, read } = await lostAndStopped();
      leave(id);
      read('not_done');
      await work.engine.check(id);
      await work.later(MINUTE);
      expect(work.steps(id)).toEqual(['turn_off not_done no_effect', 'turn_off done']);
      expect(work.work(id)).toMatchObject(STOPPED);
      expect(sent).toEqual(FIRST);
    });

    it('a check of the whole work that stops counts the same', async () => {
      const { says, sent, more } = script();
      await start({ more });
      const { a, b } = names();
      says.send.set('Aunt Rosalind', { throws: true });
      says.check.set('blank_page', { how: 'wait', for: 'emby', refusal: EMBY_WAITS });
      const id = turnOff('shut_door', a, b);
      await work.settle();
      expect(work.work(id).state).toBe('checking');
      // The second is tried again meanwhile, and now the whole work may not go on.
      says.check.clear();
      says.plan_check = { how: 'stop', refusal: refuse('jellyfin_not_ready', PAIR) };
      await work.later(MINUTE);
      await work.later(MINUTE);
      expect(work.work(id).state).toBe('checking');
      says.plan_check = 'passes';
      await work.later(60 * MINUTE);
      expect(sent).toEqual(['Aunt Rosalind']);
      expect(work.work(id).state).toBe('checking');
    });
  });

  it.each(['killed', 'closed'])(
    'stop the work when the app is %s after one stopped',
    async (how) => {
      const { says, sent, more } = script();
      await start({ more });
      const { a, b } = names();
      says.check.set('Aunt Rosalind', { how: 'stop', refusal: refuse('no_effect') });
      let ends: Promise<void> | null = null;
      says.check.set('blank_page', () => {
        ends ??= how === 'killed' ? work.kill() : work.stop();
      });
      const id = turnOff('shut_door', a, b);
      work.engine.run();
      await expect.poll(() => ends).not.toBeNull();
      await ends;
      says.check.clear();
      await work.start();
      await work.settle();
      expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'no_effect' });
      expect(sent).toEqual([]);
    },
  );

  it('"Try again" gives up the files the work had chosen, so the next try chooses anew', async () => {
    const { says, more } = script();
    await start({ more });
    const { a, b, c } = names();
    says.send.set('Aunt Rosalind', {
      state: 'refused',
      refusal: refuse('media_refused', { server: 'emby' }),
    });
    const id = turnOff('shut_door', a, b, c);
    await work.settle();
    expect(work.work(id).state).toBe('stopped');
    // Stopped work has no step that is sent or unknown, so nothing needs its files any more. Kept,
    // they would be too old for every later try (2.7, both reviews).
    const files = { history: 'history-of-monday' as FileId, items: 'items-of-monday' as FileId };
    work.records.change((change) => change.saveWorkFacts(id, { files }));
    expect(work.work(id).facts.files).toEqual(files);
    says.send.clear();
    work.engine.again(id, null);
    expect(work.work(id).facts.files).toBeNull();
    await work.engine.idle();
    expect(work.work(id)).toMatchObject({ state: 'done', facts: { files: null } });
  });

  it('go on after one that cannot be read, and that one follows later', async () => {
    const { says, sent, more } = script();
    await start({ more });
    const { a, b, c } = names();
    says.check.set('Aunt Rosalind', {
      how: 'wait',
      for: 'emby',
      refusal: refuse('media_offline', { server: 'emby' }),
    });
    const id = turnOff('shut_door', a, b, c);
    await work.settle();
    expect(sent).toEqual(['blank_page', 'shut_door']);
    expect(work.work(id)).toMatchObject({ state: 'waiting', waits_for: 'emby' });
    says.check.clear();
    await work.later(MINUTE);
    expect(work.work(id).state).toBe('done');
    expect(sent).toEqual(['blank_page', 'shut_door', 'Aunt Rosalind']);
  });

  it('need no request when the account is as wanted already', async () => {
    const { says, sent, more } = script();
    await start({ more });
    const { a, b } = names();
    says.check.set('Aunt Rosalind', 'already');
    const id = turnOff('shut_door', a, b);
    await work.settle();
    expect(work.steps(id)).toEqual(['turn_off done', 'turn_off done']);
    expect(work.records.steps(id).map(({ sent_at }) => sent_at === null)).toEqual([true, false]);
    expect(sent).toEqual(['blank_page']);
    expect(work.work(id).state).toBe('done');
  });

  it('of which one is not known, and one failed, wait for the first and then stop', async () => {
    const { says, sent, more } = script();
    await start({ more });
    const { a, b } = names();
    says.send.set('Aunt Rosalind', { throws: true });
    says.check.set('blank_page', { how: 'stop', refusal: refuse('no_effect') });
    const id = turnOff('shut_door', a, b);
    await work.settle();
    expect(work.steps(id)[0]).toBe('turn_off unknown result_unknown');
    expect(work.work(id).state).toBe('checking');
    expect(work.log).toEqual([`unexpected work/turn_off ${id} Error`]);
    const { code, facts } = refuse('changed', { seen: null, account: null, is_on: null });
    says.settle.set('Aunt Rosalind', {
      state: 'not_done',
      refusal: { code, facts: { ...facts, is_on: true } },
    });
    says.check.clear();
    await work.later(6_000);
    expect(work.steps(id)[0]).toBe('turn_off not_done changed');
    expect(work.work(id)).toMatchObject({
      state: 'stopped',
      code: 'changed',
      facts: { stopped: { facts: { account: { name: 'Aunt Rosalind' }, is_on: true } } },
    });
    expect(sent.filter((name) => name === 'Aunt Rosalind')).toHaveLength(1);
  });
});

// --- checks --------------------------------------------------------------------------------------

describe('a check', () => {
  it('that fails in an unexpected way counts as a read that failed', async () => {
    const { says, more } = script();
    await start({ more });
    says.check.set('Aunt Rosalind', 'throws');
    const id = turnOff('shut_door', names().a);
    await work.settle();
    expect(work.work(id).state).toBe('waiting');
    // Its text can hold a name.
    expect(work.log).toEqual([`unexpected work/turn_off ${id} Error`]);
    await work.later(61 * MINUTE);
    expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'unexpected' });
  });

  it('starts again when what it relies on changes, and gives up in the end', async () => {
    const { says, sent, checked, more } = script();
    await start({ more });
    const { a } = names();
    let changes = 1;
    says.check.set('Aunt Rosalind', () => {
      if (changes-- > 0)
        work.records.change((change) => {
          const at = new Date(Date.now() + changes * 1_000).toISOString();
          change.readAccount({ ...change.account(a)!, last_seen_at: at });
        });
    });
    const once = turnOff('shut_door', a);
    await work.settle();
    expect(work.work(once).state).toBe('done');
    expect(checked).toHaveLength(2);
    changes = Infinity;
    let minute = 0;
    says.check.set('Aunt Rosalind', () =>
      work.records.change((change) => {
        const at = new Date(Date.now() + ++minute * MINUTE).toISOString();
        change.readAccount({ ...change.account(a)!, last_seen_at: at });
      }),
    );
    const always = turnOff('shut_door', a);
    await work.settle();
    expect(work.work(always)).toMatchObject({ state: 'waiting' });
    expect(checked.length).toBeLessThan(10);
    expect(sent).toHaveLength(1);
  });

  it('whose work was ended meanwhile sends nothing', async () => {
    const { says, sent, more } = script();
    await start({ more });
    const { a } = names();
    const id = turnOff('shut_door', a);
    says.check.set('Aunt Rosalind', () =>
      work.records.change((change) =>
        endWithCode(change, change.work(id)!, {
          state: 'stopped',
          refusal: refuse('stopped_by_owner', { copy: null }),
        }),
      ),
    );
    await work.settle();
    expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'stopped_by_owner' });
    expect(sent).toEqual([]);
    // It was seen, and not only refused by the records.
    expect(work.log).toEqual([]);
  });
});

describe('"Try again"', () => {
  it('is `changed` while one account is not known, also when another was refused', async () => {
    const { says, sent, more } = script();
    await start({ more });
    const { a, b } = names();
    says.send.set('Aunt Rosalind', { throws: true });
    says.send.set('blank_page', {
      state: 'refused',
      refusal: refuse('media_refused', { server: 'emby' }),
    });
    const id = turnOff('shut_door', a, b);
    await work.settle();
    expect(work.steps(id)).toEqual([
      'turn_off unknown result_unknown',
      'turn_off refused media_refused',
    ]);
    // The owner leaves it, so that the work is stopped with a result that nobody knows.
    work.records.change((change) =>
      change.endWork(id, { state: 'stopped', refusal: refuse('result_unknown') }),
    );
    expect(work.engine.again(id, null)).toMatchObject({ refusal: { code: 'changed' } });
    expect(work.steps(id)).toHaveLength(2);
    expect(sent).toEqual(['Aunt Rosalind', 'blank_page']);
  });

  it('is refused while the person has other work, and where it does not apply', async () => {
    const { says, more } = script();
    await start({ more });
    const { a, b } = names();
    says.send.set('Aunt Rosalind', {
      state: 'refused',
      refusal: refuse('media_refused', { server: 'emby' }),
    });
    const id = turnOff('shut_door', a);
    await work.settle();
    const other = turnOff('shut_door', b);
    expect(work.engine.again(id, null)).toMatchObject({
      refusal: { code: 'busy', facts: { work_id: other } },
    });
    await work.settle();
    says.may_try_again = false;
    expect(work.engine.again(id, null)).toMatchObject({ refusal: { code: 'changed' } });
    says.may_try_again = true;
    expect(work.engine.again(id, [])).toMatchObject({ refusal: { code: 'changed' } });
    // Two taps are one try.
    expect(work.engine.again(id, null)).toMatchObject({ ok: true });
    expect(work.engine.again(id, null)).toMatchObject({ refusal: { code: 'changed' } });
    await work.engine.idle();
    expect(work.steps(id)).toHaveLength(2);
    expect(work.engine.again(other, null)).toMatchObject({ refusal: { code: 'changed' } });
  });
});

// --- a copy --------------------------------------------------------------------------------------

describe('a long action', () => {
  /** Runs until it is stopped, as a copy between two marks. */
  const untilStopped = (_: unknown, stop: AbortSignal): Promise<Ended<'copy'> | null> =>
    new Promise((resolve) => {
      stop.addEventListener('abort', () =>
        resolve(
          stop.reason === 'closing'
            ? null
            : {
                how: 'ended',
                outcome: { state: 'done', value: { item: 0, copy: null } },
                stops: refuse('stopped_by_owner', { copy: null }),
              },
        ),
      );
    });

  it('can be stopped by the owner, and what it wrote is a result', async () => {
    const { says, sent, stops, more } = script();
    await start({ more });
    says.copy = untilStopped;
    const id = withPair('copy', 'fenwick');
    work.engine.run();
    await expect.poll(() => sent).toEqual(['copy']);
    expect(work.engine.stop(id)).toMatchObject({ ok: true });
    await work.engine.idle();
    expect(stops).toEqual(['owner']);
    expect(work.steps(id)).toEqual(['copy done']);
    expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'stopped_by_owner' });
    expect(work.engine.stop(id)).toMatchObject({ refusal: { code: 'changed' } });
  });

  it('that ends because the app closes stays `sent`, and is read at the next start', async () => {
    const { says, sent, stops, more } = script();
    await start({ more });
    says.copy = untilStopped;
    const id = withPair('copy', 'fenwick');
    work.engine.run();
    await expect.poll(() => sent).toEqual(['copy']);
    await work.engine.close();
    expect(stops).toEqual(['closing']);
    expect(work.steps(id)).toEqual(['copy sent']);
    expect(work.work(id).state).toBe('running');
    await work.restart();
    await work.settle();
    expect(work.steps(id)).toEqual(['copy unknown result_unknown']);
    expect(work.work(id).state).toBe('checking');
    says.settled_copy = { state: 'done', value: { item: 0, copy: null } };
    await work.later(5 * MINUTE);
    expect(work.steps(id)).toEqual(['copy done']);
    expect(work.work(id).state).toBe('done');
    expect(sent).toEqual(['copy']);
  });
});

describe('work that waits for the next Emby file', () => {
  it('holds no lane and no person, and goes on when the person is free', async () => {
    const { says, sent, more } = script();
    await start({ more });
    const id = withPair('end_emby', 'fenwick');
    await work.settle();
    expect(work.steps(id)).toEqual(['turn_off done']);
    expect(work.work(id)).toMatchObject({ state: 'waiting', waits_for: 'next_emby_file' });
    await work.later(120 * MINUTE);
    await work.restart();
    await work.settle();
    expect(work.work(id)).toMatchObject({ state: 'waiting', waits_for: 'next_emby_file' });

    // The file is there, and something else is open for them.
    discordOffFor('fenwick');
    const other = work.make('fenwick', 2);
    await work.settle();
    expect(work.work(other)).toMatchObject({ state: 'waiting', waits_for: 'discord' });
    says.goes_on = true;
    await work.settle();
    expect(work.work(id).state).toBe('waiting');
    expect(work.log).toEqual([]);
    work.engine.stop(other);
    await work.settle();
    expect(work.work(id).state).toBe('done');
    expect(sent).toEqual(['Aunt Rosalind', 'copy']);
  });
});

it('looks once in a round at a file that turns out not to be usable', async () => {
  const { says, checked, more } = script();
  await start({ more });
  const id = withPair('end_emby', 'fenwick');
  await work.settle();
  const looks = () => checked.filter((what) => what === 'the file').length;
  const before = looks();
  says.goes_on = true;
  says.file_is_usable = false;
  await work.settle();
  expect(looks()).toBe(before + 1);
  // Work of somebody else is no reason to look again.
  work.make('pepper_moth', 1);
  await work.settle();
  expect(looks()).toBe(before + 2);
  says.file_is_usable = true;
  await work.settle();
  expect(work.work(id).state).toBe('done');
});

describe('work whose plan keeps failing', () => {
  it.each(['steps', 'check'])(
    'in `%s` stops after an hour, and the owner is asked',
    async (where) => {
      const { says, sent, more } = script();
      await start({ more });
      const id = turnOff('shut_door', names().a);
      const fails = (yes: boolean) => {
        if (where === 'steps') says.broken = yes ? id : null;
        else says.plan_check = yes ? 'throws' : 'passes';
      };
      fails(true);
      await work.settle();
      await work.later(50 * MINUTE);
      // Only time in which the app was running counts.
      await work.restart();
      await work.later(20 * MINUTE);
      await work.later(50 * MINUTE);
      expect(work.work(id).finished_at).toBeNull();
      await work.later(11 * MINUTE);
      expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'unexpected' });
      expect(work.history('shut_door')).toEqual(['work_ended']);
      fails(false);
      expect(work.engine.again(id, null)).toMatchObject({ ok: true });
      await work.later(MINUTE);
      expect(work.work(id).state).toBe('done');
      expect(sent).toEqual(['Aunt Rosalind']);
    },
  );

  it('now and then, and works in between, does not stop', async () => {
    const { says, more } = script();
    await start({ more });
    const id = withPair('end_emby', 'fenwick');
    await work.settle();
    expect(work.work(id).waits_for).toBe('next_emby_file');
    for (let n = 0; n < 3; n++) {
      says.broken = id;
      await work.later(MINUTE);
      says.broken = null;
      await work.later(50 * MINUTE);
    }
    expect(work.log).toHaveLength(3);
    expect(work.work(id).state).toBe('waiting');
  });

  it('once before and once after it went on, an hour later, does not stop', async () => {
    const { says, more } = script();
    await start({ more });
    const id = turnOff('shut_door', names().a);
    const wait = { how: 'wait', for: 'emby', refusal: refuse('media_offline', { server: 'emby' }) };
    says.check.set('Aunt Rosalind', wait as Halt);
    const fails = async () => {
      says.plan_check = 'throws';
      await work.later(MINUTE);
      says.plan_check = 'passes';
    };
    await fails();
    await work.later(MINUTE); // It goes on, and waits for Emby.
    await work.later(30 * MINUTE);
    await work.later(29 * MINUTE);
    await fails();
    expect(work.log).toHaveLength(2);
    expect(work.work(id).state).not.toBe('stopped');
  });

  it('does not count the time in which somebody else had its lane', async () => {
    const { says, more } = script();
    await start({ more });
    let finish = () => {};
    const done = {
      how: 'ended',
      outcome: { state: 'done', value: { item: 0, copy: null } },
    } as const;
    says.copy = () => new Promise((resolve) => (finish = () => resolve(done)));
    // The first fails once, and then a long copy for somebody else comes before it.
    says.copy_check = 'throws';
    const failing = withPair('copy', 'fenwick');
    await work.settle();
    says.copy_check = 'passes';
    const long = withPair('copy', 'pepper_moth');
    work.engine.run();
    await expect.poll(() => work.steps(long)).toEqual(['copy sent']);
    says.copy_check = 'throws';
    const over = work.later(90 * MINUTE);
    finish();
    await over;
    expect(work.work(long).state).toBe('done');
    expect(work.log).toHaveLength(2);
    expect(work.work(failing).state).not.toBe('stopped');
    // From here on it is tried, and fails for an hour.
    await work.later(50 * MINUTE);
    expect(work.work(failing).state).not.toBe('stopped');
    await work.later(11 * MINUTE);
    expect(work.work(failing)).toMatchObject({ state: 'stopped', code: 'unexpected' });
  });

  it('does not stop for a failure from before its own long copy', async () => {
    const { says, more } = script();
    await start({ more });
    let finish = () => {};
    const done = {
      how: 'ended',
      outcome: { state: 'done', value: { item: 0, copy: null } },
    } as const;
    says.copy = () => new Promise((resolve) => (finish = () => resolve(done)));
    says.copy_check = 'throws';
    const id = withPair('copy', 'fenwick');
    await work.settle();
    says.copy_check = 'passes';
    const over = work.later(MINUTE);
    await expect.poll(() => work.steps(id)).toEqual(['copy sent']);
    void work.later(90 * MINUTE);
    says.broken = id; // It fails when the copy is done.
    finish();
    await over;
    expect(work.steps(id)).toEqual(['copy done']);
    expect(work.work(id).state).toBe('running');
    says.broken = null;
    await work.later(MINUTE);
    expect(work.work(id).state).toBe('done');
  });

  /** The process was killed while a request was out. */
  async function killedWhileSent() {
    const { says, sent, more } = script();
    await start({ more });
    const { a } = names();
    const id = turnOff('shut_door', a);
    work.records.change((change) => {
      const key = { work_id: id, n: 1, attempt: 1 };
      const running = { state: 'running', waits_for: null, code: null, finished_at: null } as const;
      const planned = { before: 'before' as never, after: 'after' as never };
      change.moveWork(id, running);
      change.addStep(key, 'turn_off', { item: 0, planned: null, is_on: null });
      change.markSent<'turn_off'>({
        key,
        action: 'turn_off',
        target: targetOf(change.account(a)!),
        facts: { item: 0, planned, is_on: null },
        login: null,
      });
    });
    says.broken = id;
    await work.restart();
    await work.settle();
    return { says, sent, id };
  }

  it('is read and can be left when something was sent', async () => {
    const { sent, id } = await killedWhileSent();
    for (let hours = 0; hours < 3; hours++) await work.later(60 * MINUTE);
    expect(work.steps(id)).toEqual(['turn_off unknown result_unknown']);
    expect(work.work(id).state).toBe('checking');
    // "Leave it".
    work.records.change((change) =>
      change.endWork(id, { state: 'stopped', refusal: refuse('result_unknown') }),
    );
    work.make('shut_door', 1); // They are free again.
    await work.settle();
    expect(work.steps(id)).toEqual(['turn_off unknown result_unknown']);
    expect(sent).toEqual([]);
  });

  it('is settled when something was sent, and then stops', async () => {
    const { says, id } = await killedWhileSent();
    says.settle.set('Aunt Rosalind', { state: 'not_done', refusal: refuse('no_effect') });
    await work.later(10 * MINUTE);
    expect(work.steps(id)).toEqual(['turn_off not_done no_effect']);
    expect(work.work(id).state).toBe('checking');
    await work.later(61 * MINUTE);
    expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'unexpected' });
  });

  it('is answered with a code by "Check", "Try again" and "Stop"', async () => {
    const { says, more } = script();
    await start({ more });
    const { a, b } = names();
    says.check.set('Aunt Rosalind', { how: 'stop', refusal: refuse('no_effect') });
    const stopped = turnOff('shut_door', a);
    await work.settle();
    const unexpected = { ok: false, refusal: { code: 'unexpected' } };
    says.broken = stopped;
    expect(await work.engine.check(stopped)).toMatchObject(unexpected);
    expect(work.engine.again(stopped, null)).toMatchObject(unexpected);
    expect(work.engine.stop(stopped)).toMatchObject({ refusal: { code: 'changed' } });
    // Stopping needs no plan, as long as nothing was sent.
    const waiting = turnOff('blank_page', b);
    says.broken = waiting;
    await work.settle();
    expect(work.engine.stop(waiting)).toMatchObject({ ok: true, value: { state: 'stopped' } });
    // Also when it is not the plan that fails.
    work.failing.add('steps');
    expect(work.engine.stop(waiting)).toMatchObject(unexpected);
    work.failing.clear();
  });
});

it('takes no plan and no message without what keeps them safe', async () => {
  const { more } = script();
  await start({ more });
  const steps = () => [];
  const reason_gone = () => null;
  const may_try_again = () => true;
  // One member is missing in each, so that either one becoming optional fails the typecheck.
  // @ts-expect-error Whether the reason still holds is missing.
  const first: WorkPlan<'turn_off'> = { steps, may_try_again };
  // @ts-expect-error Whether "Try again" applies is missing.
  const second: WorkPlan<'turn_off'> = { steps, reason_gone };
  expect([first, second]).toHaveLength(2);
  const message = { ...more().rules.copy, lane: 'other' } as never;
  const make = () =>
    createEngine({
      records: work.records,
      observe_only: true,
      plans: {},
      rules: { send_emby_off: message },
    });
  expect(make).toThrow('give_up');
});

// --- observe-only --------------------------------------------------------------------------------

describe('observe-only', () => {
  it('starts no step and changes nothing, whatever was under way', async () => {
    await start();
    // One that is not known, one in the middle of a make, one that waits, one that failed.
    work.world.inject({ service: 'jellyfin', call: 'make_account', fault: { kind: 'lost' } });
    const proof = work.world.inject({
      service: 'jellyfin',
      call: 'sign_in',
      times: Infinity,
      fault: { kind: 'status', status: 403 }, // It proves nothing.
    });
    const checking = work.make('brass_anchor_2', 1);
    const failed = work.make('old_tide', 1);
    await work.settle();
    const stalled = work.stall('make_account', 'before');
    const sent = work.make('pepper_moth', 1);
    const waiting = work.make('fenwick', 2);
    work.engine.run();
    await stalled;
    await work.kill();
    proof.remove();

    await work.start(true);
    const ids = [checking, failed, sent, waiting];
    const all = () => ids.map((id) => [work.work(id), work.records.steps(id)]);
    expect(ids.map((id) => work.work(id).state)).toEqual([
      'checking',
      'stopped',
      'running',
      'waiting',
    ]);
    const before = all();
    const calls = work.world.calls.length;
    await work.settle();
    await work.later(60 * MINUTE);
    for (const id of ids) {
      expect(await work.engine.check(id)).toMatchObject({ refusal: { code: 'observe_only' } });
      expect(work.engine.again(id, null)).toMatchObject({ refusal: { code: 'observe_only' } });
      expect(work.engine.stop(id)).toMatchObject({ refusal: { code: 'observe_only' } });
    }
    expect(all()).toEqual(before);
    expect(work.world.calls).toHaveLength(calls);

    // The same data with the lock gone: it goes on where it was.
    await work.restart();
    await work.later(6_000);
    await work.later(6 * MINUTE);
    expect(ids.map((id) => work.work(id).state)).toEqual(['done', 'stopped', 'stopped', 'done']);
    expect(work.steps(sent)).toEqual(['make_account not_done no_effect']);
  });
});

// --- newer work --------------------------------------------------------------------------------

/** "Leave it". */
const leave = (id: WorkId) =>
  work.records.change((change) =>
    change.endWork(id, { state: 'stopped', refusal: refuse('result_unknown') }),
  );
const PLANNED = { before: 'before' as never, after: 'after' as never };
const OFF = { state: 'done', value: { item: 0, planned: PLANNED, is_on: null } } as const;
const EMBY_DOWN: Halt = {
  how: 'wait',
  for: 'emby',
  refusal: refuse('media_offline', { server: 'emby' }),
};

const CHANGED = refuse('changed', { seen: null, account: null, is_on: null });

describe('"Try again" on work that is older', () => {
  /** Older work that stopped before it sent anything for this account. */
  async function older() {
    const scripted = script();
    const { says, more } = scripted;
    await start({ more });
    says.check.set('blank_page', { how: 'stop', refusal: refuse('no_effect') });
    const id = turnOff('shut_door', names().b);
    await work.settle();
    expect(work.work(id).state).toBe('stopped');
    says.check.clear();
    return { ...scripted, id };
  }
  const { code, facts } = refuse('changed', { seen: null, account: null, is_on: null });
  const changed = { code, facts: { ...facts, is_on: true } } as const;
  const refused = refuse('media_refused', { server: 'emby' });

  it.each<[string, SwitchEnded, boolean]>([
    ['is done', OFF, false],
    ['has a result that nobody knows', { throws: true }, false],
    ['ended not done, with `changed`', { state: 'not_done', refusal: changed }, false],
    ['was refused', { state: 'refused', refusal: refused }, true],
    ['had no effect', { state: 'not_done', refusal: refuse('no_effect') }, true],
  ])('when the newer request %s', async (_, outcome, sends) => {
    const { says, sent, id } = await older();
    says.send.set('blank_page', outcome);
    const newer = turnOff('shut_door', names().b);
    await work.settle();
    if ('throws' in outcome) leave(newer);
    expect(sent).toEqual(['blank_page']);
    says.send.clear();
    expect(work.engine.again(id, null)).toMatchObject({ ok: true });
    await work.engine.idle();
    expect(sent).toHaveLength(sends ? 2 : 1);
    expect(work.work(id)).toMatchObject(
      sends ? { state: 'done' } : { state: 'stopped', code: 'changed' },
    );
  });

  it('when the newer work found the account so already', async () => {
    const { says, sent, id } = await older();
    says.check.set('blank_page', 'already');
    turnOff('shut_door', names().b);
    await work.settle();
    says.check.clear();
    work.engine.again(id, null);
    await work.engine.idle();
    expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'changed' });
    expect(sent).toEqual([]);
  });

  it('when the newer request was for another account', async () => {
    const { sent, id } = await older();
    turnOff('shut_door', names().c);
    await work.settle();
    work.engine.again(id, null);
    await work.engine.idle();
    expect(work.work(id).state).toBe('done');
    expect(sent).toEqual(['shut_door', 'blank_page']);
  });

  it('when the newer step still waits', async () => {
    const { sent, id } = await older();
    const newer = turnOff('shut_door', names().b);
    work.records.change((change) => {
      const key = { work_id: newer, n: 1, attempt: 1 };
      change.addStep(key, 'turn_off', { item: 0, planned: null, is_on: null });
    });
    leave(newer);
    expect(work.steps(newer)).toEqual(['turn_off waiting']);
    work.engine.again(id, null);
    await work.engine.idle();
    expect(work.work(id).state).toBe('done');
    expect(sent).toEqual(['blank_page']);
  });

  it.each([
    ['server ID', { server_id: 'another-server' }],
    ['kind of server', { server: 'jellyfin' }],
  ])('when the newer request was for the same account ID on another %s', async (_, other) => {
    const { sent, id } = await older();
    work.records.change((change) => {
      const known = change.account(names().b)!;
      type Read = Parameters<typeof change.readAccount>[0];
      change.readAccount({ ...known, ...other, name: 'elsewhere' } as Read);
    });
    const elsewhere = work.records.view().accounts.find(({ name }) => name === 'elsewhere')!;
    expect(elsewhere.account_id).toBe(work.records.account(names().b)!.account_id);
    turnOff('shut_door', elsewhere.id);
    await work.settle();
    work.engine.again(id, null);
    await work.engine.idle();
    expect(work.work(id).state).toBe('done');
    expect(sent).toEqual(['elsewhere', 'blank_page']);
  });
});

describe('"Check" on work that was left', () => {
  it.each(['has', 'has not'])(
    'switches nothing more, and "Try again" does so when newer work %s decided',
    async (how) => {
      const { says, sent, more } = script();
      await start({ more });
      const { a, b } = names();
      says.send.set('Aunt Rosalind', { throws: true });
      says.check.set('blank_page', EMBY_DOWN);
      const id = turnOff('shut_door', a, b);
      await work.settle();
      expect(work.steps(id)).toEqual(['turn_off unknown result_unknown']);
      leave(id);
      says.check.clear();
      says.send.clear();
      if (how === 'has') {
        turnOff('shut_door', b);
        await work.settle();
      }
      const before = [...sent];
      says.settle.set('Aunt Rosalind', OFF);
      expect(await work.engine.check(id)).toMatchObject({ ok: true, value: { id } });
      for (let taps = 0; taps < 2; taps++) {
        await work.engine.check(id);
        for (let hours = 0; hours < 3; hours++) await work.later(60 * MINUTE);
        expect(work.steps(id)).toEqual(['turn_off done']);
        expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'result_unknown' });
        expect(sent).toEqual(before);
      }
      expect(work.engine.again(id, null)).toMatchObject({ ok: true });
      await work.engine.idle();
      expect(sent).toEqual(how === 'has' ? before : [...before, 'blank_page']);
      expect(work.work(id)).toMatchObject(
        how === 'has' ? { state: 'stopped', code: 'changed' } : { state: 'done' },
      );
    },
  );

  it('switches nothing either when another step comes before the one that switches', async () => {
    const { says, sent, more } = script();
    await start({ more });
    says.switches_after = true;
    says.goes_on = true;
    says.send.set('Aunt Rosalind', { throws: true });
    says.check.set('blank_page', EMBY_DOWN);
    const pairs = [...pairOf('Aunt Rosalind', 'fenwick'), ...pairOf('blank_page', 'fenwick')];
    const id = work.create({
      person_id: work.person('fenwick').id,
      kind: 'end_emby',
      asked: { pairs },
      by: 'owner',
      request_id: 'two-pairs',
    });
    await work.settle();
    leave(id);
    says.check.clear();
    says.settle.set('Aunt Rosalind', OFF);
    await work.engine.check(id);
    await work.later(60 * MINUTE);
    expect(sent).toEqual(['Aunt Rosalind']);
    expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'result_unknown' });
  });

  it('gives the work the code of the reading when that stops it', async () => {
    const { says, sent, more } = script();
    await start({ more });
    const { a, b } = names();
    says.send.set('Aunt Rosalind', { throws: true });
    says.check.set('blank_page', EMBY_DOWN);
    const id = turnOff('shut_door', a, b);
    await work.settle();
    leave(id);
    says.check.clear();
    says.settle.set('Aunt Rosalind', OFF);
    says.settle_stops.set('Aunt Rosalind', CHANGED);
    await work.engine.check(id);
    await work.later(MINUTE);
    expect(work.steps(id)).toEqual(['turn_off done']);
    expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'changed' });
    expect(sent).toEqual(['Aunt Rosalind']);
  });

  it('switches nothing when the work was tried again before it was left', async () => {
    const { says, sent, more } = script();
    await start({ more });
    const { a, b } = names();
    const refusal = refuse('media_refused', { server: 'emby' });
    for (const name of ['Aunt Rosalind', 'blank_page'])
      says.send.set(name, { state: 'refused', refusal });
    const id = turnOff('shut_door', a, b);
    await work.settle();
    expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'media_refused' });
    says.send.set('Aunt Rosalind', { throws: true });
    says.check.set('blank_page', EMBY_DOWN);
    expect(work.engine.again(id, null)).toMatchObject({ ok: true });
    await work.engine.idle();
    expect(work.work(id).state).toBe('checking');
    leave(id);
    says.check.clear();
    says.send.clear();
    says.settle.set('Aunt Rosalind', OFF);
    const before = [...sent];
    expect(await work.engine.check(id)).toMatchObject({ ok: true });
    await work.later(60 * MINUTE);
    expect(sent).toEqual(before);
    expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'result_unknown' });
    const steps = work.records.steps(id).map(({ n, attempt, state }) => [n, attempt, state]);
    expect(steps).toEqual(
      expect.arrayContaining([
        [1, 2, 'done'],
        [2, 2, 'waiting'],
      ]),
    );
  });

  it('keeps a stop of the reading while another result is missing', async () => {
    const { says, sent, more } = script();
    await start({ more });
    const { a, b } = names();
    for (const name of ['Aunt Rosalind', 'blank_page']) says.send.set(name, { throws: true });
    const id = turnOff('shut_door', a, b);
    await work.settle();
    leave(id);
    says.settle.set('Aunt Rosalind', OFF);
    says.settle_stops.set('Aunt Rosalind', CHANGED);
    await work.engine.check(id);
    expect(work.steps(id)).toEqual(['turn_off done', 'turn_off unknown result_unknown']);
    expect(work.work(id)).toMatchObject({
      state: 'stopped',
      code: 'result_unknown',
      facts: { halted: { code: 'changed' } },
    });
    says.settle.set('blank_page', OFF);
    await work.engine.check(id);
    await work.later(MINUTE);
    expect(work.steps(id)).toEqual(['turn_off done', 'turn_off done']);
    expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'changed' });
    expect(sent).toEqual(['Aunt Rosalind', 'blank_page']);
  });
});

describe('"Check" looks anew', () => {
  const KNOWN = ['turn_off done'];
  const NOT_KNOWN = ['turn_off unknown result_unknown'];

  /** A turn-off whose answer was lost, maybe one of another account after it. Nothing is under way. */
  async function lost(another = false) {
    const scripted = script();
    const { says, more } = scripted;
    await start({ more });
    says.send.set('Aunt Rosalind', { throws: true });
    says.check.set('blank_page', EMBY_DOWN);
    const { a, b } = names();
    const id = turnOff('shut_door', ...(another ? [a, b] : [a]));
    await work.settle();
    says.check.clear();
    // The app has looked once by itself, and looks again only after a while.
    expect(work.work(id).state).toBe('checking');
    scripted.looked.length = 0;
    return { ...scripted, id };
  }
  /** The next look has seen what there is, and does not end before `end`. Later ones are not held. */
  function hold({ says }: Pick<ReturnType<typeof script>, 'says'>) {
    let end = () => {};
    const ended = new Promise<void>((resolve) => (end = resolve));
    const begun = new Promise<void>((resolve) => {
      says.during_look = () => {
        says.during_look = null;
        resolve();
        return ended;
      };
    });
    return { begun, end };
  }
  /** The app looks by itself, and that look is under way. */
  async function looking() {
    const lost_one = await lost();
    const { begun, end } = hold(lost_one);
    const own = work.later(6 * MINUTE);
    await begun;
    expect(lost_one.looked).toHaveLength(1);
    return { ...lost_one, own, end };
  }

  it('settles by one tap what was repaired while the app looked at a silent server', async () => {
    await start();
    const { jellyfin } = work.world;
    // It was made, its answer was lost, and nothing about it can be read.
    work.world.inject({ service: 'jellyfin', call: 'make_account', fault: { kind: 'lost' } });
    const down = work.world.inject({
      service: 'jellyfin',
      call: 'accounts',
      when: () => [...jellyfin.state.accounts.values()].some(({ name }) => name === 'pepper_moth'),
      times: Infinity,
      fault: { kind: 'status', status: 503 },
    });
    const id = work.make('pepper_moth', 1);
    await work.settle();
    expect(work.steps(id)).toEqual(['make_account unknown media_offline']);
    // Now it takes the request and says nothing, until the app gives up.
    down.remove();
    const silent = work.world.inject({
      service: 'jellyfin',
      call: 'accounts',
      fault: { kind: 'hold' },
    });
    const own = work.later(6 * MINUTE);
    await silent.met;
    // It answers again from here on, and the owner taps once.
    const writes = work.world.writes.length;
    expect(await work.engine.check(id)).toMatchObject({ ok: true, value: { id } });
    expect(work.steps(id)[0]).toBe('make_account done');
    // The proof signs in and out again. A look writes nothing.
    expect(work.world.writes.slice(writes).map(({ call }) => call)).toEqual([
      'sign_in',
      'sign_out',
    ]);
    await own;
    await work.engine.idle();
    expect(work.work(id).state).toBe('done');
    expect(work.arrived('make_account')).toBe(1);
  });

  it('reads by itself, when no look is due', async () => {
    const { says, looked, sent, id } = await lost();
    says.settle.set('Aunt Rosalind', OFF);
    expect(await work.engine.check(id)).toMatchObject({ ok: true, value: { id } });
    expect(looked).toHaveLength(1);
    expect(work.steps(id)).toEqual(KNOWN);
    await work.engine.idle();
    expect(work.work(id).state).toBe('done');
    expect(sent).toEqual(['Aunt Rosalind']);
  });

  it('once for everybody who taps during a look', async () => {
    const { looked, sent, id, own, end } = await looking();
    const taps = [work.engine.check(id), work.engine.check(id), work.engine.check(id)];
    // The look that is under way is not broken off, and none begins beside it.
    expect(looked).toHaveLength(1);
    end();
    for (const tap of await Promise.all(taps)) expect(tap).toMatchObject({ ok: true });
    await own;
    // Not known even now, so nothing but the sharing keeps it at one more.
    expect(work.steps(id)).toEqual(NOT_KNOWN);
    expect(looked).toHaveLength(2);
    expect(sent).toEqual(['Aunt Rosalind']);
  });

  it('once more for a tap during the look of another tap', async () => {
    const { says, looked, id, own, end } = await looking();
    const tap = work.engine.check(id);
    const next = hold({ says });
    end();
    await next.begun;
    const late = work.engine.check(id);
    says.settle.set('Aunt Rosalind', OFF);
    next.end();
    await Promise.all([tap, late, own]);
    expect(looked).toHaveLength(3);
    expect(work.steps(id)).toEqual(KNOWN);
  });

  it('not again when the look that was under way has settled it', async () => {
    const { says, looked, id } = await lost();
    says.settle.set('Aunt Rosalind', OFF);
    const { begun, end } = hold({ says });
    const own = work.later(6 * MINUTE);
    await begun;
    const tap = work.engine.check(id);
    end();
    expect(await tap).toMatchObject({ ok: true, value: { id } });
    await own;
    expect(looked).toHaveLength(1);
    expect(work.work(id).state).toBe('done');
  });

  it('not when the app begins to close while the tap waits', async () => {
    const { looked, id, own, end } = await looking();
    const taps = [work.engine.check(id), work.engine.check(id)];
    const closed = work.engine.close();
    const after = work.engine.check(id);
    end();
    for (const tap of [...taps, after])
      expect(await tap).toMatchObject({ ok: false, refusal: { code: 'changed' } });
    await Promise.all([closed, own]);
    expect(looked).toHaveLength(1);
    expect(work.steps(id)).toEqual(NOT_KNOWN);
    // The lost answer, and nothing since.
    expect(work.log).toEqual([`unexpected work/turn_off ${id} Error`]);
  });

  it.each(['the app looks since before that', 'an earlier tap looks'])(
    'also at work that the owner has left, while %s',
    async (how) => {
      const { says, looked, sent, id } = await lost();
      const { begun, end } = hold({ says });
      const by_tap = how === 'an earlier tap looks';
      if (by_tap) leave(id);
      const first = by_tap ? work.engine.check(id) : work.later(6 * MINUTE);
      await begun;
      if (!by_tap) leave(id);
      const taps = [work.engine.check(id), work.engine.check(id)];
      says.settle.set('Aunt Rosalind', OFF);
      expect(looked).toHaveLength(1);
      end();
      for (const tap of await Promise.all(taps)) expect(tap).toMatchObject({ ok: true });
      expect(looked).toHaveLength(2);
      expect(work.steps(id)).toEqual(KNOWN);
      await first;
      await work.engine.idle();
      expect(work.work(id).state).toBe('done');
      expect(sent).toEqual(['Aunt Rosalind']);
    },
  );

  it('not when the owner has left the work since the tap', async () => {
    const { says, looked, id, own, end } = await looking();
    const tap = work.engine.check(id);
    leave(id);
    says.settle.set('Aunt Rosalind', OFF);
    end();
    expect(await tap).toMatchObject({ ok: true, value: { state: 'stopped' } });
    await own;
    expect(looked).toHaveLength(1);
    expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'result_unknown' });
  });

  it('and the app looks by itself again after a while, neither at once nor never', async () => {
    const { looked, id, own, end } = await looking();
    const tap = work.engine.check(id);
    end();
    await Promise.all([tap, own]);
    expect(looked).toHaveLength(2);
    await work.settle();
    await work.later(MINUTE);
    expect(looked).toHaveLength(2);
    await work.later(5 * MINUTE);
    expect(looked).toHaveLength(3);
  });

  it('and the work goes on at once, also when the look before it had failed', async () => {
    const { says, looked, sent, id } = await lost(true);
    const { begun, end } = hold({ says });
    const own = work.later(6 * MINUTE);
    await begun;
    // What that look has found cannot be saved, so the app would leave this work alone for a while.
    work.failing.add('change');
    says.settle.set('Aunt Rosalind', OFF);
    const tap = work.engine.check(id);
    says.during_look = () => {
      work.failing.clear();
      says.during_look = null;
    };
    end();
    expect(await tap).toMatchObject({ ok: true });
    await own;
    expect(looked).toHaveLength(2);
    expect(sent).toEqual(['Aunt Rosalind', 'blank_page']);
    expect(work.work(id).state).toBe('done');
  });

  it('as soon as another step is through that goes on after the look before it', async () => {
    const { says, looked, sent, id } = await lost(true);
    const { begun, end } = hold({ says });
    const own = work.later(6 * MINUTE);
    await begun;
    says.settle.set('Aunt Rosalind', OFF);
    const tap = work.engine.check(id);
    end();
    // The tap does not wait for the other step.
    expect(await tap).toMatchObject({ ok: true, value: { state: 'running' } });
    expect(looked).toHaveLength(1);
    await own;
    // The clock was not moved since the tap.
    expect(looked).toEqual(['Aunt Rosalind', 'Aunt Rosalind']);
    expect(work.work(id).state).toBe('done');
    expect(sent).toEqual(['Aunt Rosalind', 'blank_page']);
  });

  it('also when that step has to wait for the work of somebody else', async () => {
    const { says, looked, sent, id } = await lost(true);
    const { begun, end } = hold({ says });
    const own = work.later(6 * MINUTE);
    await begun;
    says.settle.set('Aunt Rosalind', OFF);
    const tap = work.engine.check(id);
    // It holds the lane when the look ends.
    turnOff('fenwick', names().c);
    work.engine.run();
    end();
    expect(await tap).toMatchObject({ ok: true, value: { state: 'waiting' } });
    expect(looked).toHaveLength(1);
    await own;
    // The clock was not moved since the tap.
    expect(looked).toEqual(['Aunt Rosalind', 'Aunt Rosalind']);
    expect(work.work(id).state).toBe('done');
    expect(sent).toEqual(['Aunt Rosalind', 'shut_door', 'blank_page']);
  });

  it('and the app does so soon when what the tap has found could not be saved', async () => {
    const { says, looked, id } = await lost();
    await work.later(40 * MINUTE);
    looked.length = 0;
    // The app has just looked, and by itself it would do so again in five minutes.
    says.settle.set('Aunt Rosalind', OFF);
    says.during_look = () => void work.failing.add('change');
    expect(await work.engine.check(id)).toMatchObject({ ok: true, value: { state: 'checking' } });
    says.during_look = null;
    work.failing.clear();
    await work.later(MINUTE);
    expect(looked).toHaveLength(2);
    expect(work.work(id).state).toBe('done');
  });

  it('not when the app is closing already', async () => {
    const { looked, id } = await lost();
    await work.engine.close();
    expect(await work.engine.check(id)).toEqual({ ok: false, refusal: CHANGED });
    expect(looked).toEqual([]);
  });

  it('and says "changed" to everybody when the app begins to close during the look of a tap', async () => {
    const { says, looked, id, own, end } = await looking();
    const taps = [work.engine.check(id), work.engine.check(id)];
    const next = hold({ says });
    end();
    await next.begun;
    taps.push(work.engine.check(id));
    const closed = work.engine.close();
    // By now they may be closed.
    work.failing.add('work');
    next.end();
    for (const tap of taps) expect(await tap).toEqual({ ok: false, refusal: CHANGED });
    await Promise.all([closed, own]);
    work.failing.clear();
    expect(looked).toHaveLength(2);
    expect(work.log).toEqual([`unexpected work/turn_off ${id} Error`]);
  });

  describe('and answers within a minute', () => {
    afterEach(async () => {
      // A test that failed can leave a look under way, for which closing would wait.
      if (vi.isFakeTimers()) await pass(4 * MINUTE);
      vi.useRealTimers();
    });
    const SECOND = 1_000;
    const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

    /** Each request without a result takes this long at a silent server, and a look has just begun. */
    async function silent(unknown: 1 | 2, each = 30 * SECOND) {
      const lost_one = await lost(unknown === 2);
      const { says, looked, id } = lost_one;
      if (unknown === 2) {
        says.send.set('blank_page', { throws: true });
        await work.later(6 * MINUTE);
      }
      expect(work.steps(id)).toEqual(Array(unknown).fill(NOT_KNOWN[0]));
      looked.length = 0;
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      says.during_look = () => new Promise((resolve) => setTimeout(resolve, each));
      const own = work.later(6 * MINUTE);
      await pass(0);
      expect(looked).toHaveLength(1);
      const repaired = () => {
        for (const name of ['Aunt Rosalind', 'blank_page']) says.settle.set(name, OFF);
      };
      return { ...lost_one, own, repaired };
    }
    /** What this tap is answered, as soon as it is. */
    function tapped(id: WorkId) {
      const tap: { answer: unknown } = { answer: null };
      void work.engine.check(id).then((answer) => (tap.answer = answer));
      return tap;
    }

    it.each([1, 2] as const)('while the look goes on, with %i not known', async (unknown) => {
      const { looked, sent, id, own, repaired } = await silent(unknown);
      const tap = tapped(id);
      // Right before the look that begins after the tap.
      await pass(unknown * 30 * SECOND - 1);
      repaired();
      await pass((2 - unknown) * 30 * SECOND);
      expect(tap.answer).toBeNull();
      await pass(1);
      expect(tap.answer).toMatchObject({ ok: true, value: { id, state: 'checking' } });
      // What it finds is saved all the same.
      await pass(unknown * 30 * SECOND);
      await own;
      expect(looked).toHaveLength(2 * unknown);
      expect(work.steps(id)).toEqual(Array(unknown).fill(KNOWN[0]));
      expect(work.work(id).state).toBe('done');
      expect(sent).toHaveLength(unknown);
      await work.engine.close();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('also a tap after one that was answered so, and it gets a look of its own', async () => {
      const { looked, sent, id, own, repaired } = await silent(2);
      const first = tapped(id);
      await pass(61 * SECOND);
      expect(first.answer).not.toBeNull();
      const second = tapped(id);
      repaired();
      await pass(58 * SECOND);
      expect([looked.length, second.answer]).toEqual([4, null]);
      await pass(2 * SECOND);
      expect(second.answer).toMatchObject({ ok: true, value: { id } });
      await pass(60 * SECOND);
      await own;
      expect(work.work(id).state).toBe('done');
      expect(sent).toHaveLength(2);
    });

    it('also while the app closes, which ends then as always', async () => {
      const { looked, id, own } = await silent(1, 100 * SECOND);
      const tap = tapped(id);
      await pass(10 * SECOND);
      let ended = false;
      const closed = work.engine.close().then(() => (ended = true));
      // By now they may be closed.
      work.failing.add('work');
      await pass(50 * SECOND);
      expect([tap.answer, ended]).toEqual([{ ok: false, refusal: CHANGED }, false]);
      await pass(40 * SECOND);
      await Promise.all([closed, own]);
      work.failing.clear();
      expect(looked).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('and leaves no time running when the app closes before that', async () => {
      const { id, own } = await silent(2);
      const taps = [tapped(id), tapped(id)];
      await pass(10 * SECOND);
      const closed = work.engine.close();
      await pass(20 * SECOND);
      await closed;
      expect(vi.getTimerCount()).toBe(0);
      await own;
      for (const { answer } of taps) expect(answer).toEqual({ ok: false, refusal: CHANGED });
    });

    it('also when the work cannot be read then, or when the look has ended', async () => {
      const { id, own } = await silent(1, 100 * SECOND);
      const tap = tapped(id);
      work.failing.add('work');
      await pass(60 * SECOND);
      expect(tap.answer).toEqual({ ok: false, refusal: refuse('unexpected') });
      // The look ends, and what this tap finds then fails too. Nobody waits for that any more.
      await pass(40 * SECOND);
      await own;
      work.failing.clear();
      expect(work.log.filter((line) => line.startsWith('unexpected work/check'))).toHaveLength(2);
    });
  });
});

describe('work that stopped while another result was missing', () => {
  it.each(['a reading', 'the answer to a request', 'a check that found it so already'])(
    'is not made to go on by "Check", but by "Try again", when it was stopped by %s',
    async (by) => {
      const { says, sent, more } = script();
      await start({ more });
      // Two accounts, and a copy between them that waits for the first.
      says.switches_after = true;
      says.goes_on = true;
      const [stops, missing] =
        by === 'a reading' ? ['Aunt Rosalind', 'blank_page'] : ['blank_page', 'Aunt Rosalind'];
      says.send.set(missing, { throws: true });
      if (by === 'a reading') {
        says.send.set(stops, { throws: true });
        says.settle.set(stops, OFF);
        says.settle_stops.set(stops, CHANGED);
      } else says.stops.set(stops, CHANGED);
      if (by === 'a check that found it so already') says.check.set(stops, 'already');
      const id = work.create({
        person_id: work.person('fenwick').id,
        kind: 'end_emby',
        asked: {
          pairs: [...pairOf('Aunt Rosalind', 'fenwick'), ...pairOf('blank_page', 'fenwick')],
        },
        by: 'owner',
        request_id: 'two-pairs',
      });
      await work.settle();
      if (by === 'a reading') await work.engine.check(id);
      const stopped = { state: 'stopped', code: 'changed', facts: { halted: { code: 'changed' } } };
      expect(work.work(id)).toMatchObject(stopped);
      expect(work.steps(id)).toContain('turn_off unknown result_unknown');
      const before = [...sent];

      says.settle.set(missing, OFF);
      expect(await work.engine.check(id)).toMatchObject({ ok: true });
      for (let hours = 0; hours < 3; hours++) await work.later(60 * MINUTE);
      expect(work.steps(id)).not.toContain('turn_off unknown result_unknown');
      expect(work.work(id)).toMatchObject(stopped);
      expect(sent).toEqual(before);

      expect(work.engine.again(id, null)).toMatchObject({ ok: true });
      await work.engine.idle();
      expect(sent).toEqual([...before, 'copy']);
      expect(work.work(id)).toMatchObject({ state: 'done', code: null, facts: { halted: null } });
    },
  );
});

describe('a result that is read late', () => {
  afterEach(() => void vi.useRealTimers());
  const NOON = Date.parse('2026-06-01T12:00:00.000Z');
  /** A request about this account that goes out at that time, in newer work each time. */
  function request(at: number, how: 'done' | 'already' | 'unknown' | 'no_effect' = 'done') {
    vi.setSystemTime(at);
    const { b } = names();
    const work_id = turnOff('shut_door', b);
    const key: StepKey = { work_id, n: 1, attempt: 1 };
    work.records.change((change) => {
      const target = targetOf(change.account(b)!);
      change.moveWork(work_id, {
        state: 'running',
        waits_for: null,
        code: null,
        finished_at: null,
      });
      change.addStep(key, 'turn_off', { item: 0, planned: null, is_on: null });
      if (how === 'already') change.settleStep<'turn_off'>(key, { state: 'already', target });
      else {
        const { value: facts } = OFF;
        change.markSent<'turn_off'>({ key, action: 'turn_off', target, facts, login: null });
        if (how === 'done') change.settleStep<'turn_off'>(key, OFF);
        else if (how === 'unknown')
          change.settleStep<'turn_off'>(key, {
            state: 'unknown',
            refusal: refuse('result_unknown'),
          });
        else
          change.settleStep<'turn_off'>(key, { state: 'not_done', refusal: refuse('no_effect') });
      }
      change.endWork(work_id, { state: 'stopped', refusal: refuse('result_unknown') });
    });
    return key;
  }
  async function begin() {
    await start();
    vi.useFakeTimers({ toFake: ['Date'] });
  }

  it('is overtaken by newer work, also when the clock was set back between the two', async () => {
    await begin();
    const ours = request(NOON, 'unknown');
    expect(isOvertaken(work.records, ours)).toBe(false);
    const newer = request(NOON - 10 * MINUTE);
    const at = (key: StepKey) => work.records.steps(key.work_id)[0]!.sent_at!;
    expect(at(newer) < at(ours)).toBe(true);
    expect(isOvertaken(work.records, ours)).toBe(true);
    // The newest never is.
    expect(isOvertaken(work.records, newer)).toBe(false);
  });

  it('is not overtaken by older work, also when that was sent later', async () => {
    await begin();
    const older = request(NOON + 10 * MINUTE);
    const ours = request(NOON, 'unknown');
    expect(isOvertaken(work.records, ours)).toBe(false);
    expect(isOvertaken(work.records, older)).toBe(false);
  });

  it.each(['already', 'unknown', 'no_effect'] as const)(
    'is not overtaken by a newer step that is `%s`',
    async (how) => {
      await begin();
      const ours = request(NOON, 'unknown');
      request(NOON + MINUTE, how);
      expect(isOvertaken(work.records, ours)).toBe(false);
    },
  );

  it('is not overtaken when nothing was sent, or there is no such step', async () => {
    await begin();
    const ours = request(NOON, 'already');
    request(NOON + MINUTE);
    expect(isOvertaken(work.records, ours)).toBe(false);
    expect(isOvertaken(work.records, { ...ours, attempt: 2 })).toBe(false);
  });
});

// --- the guard of these tests ---------------------------------------------------------------------

describe('a send that a test adds', () => {
  type Copy = (step: StepRef<'copy'>) => Promise<unknown>;
  /** A copy whose send is guarded: a part handed in, or a method of the gate. */
  async function withSend(
    by: 'part' | 'gate',
    use: (send: Copy, step: StepRef<'copy'>, records: Records) => Promise<unknown>,
  ) {
    const { says, more } = script();
    const calls: string[] = [];
    const real = {
      // As the transfer of a copy: the step stands in the request.
      copy: async ({ step }: { step: StepRef<'copy'> }) => void calls.push(step.action),
    };
    await start({
      sends: ['openTransfer'],
      more: ({ records, gate, guard }) => {
        const part = guard(real, ['copy']);
        const open = (gate as Pick<MediaGate, 'openTransfer'>).openTransfer;
        const send: Copy =
          by === 'part' ? (step) => part.copy({ step }) : (step) => open(step, true);
        says.copy = async (step) => {
          await use(send, step, records);
          return { how: 'ended', outcome: { state: 'done', value: { item: 0, copy: null } } };
        };
        return more();
      },
    });
    const id = withPair('copy', 'fenwick');
    await work.settle();
    expect(work.work(id).state).toBe('done');
    return calls;
  }
  /** The end fails, and that is what the test is about. */
  async function expectFails(reason: string) {
    const failing = work;
    work = { close: async () => {} } as WorkWorld;
    await expect(failing.close()).rejects.toThrow(reason);
  }

  describe.each(['part', 'gate'] as const)('by a %s', (by) => {
    it('is let through once', async () => {
      const calls = await withSend(by, (send, step) => send(step));
      expect(calls).toEqual(by === 'part' ? ['copy'] : []);
    });

    it('is refused inside a transaction', async () => {
      await withSend(by, async (send, step, records) => {
        let early: Promise<unknown> | null = null;
        records.change(() => void (early = send(step)));
        await early;
      });
      await expectFails('copy was sent inside a transaction');
    });

    it('is refused when it is sent twice', async () => {
      await withSend(by, async (send, step) => {
        await send(step);
        await send(step);
      });
      await expectFails('copy was handed over twice');
    });
  });
});

// --- time and the end ----------------------------------------------------------------------------

describe('the engine', () => {
  it('looks again by itself, and leaves no timer when it is closed', async () => {
    await start();
    discordOffFor('pepper_moth');
    work.make('pepper_moth', 1);
    await work.settle();
    const timers = () => process.getActiveResourcesInfo().filter((name) => name === 'Timeout');
    const with_it = timers().length;
    await work.engine.close();
    expect(timers().length).toBeLessThan(with_it);
    const { calls } = work.world;
    const before = calls.length;
    work.engine.run();
    await work.engine.idle();
    expect(calls).toHaveLength(before);
  });

  it('writes nothing about anybody in the log', async () => {
    const { says, more } = script();
    await start({ more });
    says.check.set('Aunt Rosalind', 'throws');
    says.send.set('blank_page', { throws: true });
    const { a, b } = names();
    const id = turnOff('shut_door', a, b);
    await work.settle();
    expect(work.log.length).toBeGreaterThan(1);
    expect(new Set(work.log)).toEqual(new Set([`unexpected work/turn_off ${id} Error`]));
  });
});
