/** Making accounts, in the test world: every action crossed with what can come of it (D). */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PlainText, Slot } from '../server/http/answers.js';
import { showLogin } from '../server/work/login.js';
import { MINUTE, startWork, type WorkWorld } from './fixtures/work.js';
import type { Fault, WorldCall } from './fixtures/world.js';

const MAKER = 'pepper_moth'; // Brigantine: two accounts, and has none.
const MADE = ['make_account done', 'apply_template done', 'send_login done'];

let work: WorkWorld;
let again: WorldCall['call'][];
beforeEach(async () => {
  work = await startWork();
  again = [];
});
afterEach(() => work.close({ again }));

const inJellyfin = (name: string) =>
  [...work.world.jellyfin.state.accounts.values()].filter((account) => account.name === name);
const typed = (slot: Slot, typed_name: PlainText) => ({ slot, typed_name });
const jellyfin = (call: WorldCall['call'], fault: Fault, skip = 0) =>
  work.world.inject({ service: 'jellyfin', call, fault, skip });
/** The request does its part and its answer never comes. From then on `unreadable` fails. */
async function loseAnswer(call: WorldCall['call'], unreadable: WorldCall['call']) {
  const held = jellyfin(call, { kind: 'hold' });
  work.engine.run();
  await held.met;
  const reads = work.world.inject({
    service: 'jellyfin',
    call: unreadable,
    times: Infinity,
    fault: { kind: 'status', status: 503 },
  });
  await work.engine.idle();
  held.release();
  return reads;
}
const tryAgain = async (id: number, names: Parameters<typeof work.engine.again>[1] = null) => {
  const answer = work.engine.again(id as never, names);
  await work.engine.idle();
  return answer;
};
/** "Leave it" of 2.3: the work ends and its step stays `unknown`. */
const leaveIt = (id: number) =>
  work.records.change((change) =>
    change.endWork(id as never, {
      state: 'stopped',
      refusal: { code: 'result_unknown', facts: {} },
    }),
  );

/** One account, made once, with the settings of the template, and its login delivered once. */
function expectOneAccount(name = MAKER, person = MAKER): void {
  const [account, ...others] = inJellyfin(name);
  expect(others).toEqual([]);
  expect(account).toMatchObject({
    policy: { IsAdministrator: false, EnableContentDownloading: false, MaxActiveSessions: 2 },
    configuration: { PlayDefaultAudioTrack: false },
    layout: { CustomPrefs: { homesection0: 'smalllibrarytiles' } },
  });
  expect(work.delivered(person).filter((each) => each === name)).toHaveLength(1);
  expect(work.account(name)).toMatchObject({
    person_id: work.person(person).id,
    linked_by: 'made',
    is_on: true,
    set_up_at: expect.any(String),
  });
  expect(work.login(name)).toBeNull();
}

describe('making accounts', () => {
  it('makes each account in turn, with its own slot, name, password and message', async () => {
    const id = work.make(MAKER, 1, 2);
    await work.settle();
    expect(work.work(id)).toMatchObject({ state: 'done', code: null });
    expect(work.steps(id)).toEqual([...MADE, ...MADE]);
    expectOneAccount();
    expectOneAccount(`${MAKER}_2`);
    expect([work.account(MAKER)!.slot, work.account(`${MAKER}_2`)!.slot]).toEqual([1, 2]);
    expect(work.passwords.size).toBe(2);
    for (const password of work.passwords) expect(password).toMatch(/^[A-HJ-NP-Za-km-z2-9]{12}$/);
    const each = ['account_made', 'login_sent'];
    expect(work.history(MAKER)).toEqual([...each, ...each]);
    // Nothing of what somebody watches is read for it, and no titles.
    const reads = new Set(work.world.calls.map(({ call }) => call));
    for (const call of ['titles', 'marks', 'folders'] as WorldCall['call'][])
      expect(reads).not.toContain(call);
  });

  it('takes nothing personal from the template', async () => {
    const { state, template_id } = work.world.jellyfin;
    state.accounts.get(template_id)!.policy.InvalidLoginAttemptCount = 2;
    work.make(MAKER, 1);
    await work.settle();
    const [account] = inJellyfin(MAKER);
    expect(account!.id).not.toBe(template_id);
    expect(account!.policy).toMatchObject({ IsAdministrator: false, IsDisabled: false });
    expect(account!.policy.InvalidLoginAttemptCount).not.toBe(2);
    expect(JSON.stringify(work.world.writes)).not.toContain(template_id);
  });
});

// --- every action and everything that can come of it ---------------------------------------------

describe('a make that is refused', () => {
  it.each([401, 403])('with %i stops, and "Try again" makes that one account', async (status) => {
    jellyfin('make_account', { kind: 'status', status });
    const id = work.make(MAKER, 1);
    await work.settle();
    expect(work.steps(id)).toEqual(['make_account refused media_refused']);
    expect(work.work(id)).toMatchObject({
      state: 'stopped',
      code: 'media_refused',
      facts: { stopped: { code: 'media_refused', facts: { server: 'jellyfin' } } },
    });
    expect(work.history(MAKER)).toEqual(['work_ended']);
    await work.later(60 * MINUTE);
    expect(work.arrived('make_account')).toBe(1);

    expect(await tryAgain(id)).toMatchObject({ ok: true });
    expect(work.steps(id)).toEqual(['make_account refused media_refused', ...MADE]);
    expectOneAccount();
    expect(work.passwords.size).toBe(1);
  });
});

describe('a make without a clear answer', () => {
  const made: [string, Fault][] = [
    ['lost', { kind: 'lost' }],
    ['cut off', { kind: 'cut' }],
    ['a 500', { kind: 'status', status: 500, applied: true }],
    ['a 404', { kind: 'status', status: 404, applied: true }],
    ['later than we waited', { kind: 'slow', ms: 1_500 }],
  ];
  it.each(made)('(%s) that was made is proved by signing in once', async (_, fault) => {
    jellyfin('make_account', fault);
    const id = work.make(MAKER, 1);
    await work.settle();
    expect(work.steps(id)).toEqual(MADE);
    expect(work.work(id).state).toBe('done');
    expectOneAccount();
    expect(work.arrived('make_account')).toBe(1);
    expect(work.arrived('sign_in')).toBe(1);
  });

  const lost: [string, Fault][] = [
    ['lost', { kind: 'lost', applied: false }],
    ['a 500', { kind: 'status', status: 500 }],
  ];
  it.each(lost)('(%s) that did nothing is not made again by itself', async (_, fault) => {
    jellyfin('make_account', fault);
    const id = work.make(MAKER, 1);
    await work.settle();
    await work.later(6_000);
    await work.later(2 * MINUTE);
    expect(work.work(id).state).toBe('checking');
    await work.later(4 * MINUTE);
    expect(work.steps(id)).toEqual(['make_account not_done no_effect']);
    expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'no_effect' });
    expect(work.arrived('make_account')).toBe(1);
    again = ['make_account'];
    await tryAgain(id);
    expect(work.steps(id)).toEqual(['make_account not_done no_effect', ...MADE]);
    expectOneAccount();
    expect(work.passwords.size).toBe(1);
  });

  it('is not ours when the password does not fit, and gets no template and no login', async () => {
    jellyfin('make_account', { kind: 'lost', applied: false });
    const id = work.make(MAKER, 1);
    await work.settle();
    work.world.jellyfin.state.add({ name: MAKER }, 'somebody-elses-1');
    await work.later(6_000);
    expect(work.steps(id)).toEqual(['make_account not_done name_appeared']);
    expect(work.work(id)).toMatchObject({
      state: 'stopped',
      code: 'name_appeared',
      facts: { stopped: { facts: { slot: 1, name: MAKER } } },
    });
    expect(work.account(MAKER)).toBeUndefined();
    expect(work.arrived('set_policy') + work.arrived('set_password')).toBe(0);
    expect(work.delivered(MAKER)).toEqual([]);
    // It is there still. Another name is typed, and the password stays the same.
    await tryAgain(id);
    expect(work.work(id).code).toBe('name_appeared');
    expect(await tryAgain(id, [typed(1, 'pepper')])).toMatchObject({ ok: true });
    expect(work.work(id).state).toBe('done');
    expectOneAccount('pepper');
    expect(work.passwords.size).toBe(1);
  });

  it('stays unknown while the proof shows nothing, until the owner leaves it', async () => {
    jellyfin('make_account', { kind: 'lost' });
    const proof = work.world.inject({
      service: 'jellyfin',
      call: 'sign_in',
      times: Infinity,
      fault: { kind: 'status', status: 403 },
    });
    const id = work.make(MAKER, 1);
    await work.settle();
    for (let n = 0; n < 4; n++) await work.later(10 * MINUTE);
    expect(work.steps(id)).toEqual(['make_account unknown media_offline']);
    expect(work.work(id).state).toBe('checking');
    // As long as nobody knows, "Try again" would make a second one.
    expect(await tryAgain(id)).toMatchObject({ refusal: { code: 'changed' } });
    expect(work.engine.stop(id)).toMatchObject({ refusal: { code: 'changed' } });
    expect(work.arrived('make_account')).toBe(1);
    leaveIt(id);
    proof.remove();
    const unsettled = work.arrived('sign_in');
    expect(await work.engine.check(id)).toMatchObject({ refusal: { code: 'changed' } });
    expect(await tryAgain(id)).toMatchObject({ refusal: { code: 'changed' } });
    await work.later(60 * MINUTE);
    await work.restart();
    await work.settle();
    expect(work.steps(id)).toEqual(['make_account unknown media_offline']);
    expect(work.work(id).state).toBe('stopped');
    expect(work.arrived('sign_in')).toBe(unsettled);
  });

  it('left by the owner while its proof is read stays unknown', async () => {
    let left = 0;
    const lost = jellyfin('make_account', { kind: 'lost' });
    const proof = jellyfin('sign_in', {
      kind: 'meanwhile',
      when: 'after',
      do: () => {
        left++;
        leaveIt(id);
      },
    });
    const id = work.make(MAKER, 1);
    await work.settle();
    await work.later(10 * MINUTE);
    expect([lost.hits, proof.hits, left]).toEqual([1, 1, 1]);
    expect(work.steps(id)).toEqual(['make_account unknown media_offline']);
    expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'result_unknown' });
    expect(work.account(MAKER)).toBeUndefined();
    // It was seen, and not only refused by the records.
    expect(work.log).toEqual([]);
  });

  it('that lands after "nothing happened" is told, and hides no open account', async () => {
    const landed = () => void work.world.jellyfin.state.add({ name: MAKER }, 'landed-late-1');
    jellyfin('make_account', { kind: 'lost', applied: false });
    const id = work.make(MAKER, 1);
    await work.settle();
    await work.later(2 * MINUTE);
    await work.later(4 * MINUTE);
    expect(work.steps(id)).toEqual(['make_account not_done no_effect']);
    landed();
    for (let n = 0; n < 2; n++) {
      await tryAgain(id);
      expect(work.work(id)).toMatchObject({
        state: 'stopped',
        code: 'name_appeared',
        facts: { stopped: { facts: { slot: 1, name: MAKER } } },
      });
    }
    expect(work.arrived('make_account')).toBe(1);
    // The owner saw it, and says how the account shall be called.
    await tryAgain(id, [typed(1, 'pepper')]);
    expect(work.work(id).state).toBe('done');
    expectOneAccount('pepper');
  });

  describe('that lands late, while another name is wanted now', () => {
    const land = (name: string) => void work.world.jellyfin.state.add({ name }, `late-${name}`);
    /** A make for these names whose first request is lost, and lands only now. */
    async function landsLate(
      ...names: [string, ...string[]]
    ): Promise<ReturnType<typeof work.make>> {
      jellyfin('make_account', { kind: 'lost', applied: false });
      const id = work.make(MAKER, ...names.map((name, index) => typed((index + 1) as 1 | 2, name)));
      await work.settle();
      await work.later(2 * MINUTE);
      await work.later(4 * MINUTE);
      expect(work.work(id).code).toBe('no_effect');
      land(names[0]);
      return id;
    }
    const expectTold = (id: ReturnType<typeof work.make>, name: string) => {
      expect(work.work(id)).toMatchObject({
        state: 'stopped',
        code: 'name_appeared',
        facts: { stopped: { facts: { slot: 1, name } } },
      });
      expect(work.arrived('make_account')).toBe(1);
    };

    it('is told when the member has another username now, and only once', async () => {
      jellyfin('make_account', { kind: 'lost', applied: false });
      const id = work.make(MAKER, 1);
      await work.settle();
      await work.later(2 * MINUTE);
      await work.later(4 * MINUTE);
      land(MAKER);
      const him = work.person(MAKER);
      work.world.discord.gateway.members.get(him.discord_id!)!.username = 'moth_two';
      await tryAgain(id);
      expectTold(id, MAKER);
      // The owner has seen it now.
      expect(await tryAgain(id)).toMatchObject({ ok: true });
      expect(work.work(id).state).toBe('done');
      expectOneAccount('moth_two');
    });

    it.each(['name_taken', 'name_is_member'] as const)(
      'is told before `%s` for another account, and when all names are typed anew',
      async (code) => {
        const id = await landsLate('crew', 'mate');
        if (code === 'name_taken') land('mate');
        else {
          const { members } = work.world.discord.gateway;
          members.get(work.person('fenwick').discord_id!)!.username = 'mate';
          work.read('discord');
        }
        await tryAgain(id);
        expectTold(id, 'crew');
        await tryAgain(id, [typed(1, 'crew_two'), typed(2, 'mate_two')]);
        expect(work.work(id).state).toBe('done');
        expect(work.arrived('make_account')).toBe(3);
      },
    );

    it('is told also when only the other name is typed, and stays in the way', async () => {
      const id = await landsLate('crew', 'mate');
      land('mate');
      await tryAgain(id);
      expectTold(id, 'crew');
      await tryAgain(id, [typed(2, 'mate_two')]);
      expectTold(id, 'crew');
      await tryAgain(id, [typed(1, 'crew_two')]);
      expect(work.work(id).state).toBe('done');
    });

    it('is told when names are typed at once, without another "Try again" before', async () => {
      const id = await landsLate('crew', 'mate');
      land('mate');
      // `no_effect` takes no names, so the first answer is about the late account.
      expect(await tryAgain(id, [typed(1, 'crew_two')])).toMatchObject({ ok: false });
      await tryAgain(id);
      expectTold(id, 'crew');
      await tryAgain(id, [typed(1, 'crew_two'), typed(2, 'mate_two')]);
      expect(work.work(id).state).toBe('done');
    });

    it('is told when it lands only after the owner was asked about another name', async () => {
      jellyfin('make_account', { kind: 'lost', applied: false });
      const id = work.make(MAKER, typed(1, 'crew'), typed(2, 'mate'));
      await work.settle();
      await work.later(2 * MINUTE);
      await work.later(4 * MINUTE);
      land('mate');
      await tryAgain(id);
      expect(work.work(id).code).toBe('name_taken');
      land('crew');
      await tryAgain(id, [typed(1, 'crew_two'), typed(2, 'mate_two')]);
      expectTold(id, 'crew');
      await tryAgain(id);
      expect(work.work(id).state).toBe('done');
    });

    it('is told again when the first was deleted and another one lands under its name', async () => {
      const id = await landsLate('crew', 'mate');
      await tryAgain(id);
      expectTold(id, 'crew');
      const { accounts } = work.world.jellyfin.state;
      accounts.delete(inJellyfin('crew')[0]!.id);
      jellyfin('make_account', { kind: 'lost', applied: false });
      again = ['make_account'];
      await tryAgain(id);
      await work.later(2 * MINUTE);
      await work.later(4 * MINUTE);
      expect(work.work(id).code).toBe('no_effect');
      work.world.jellyfin.state.add({ name: 'mate' }, 'somebody-elses-1');
      await tryAgain(id);
      expect(work.work(id).code).toBe('name_taken');
      work.world.jellyfin.state.add({ name: 'crew' }, 'late-crew-2');
      await tryAgain(id, [typed(1, 'crew_two'), typed(2, 'mate_two')]);
      expect(work.work(id)).toMatchObject({
        state: 'stopped',
        code: 'name_appeared',
        facts: { stopped: { facts: { slot: 1, name: 'crew' } } },
      });
      expect(work.arrived('make_account')).toBe(2);
      await tryAgain(id);
      expect(work.work(id).state).toBe('done');
    });

    it('counts as seen also when the app was started again before "Try again"', async () => {
      const id = await landsLate('crew', 'mate');
      await tryAgain(id);
      expectTold(id, 'crew');
      await work.restart();
      await tryAgain(id, [typed(1, 'crew_two')]);
      expect(work.work(id).state).toBe('done');
    });

    it('is told once more after a restart when the work stopped for something else', async () => {
      const id = await landsLate('crew', 'mate');
      await tryAgain(id);
      land('mate');
      await tryAgain(id, [typed(1, 'crew_two')]);
      expect(work.work(id).code).toBe('name_taken');
      // What the owner has seen is not saved. Told twice is safe, and never told is not.
      await work.restart();
      await tryAgain(id, [typed(2, 'mate_two')]);
      expectTold(id, 'crew');
      await tryAgain(id);
      expect(work.work(id).state).toBe('done');
    });
  });

  it('is `name_taken` for the name that is wanted now, when another one was sent', async () => {
    jellyfin('make_account', { kind: 'lost', applied: false });
    const id = work.make(MAKER, 1);
    await work.settle();
    await work.later(2 * MINUTE);
    await work.later(4 * MINUTE);
    const him = work.person(MAKER).discord_id!;
    work.world.discord.gateway.members.get(him)!.username = 'moth_two';
    work.world.jellyfin.state.add({ name: 'moth_two' }, 'somebody-elses-1');
    await tryAgain(id);
    expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'name_taken' });
  });

  it('is `name_taken` for a name that was clearly refused, or was never sent', async () => {
    const { state } = work.world.jellyfin;
    jellyfin('make_account', { kind: 'status', status: 403 });
    const id = work.make(MAKER, typed(1, 'crew'));
    await work.settle();
    expect(work.steps(id)).toEqual(['make_account refused media_refused']);
    state.add({ name: 'crew' }, 'somebody-elses-1');
    await tryAgain(id);
    expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'name_taken' });
    jellyfin('make_account', { kind: 'lost', applied: false });
    await tryAgain(id, [typed(1, 'mate')]);
    await work.later(2 * MINUTE);
    await work.later(4 * MINUTE);
    expect(work.work(id).code).toBe('no_effect');
    expect(work.arrived('make_account')).toBe(2);
  });

  it('that lands between the check of the next one and its request is told too', async () => {
    jellyfin('make_account', { kind: 'lost', applied: false });
    const id = work.make(MAKER, 1);
    await work.settle();
    await work.later(2 * MINUTE);
    await work.later(4 * MINUTE);
    work.world.inject({
      service: 'discord',
      call: 'member',
      skip: 1,
      fault: {
        kind: 'meanwhile',
        when: 'after',
        do: () => void work.world.jellyfin.state.add({ name: MAKER }, 'landed-late-1'),
      },
    });
    await tryAgain(id);
    expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'name_appeared' });
    expect(work.arrived('make_account')).toBe(1);
  });

  it('that names an account which was already there is never taken for ours', async () => {
    const other = work.world.jellyfin.state.find('fenwick')!;
    jellyfin('make_account', {
      kind: 'alter',
      answer: (body) => ({ ...(body as object), Id: other.id }),
    });
    const id = work.make(MAKER, 1);
    await work.settle();
    expect(work.steps(id)).toEqual(['make_account unknown account_not_new']);
    expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'account_not_new' });
    await work.restart();
    await work.later(10 * MINUTE);
    expect(await work.engine.check(id)).toMatchObject({ refusal: { code: 'changed' } });
    expect(await tryAgain(id)).toMatchObject({ refusal: { code: 'changed' } });
    expect(work.steps(id)).toEqual(['make_account unknown account_not_new']);
    expect(work.arrived('set_policy') + work.arrived('sign_in')).toBe(0);
  });

  it('is settled also when Jellyfin comes back only later', async () => {
    const id = work.make(MAKER, 1);
    const reads = await loseAnswer('make_account', 'accounts');
    expect(work.steps(id)).toEqual(['make_account unknown media_offline']);
    await work.world.jellyfin.stop();
    reads.remove();
    await work.later(10 * MINUTE);
    expect(work.work(id).state).toBe('checking');
    await work.world.jellyfin.start();
    await work.later(10 * MINUTE);
    expect(work.steps(id)).toEqual(MADE);
    expectOneAccount();
  });
});

describe('a template', () => {
  it('that is refused holds the login back, and "Try again" finishes that account', async () => {
    jellyfin('set_policy', { kind: 'status', status: 403 });
    const id = work.make(MAKER, 1, 2);
    await work.settle();
    expect(work.steps(id)).toEqual(['make_account done', 'apply_template refused media_refused']);
    expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'media_refused' });
    expect(work.login(MAKER)).toBe('held');
    const account = work.account(MAKER)!;
    expect(account.set_up_at).toBeNull();
    const show = showLogin(work.records, work.person(MAKER).id, account.id as never);
    expect(show).toMatchObject({ ok: false, refusal: { code: 'not_set_up' } });
    expect(work.delivered(MAKER)).toEqual([]);

    await tryAgain(id);
    expect(work.work(id).state).toBe('done');
    expect(work.account(MAKER)!.id).toBe(account.id);
    expectOneAccount();
    expectOneAccount(`${MAKER}_2`);
    expect(work.arrived('make_account')).toBe(2);
  });

  it.each(['set_configuration', 'set_layout'] as const)(
    'of which only a part arrived (%s refused) is applied again',
    async (call) => {
      jellyfin(call, { kind: 'status', status: 403 });
      const id = work.make(MAKER, 1);
      await work.settle();
      expect(work.steps(id)).toEqual(['make_account done', 'apply_template not_done changed']);
      expect(work.work(id)).toMatchObject({
        code: 'changed',
        facts: { stopped: { facts: { account: { name: MAKER, set_up: false } } } },
      });
      again = ['set_policy'];
      if (call === 'set_layout') again.push('set_configuration');
      await tryAgain(id);
      expect(work.work(id).state).toBe('done');
      expectOneAccount();
    },
  );

  it('whose last answer was lost is settled by reading', async () => {
    const id = work.make(MAKER, 1);
    const reads = await loseAnswer('set_layout', 'account');
    expect(work.steps(id)).toEqual(['make_account done', 'apply_template unknown media_offline']);
    expect(work.delivered(MAKER)).toEqual([]);
    reads.remove();
    await work.later(6_000);
    expect(work.steps(id)).toEqual(MADE);
    expectOneAccount();
  });

  it('whose request did nothing is not sent again by itself', async () => {
    jellyfin('set_policy', { kind: 'lost', applied: false });
    const id = work.make(MAKER, 1);
    await work.settle();
    await work.later(6_000);
    await work.later(4 * MINUTE);
    expect(work.steps(id)[1]).toBe('apply_template unknown result_unknown');
    await work.later(5 * MINUTE);
    expect(work.steps(id)[1]).toBe('apply_template not_done no_effect');
    expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'no_effect' });
    expect(work.arrived('set_policy')).toBe(1);
    again = ['set_policy'];
    await tryAgain(id);
    expectOneAccount();
  });

  it('left unknown by the owner is read again when he asks', async () => {
    const id = work.make(MAKER, 1);
    const reads = await loseAnswer('set_layout', 'account');
    leaveIt(id);
    reads.remove();
    // Meanwhile he asked for something else for the same person. That comes first.
    const other = work.make(MAKER, 2);
    expect(await work.engine.check(id)).toMatchObject({ ok: true, value: { state: 'stopped' } });
    expect(work.steps(id)[1]).toBe('apply_template done');
    await work.engine.idle();
    expect(work.work(other).state).toBe('done');
    expect(work.work(id).state).toBe('stopped');
    expect(await work.engine.check(id)).toMatchObject({ ok: true });
    await work.engine.idle();
    expect(work.work(id)).toMatchObject({ state: 'done', code: null });
    expect(work.steps(id)).toEqual(MADE);
    expect(work.delivered(MAKER).sort()).toEqual([MAKER, `${MAKER}_2`]);
  });
});

// --- a restart at each point ---------------------------------------------------------------------

describe('after the process was killed', () => {
  it('while it looked, the work starts again', async () => {
    const list = jellyfin('accounts', { kind: 'hold' });
    const id = work.make(MAKER, 1);
    work.engine.run();
    await list.met;
    expect(work.steps(id)).toEqual([]);
    await work.restart();
    await work.settle();
    expect(work.steps(id)).toEqual(MADE);
    expectOneAccount();
  });

  it('with the make committed and not sent, only reading says that nothing was made', async () => {
    const stalled = work.stall('make_account', 'before');
    const id = work.make(MAKER, 1);
    work.engine.run();
    await stalled;
    expect(work.steps(id)).toEqual(['make_account sent']);
    await work.restart();
    await work.settle();
    expect(work.work(id).state).toBe('checking');
    await work.later(6_000);
    await work.later(6 * MINUTE);
    expect(work.steps(id)).toEqual(['make_account not_done no_effect']);
    expect(work.arrived('make_account')).toBe(0);
    await tryAgain(id);
    expect(work.steps(id).slice(1)).toEqual(MADE);
    expectOneAccount();
    expect(work.passwords.size).toBe(1);
  });

  it.each(['sent', 'answered'])(
    'with the make %s, the account is proved and used',
    async (when) => {
      const held =
        when === 'sent'
          ? jellyfin('make_account', { kind: 'hold' }).met
          : work.stall('make_account', 'after');
      const id = work.make(MAKER, 1);
      work.engine.run();
      await held;
      expect(work.steps(id)).toEqual(['make_account sent']);
      await work.restart();
      await work.later(6_000);
      expect(work.steps(id)).toEqual(MADE);
      expect(work.work(id).state).toBe('done');
      expectOneAccount();
      expect(work.arrived('make_account')).toBe(1);
      expect(work.arrived('sign_in')).toBe(1);
    },
  );

  it.each(['before', 'after'] as const)('%s the template was sent', async (when) => {
    const stalled = work.stall('apply_template', when);
    const id = work.make(MAKER, 1);
    work.engine.run();
    await stalled;
    expect(work.steps(id)).toEqual(['make_account done', 'apply_template sent']);
    await work.restart();
    await work.settle();
    if (when === 'before') {
      expect(work.steps(id)[1]).toBe('apply_template unknown result_unknown');
      expect(work.login(MAKER)).toBe('held');
      await work.later(6 * MINUTE);
      expect(work.steps(id)[1]).toBe('apply_template not_done no_effect');
      expect(work.arrived('set_policy')).toBe(0);
      await tryAgain(id);
    }
    expect(work.work(id).state).toBe('done');
    expectOneAccount();
    expect(work.arrived('make_account')).toBe(1);
  });

  it('between two steps, it goes on with the next', async () => {
    const layout = jellyfin('layout', { kind: 'hold' });
    const id = work.make(MAKER, 1, 2);
    work.engine.run();
    await layout.met;
    expect(work.steps(id)).toEqual(['make_account done']);
    await work.restart();
    await work.settle();
    expect(work.steps(id)).toEqual([...MADE, ...MADE]);
    expect(work.delivered(MAKER)).toEqual([MAKER, `${MAKER}_2`]);
  });

  it('in order, during a check, nothing is begun any more', async () => {
    let closing: Promise<void> | null = null;
    jellyfin('accounts', {
      kind: 'meanwhile',
      when: 'after',
      do: () => void (closing = work.engine.close()),
    });
    const id = work.make(MAKER, 1);
    work.engine.run();
    await expect.poll(() => closing).not.toBeNull();
    await closing;
    expect(work.arrived('make_account')).toBe(0);
    expect(work.steps(id)).toEqual([]);
  });

  it('in order, what was sent has its answer written down', async () => {
    jellyfin('make_account', { kind: 'slow', ms: 200 });
    const id = work.make(MAKER, 1);
    work.engine.run();
    await expect.poll(() => work.arrived('make_account')).toBe(1);
    await work.engine.close();
    expect(work.steps(id)).toEqual(['make_account done']);
    expect(work.work(id)).toMatchObject({ state: 'waiting', waits_for: null });
    await work.restart();
    await work.settle();
    expect(work.steps(id)).toEqual(MADE);
    expectOneAccount();
  });
});

// --- names ---------------------------------------------------------------------------------------

describe('names', () => {
  const MATE = 'tall_mate';
  beforeEach(() => {
    const { galleon, verified, tos } = work.world.discord.roles;
    work.world.discord.gateway.join(MATE, [galleon, verified, tos], {
      silent: true,
      nick: 'Captain Tall',
    });
    work.read('discord');
  });

  it('are the username, `_2` and `_3`, never the nickname', async () => {
    const id = work.make(MATE, 1, 2, 3);
    await work.settle();
    expect(work.work(id).state).toBe('done');
    expect(work.delivered(MATE)).toEqual([MATE, `${MATE}_2`, `${MATE}_3`]);
  });

  it('are those of the present username, not of the last reading', async () => {
    work.world.discord.gateway.members.get(work.person(MATE).discord_id!)!.username = 'taller_mate';
    const id = work.make(MATE, 1);
    await work.settle();
    expect(work.work(id).state).toBe('done');
    expect(work.account('taller_mate')).toBeDefined();
  });

  it('that are taken for the third account stop the work before the first', async () => {
    work.world.jellyfin.state.add({ name: 'Tall_Mate_3' });
    const id = work.make(MATE, 1, 2, 3);
    await work.settle();
    expect(work.work(id)).toMatchObject({
      state: 'stopped',
      code: 'name_taken',
      facts: { stopped: { facts: { slot: 3, name: `${MATE}_3`, server: 'jellyfin' } } },
    });
    expect(work.arrived('make_account')).toBe(0);
    // With another name for the third the same work goes on.
    expect(await tryAgain(id, [typed(3, 'tall three')])).toMatchObject({ ok: true });
    expect(work.work(id).state).toBe('done');
    expect(work.delivered(MATE)).toHaveLength(3);
    expect(work.account('tall three')).toMatchObject({ slot: 3 });
  });

  it('of another member are never used, also not with a number', async () => {
    work.world.discord.gateway.join(`${MATE}_2`, [], { silent: true });
    work.read('discord');
    const id = work.make(MATE, 1, 2);
    await work.settle();
    expect(work.work(id)).toMatchObject({
      code: 'name_is_member',
      facts: { stopped: { facts: { slot: 2, name: `${MATE}_2` } } },
    });
    expect(await tryAgain(id, [typed(2, 'FENWICK')])).toMatchObject({ ok: true });
    expect(work.work(id).code).toBe('name_is_member');
    expect(work.arrived('make_account')).toBe(0);
  });

  it('that are typed are used as typed', async () => {
    const id = work.make(MATE, typed(1, 'Tall Mate Senior'), typed(2, 'tall.mate'));
    await work.settle();
    expect(work.work(id).state).toBe('done');
    expect(work.account('Tall Mate Senior')).toMatchObject({ slot: 1 });
    expect(work.account('tall.mate')).toMatchObject({ slot: 2 });
  });

  it.each(['', ' mate', 'mate ', 'a/b', 'a\\b', 'a<b', 'a\tb', 'x'.repeat(65)])(
    'that are not valid (%j) are refused, never shortened',
    async (name) => {
      const id = work.make(MATE, 1, typed(2, name));
      await work.settle();
      expect(work.work(id)).toMatchObject({
        code: 'name_not_valid',
        facts: { stopped: { facts: { slot: 2 } } },
      });
      expect(work.arrived('make_account')).toBe(0);
    },
  );

  it('that are the same twice stop the work', async () => {
    const id = work.make(MATE, typed(1, 'crew'), typed(2, 'CREW'));
    await work.settle();
    expect(work.work(id)).toMatchObject({ code: 'name_taken' });
    expect(work.arrived('make_account')).toBe(0);
  });

  it('are typed anew only after a name stopped the work, for what is not made yet', async () => {
    jellyfin('set_policy', { kind: 'status', status: 403 });
    const id = work.make(MATE, 1, 2);
    await work.settle();
    expect(await tryAgain(id, [typed(2, 'other')])).toMatchObject({ refusal: { code: 'changed' } });
    work.world.jellyfin.state.add({ name: `${MATE}_2` });
    await tryAgain(id);
    expect(work.work(id).code).toBe('name_taken');
    for (const names of [[], [typed(1, 'other')], [typed(3, 'other')]])
      expect(await tryAgain(id, names)).toMatchObject({ refusal: { code: 'changed' } });
    await tryAgain(id, [typed(2, 'other')]);
    expect(work.work(id).state).toBe('done');
    expect(work.arrived('make_account')).toBe(2);
  });

  it('that appear just before the make stop it, and that account is not touched', async () => {
    // After the last list of the check, before the list that the gate reads itself.
    const other = work.world.inject({
      service: 'discord',
      call: 'member',
      skip: 1,
      fault: {
        kind: 'meanwhile',
        when: 'after',
        do: () => void work.world.jellyfin.state.add({ name: MATE }, 'somebody-elses-1'),
      },
    });
    const id = work.make(MATE, 1);
    await work.settle();
    expect(other.hits).toBe(1);
    expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'name_taken' });
    // The step went back: it was never sent.
    expect(work.steps(id)).toEqual(['make_account waiting']);
    expect(work.arrived('make_account') + work.arrived('set_policy')).toBe(0);
    expect(work.delivered(MATE)).toEqual([]);
  });
});

// --- who may have one ----------------------------------------------------------------------------

describe('who may have an account', () => {
  const nothingMade = () => expect(work.arrived('make_account')).toBe(0);
  const roles = (...names: ('sloop' | 'brigantine' | 'verified' | 'tos')[]) =>
    work.world.discord.gateway.update(
      work.person(MAKER).discord_id!,
      names.map((name) => work.world.discord.roles[name]),
      true,
    );
  const template = (template_id: string | null) =>
    work.records.change((change) =>
      change.saveSetting('jellyfin', {
        ...change.setting('jellyfin'),
        template_id: template_id as never,
      }),
    );
  const discordOff = () =>
    work.records.change((change) =>
      change.saveSetting('discord', { ...change.setting('discord'), on: false }),
    );

  it.each([
    ['old_tide', 'no plan'],
    ['no_papers', 'a plan role, and not every required one'],
    ['two_hats', 'two plan roles'],
  ])('is not %s: %s', async (name) => {
    const id = work.make(name, typed(1, 'made for nobody'));
    await work.settle();
    expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'not_allowed_on' });
    nothingMade();
  });

  it('is somebody with free access, also without any role', async () => {
    work.keep('old_tide', 'free');
    const id = work.make('old_tide', typed(1, 'tide_one'), typed(2, 'tide_two'));
    await work.settle();
    expect(work.work(id).state).toBe('done');
    expect(work.delivered('old_tide')).toEqual(['tide_one', 'tide_two']);
  });

  it('is nobody above the number of the plan, counting what is linked', async () => {
    work.world.emby.state.add({ name: 'old moth' });
    work.read('emby');
    work.link('emby', 'old moth', MAKER, 3);
    const id = work.make(MAKER, 1, 2);
    await work.settle();
    expect(work.work(id)).toMatchObject({
      code: 'not_allowed_on',
      facts: { stopped: { facts: { slot: 2, allowed: 2, account: null } } },
    });
    nothingMade();
    // In the slot of an Emby account there is room for its Jellyfin account.
    const third = work.make(MAKER, 3);
    await work.settle();
    expect(work.work(third).state).toBe('done');
    expect(work.account(`${MAKER}_3`)).toMatchObject({ slot: 3 });
  });

  it('is nobody whose slot has a Jellyfin account already', async () => {
    work.world.jellyfin.state.add({ name: 'moth by hand' });
    work.read('jellyfin');
    work.link('jellyfin', 'moth by hand', MAKER, 1);
    const id = work.make(MAKER, 1);
    await work.settle();
    expect(work.work(id)).toMatchObject({
      code: 'changed',
      facts: { stopped: { facts: { account: { name: 'moth by hand' } } } },
    });
    nothingMade();
  });

  const changes: [string, string, () => void][] = [
    ['they lost their role', 'not_allowed_on', () => roles('verified', 'tos')],
    ['they lost a required role', 'not_allowed_on', () => roles('brigantine', 'verified')],
    [
      'they left',
      'not_a_member',
      () => void work.world.discord.gateway.members.delete(work.person(MAKER).discord_id!),
    ],
    ['their plan covers fewer', 'not_allowed_on', () => roles('sloop', 'verified', 'tos')],
    ['no template is chosen', 'no_template', () => template(null)],
    ['a template is chosen that is gone', 'template_unusable', () => template('gone')],
    ['Discord is switched off', 'not_connected', () => discordOff()],
  ];
  it.each(changes)('is looked at before the make: %s', async (_, code, change) => {
    const id = work.make(MAKER, 1, 2);
    change();
    await work.settle();
    expect(work.work(id)).toMatchObject({ state: 'stopped', code });
    expect(work.steps(id)).toEqual([]);
    nothingMade();
  });
  it.each(changes)('is looked at last of all, during the check: %s', async (_, code, change) => {
    // The second list is one of those for the names. The template was found usable before it.
    const list = jellyfin('accounts', { kind: 'meanwhile', when: 'after', do: change }, 1);
    const id = work.make(MAKER, 1, 2);
    await work.settle();
    expect(list.hits).toBe(1);
    expect(work.work(id)).toMatchObject({ state: 'stopped', code });
    nothingMade();
  });

  it('is asked again when free access ends between two accounts', async () => {
    work.keep('old_tide', 'free');
    jellyfin('set_layout', {
      kind: 'meanwhile',
      when: 'after',
      do: () => work.keep('old_tide', 'plan'),
    });
    const id = work.make('old_tide', typed(1, 'tide_one'), typed(2, 'tide_two'));
    await work.settle();
    expect(work.steps(id)).toEqual([
      'make_account done',
      'apply_template done',
      'send_login not_done not_allowed_on',
    ]);
    expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'not_allowed_on' });
    expect(work.login('tide_one')).toBe('held');
    expect(work.delivered('old_tide')).toEqual([]);
  });

  it.each(['disabled', 'administrator', 'missing'])(
    'makes nothing with a template that is %s',
    async (how) => {
      const { state, template_id } = work.world.jellyfin;
      const { policy } = state.accounts.get(template_id)!;
      if (how === 'disabled') policy.IsDisabled = true;
      if (how === 'administrator') policy.IsAdministrator = true;
      if (how === 'missing') state.accounts.delete(template_id);
      const id = work.make(MAKER, 1);
      await work.settle();
      expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'template_unusable' });
      nothingMade();
    },
  );

  it('may be somebody who is not in Discord, or anybody free while Discord is off', async () => {
    const nana = work.records.change((change) => change.addPerson('Nana Wren', 'request-nana'));
    const id = work.create({
      person_id: nana.person,
      kind: 'make',
      asked: { accounts: [{ slot: 1, typed_name: null }] },
      by: 'owner',
      request_id: 'request-1',
    });
    await work.settle();
    expect(work.steps(id)).toEqual(['make_account done', 'apply_template done']);
    expect(work.work(id).state).toBe('done');
    expect(work.login('Nana Wren')).toBe('held');

    work.keep('old_tide', 'free');
    discordOff();
    const other = work.make('old_tide', typed(1, 'tide_one'));
    await work.settle();
    expect(work.steps(other)).toEqual(['make_account done', 'apply_template done']);
    expect(work.login('tide_one')).toBe('held');
  });
});

// --- a server that does not answer ---------------------------------------------------------------

describe('a check that cannot be read', () => {
  it('is repeated for an hour, and then the work stops with its code', async () => {
    await work.world.jellyfin.stop();
    const id = work.make(MAKER, 1);
    await work.settle();
    expect(work.work(id)).toMatchObject({ state: 'waiting', waits_for: 'jellyfin' });
    await work.later(50 * MINUTE);
    expect(work.work(id).state).toBe('waiting');
    await work.later(11 * MINUTE);
    expect(work.work(id)).toMatchObject({
      state: 'stopped',
      code: 'media_offline',
      facts: { stopped: { facts: { server: 'jellyfin' } } },
    });
    await work.world.jellyfin.start();
    await tryAgain(id);
    expect(work.steps(id)).toEqual(MADE);
    expectOneAccount();
  });

  it('has its whole hour again after a start, however long the app was not running', async () => {
    await work.world.jellyfin.stop();
    const id = work.make(MAKER, 1);
    await work.settle();
    await work.later(5 * MINUTE);
    await work.restart();
    await work.later(8 * 60 * MINUTE);
    expect(work.work(id)).toMatchObject({ state: 'waiting', waits_for: 'jellyfin' });
    await work.later(59 * MINUTE);
    expect(work.work(id).state).toBe('waiting');
    await work.later(2 * MINUTE);
    expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'media_offline' });
    await work.world.jellyfin.start();
  });

  it('has its whole hour again when the first change after a start cannot be saved', async () => {
    await work.world.jellyfin.stop();
    const id = work.make(MAKER, 1);
    await work.settle();
    await work.later(5 * MINUTE);
    await work.stop();
    await work.start();
    work.failing.add('change');
    await work.later(8 * 60 * MINUTE);
    expect(work.log).toEqual(['unexpected work/engine Error']);
    work.failing.clear();
    await work.later(MINUTE);
    await work.later(MINUTE);
    expect(work.work(id)).toMatchObject({ state: 'waiting', waits_for: 'jellyfin' });
    await work.world.jellyfin.start();
  });

  it('has its whole hour again when a result could not be saved, without a restart', async () => {
    const { unverifiable } = work.world.discord.gateway.faults;
    const him = work.person(MAKER).discord_id!;
    jellyfin('set_layout', { kind: 'meanwhile', when: 'after', do: () => unverifiable.add(him) });
    const id = work.make(MAKER, 1, 2);
    await work.settle();
    await work.later(50 * MINUTE);
    expect(work.work(id)).toMatchObject({ state: 'waiting', waits_for: 'discord' });
    // The message goes out, its result cannot be saved, and then nothing can be read again.
    unverifiable.clear();
    work.failAfter('send_login');
    await work.later(MINUTE);
    expect(work.steps(id).at(-1)).toBe('send_login unknown result_unknown');
    unverifiable.add(him);
    await work.later(MINUTE);
    await work.later(20 * MINUTE);
    expect(work.work(id)).toMatchObject({ state: 'waiting', waits_for: 'discord' });
  });

  it('has its whole hour again after a kill in the middle of a message', async () => {
    const { unverifiable } = work.world.discord.gateway.faults;
    const him = work.person(MAKER).discord_id!;
    jellyfin('set_layout', { kind: 'meanwhile', when: 'after', do: () => unverifiable.add(him) });
    const id = work.make(MAKER, 1, 2);
    await work.settle();
    expect(work.work(id).facts.waiting_since).not.toBeNull();
    await work.later(56 * MINUTE);
    unverifiable.clear();
    const stalled = work.stall('send_login', 'after');
    void work.later(MINUTE);
    await stalled;
    await work.kill();
    await work.world.jellyfin.stop();
    await work.start();
    await work.settle();
    await work.later(10 * MINUTE);
    expect(work.steps(id).slice(0, 3)).toEqual([
      ...MADE.slice(0, 2),
      'send_login unknown result_unknown',
    ]);
    expect(work.work(id)).toMatchObject({ state: 'waiting', waits_for: 'jellyfin' });
    await work.world.jellyfin.start();
  });

  it('has its whole hour again when "Check" opens the work again', async () => {
    const id = work.make(MAKER, 1);
    const reads = await loseAnswer('set_layout', 'account');
    const long_ago = new Date(work.now() - 120 * MINUTE).toISOString();
    work.records.change((change) => change.saveWorkFacts(id, { waiting_since: long_ago }));
    leaveIt(id);
    reads.remove();
    work.world.discord.gateway.faults.unverifiable.add(work.person(MAKER).discord_id!);
    await work.engine.check(id);
    await work.engine.idle();
    expect(work.steps(id)).toEqual(MADE.slice(0, 2));
    expect(work.work(id)).toMatchObject({ state: 'waiting', waits_for: 'discord' });
  });

  it('has its whole hour again when the owner tries again', async () => {
    await work.world.jellyfin.stop();
    const id = work.make(MAKER, 1);
    await work.settle();
    await work.later(61 * MINUTE);
    expect(work.work(id).state).toBe('stopped');
    await tryAgain(id);
    expect(work.work(id)).toMatchObject({ state: 'waiting', waits_for: 'jellyfin' });
    await work.world.jellyfin.start();
  });

  it('goes on when the server is back', async () => {
    await work.world.jellyfin.stop();
    const id = work.make(MAKER, 1);
    await work.settle();
    await work.later(50 * MINUTE);
    await work.world.jellyfin.start();
    await work.later(MINUTE);
    expect(work.work(id)).toMatchObject({ state: 'done', facts: { waiting_since: null } });
    expectOneAccount();
  });

  it('is one that Discord does not answer, and nothing is made', async () => {
    work.world.discord.gateway.faults.unverifiable.add(work.person(MAKER).discord_id!);
    const id = work.make(MAKER, 1);
    await work.settle();
    expect(work.work(id)).toMatchObject({ state: 'waiting', waits_for: 'discord' });
    await work.later(61 * MINUTE);
    expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'discord_refused' });
    expect(work.arrived('make_account')).toBe(0);
  });

  it('cannot be stopped any more when an account was made', async () => {
    const { unverifiable } = work.world.discord.gateway.faults;
    const him = work.person(MAKER).discord_id!;
    jellyfin('set_layout', { kind: 'meanwhile', when: 'after', do: () => unverifiable.add(him) });
    const id = work.make(MAKER, 1, 2);
    await work.settle();
    expect(work.work(id)).toMatchObject({ state: 'waiting', waits_for: 'discord' });
    expect(work.engine.stop(id)).toMatchObject({ refusal: { code: 'changed' } });
    expect(work.work(id).state).toBe('waiting');
  });

  it('can be stopped by the owner, and tried again', async () => {
    await work.world.jellyfin.stop();
    const id = work.make(MAKER, 1);
    await work.settle();
    expect(work.engine.stop(id)).toMatchObject({
      ok: true,
      value: { state: 'stopped', code: 'stopped_by_owner' },
    });
    await work.world.jellyfin.start();
    await work.later(61 * MINUTE);
    expect(work.steps(id)).toEqual([]);
    expect(work.history(MAKER)).toEqual(['work_ended']);
    expect(await tryAgain(id)).toMatchObject({ ok: true });
    expectOneAccount();
  });
});

// --- the account that was made -------------------------------------------------------------------

it('takes over an account that a reading saved before the make had its answer', async () => {
  const stalled = work.stall('make_account', 'after');
  const id = work.make(MAKER, 1);
  work.engine.run();
  await stalled;
  work.read('jellyfin');
  expect(work.account(MAKER)).toMatchObject({ person_id: null, linked_by: null });
  const seen = work.account(MAKER)!.id;
  await work.restart();
  await work.later(6_000);
  expect(work.work(id).state).toBe('done');
  expect(work.account(MAKER)!.id).toBe(seen);
  expectOneAccount();
});

it('is made for one person: nobody else can be linked to it before its result is known', async () => {
  const stalled = work.stall('make_account', 'after');
  const id = work.make(MAKER, 1);
  work.engine.run();
  await stalled;
  work.read('jellyfin');
  await work.restart();
  expect(() => work.link('jellyfin', MAKER, 'old_tide')).toThrow('Open work is making an account');
  await work.settle();
  expect(work.work(id).state).toBe('done');
  expectOneAccount();
});

describe('older work never writes to the account of later work', () => {
  const TIDE = 'old_tide';
  const NAME = 'tide_one';
  const made = () => work.world.jellyfin.state;
  const usable = (yes: boolean) =>
    void (made().accounts.get(work.world.jellyfin.template_id)!.policy.IsDisabled = !yes);
  const discord = (on: boolean) =>
    work.records.change((change) =>
      change.saveSetting('discord', { ...change.setting('discord'), on }),
    );

  /** Work that made its account and stopped before the template. */
  async function first(): Promise<number> {
    work.keep(TIDE, 'free');
    jellyfin('make_account', { kind: 'meanwhile', when: 'after', do: () => usable(false) });
    const id = work.make(TIDE, typed(1, NAME));
    await work.settle();
    expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'template_unusable' });
    usable(true);
    return id;
  }
  /** The owner deletes it in Jellyfin and says that it is not theirs. */
  function deleted(): void {
    const old = work.account(NAME)!;
    made().accounts.delete(old.account_id);
    work.read('jellyfin');
    work.records.change((change) => change.unlinkAccount(old.id));
  }
  /** The account that is there now, with a permission that the owner set by hand. */
  function byHand() {
    const [account] = inJellyfin(NAME);
    account!.policy.EnableContentDownloading = true;
    return account!;
  }
  async function expectUntouched(id: number, account: ReturnType<typeof byHand>) {
    const writes = work.world.writes.length;
    const history = work.history(TIDE).length;
    await tryAgain(id);
    expect(work.work(id as never)).toMatchObject({ state: 'stopped', code: 'changed' });
    expect(work.world.writes).toHaveLength(writes);
    expect(account.policy.EnableContentDownloading).toBe(true);
    // Only that it stopped.
    expect(work.history(TIDE).slice(history)).toEqual(['work_ended']);
  }

  it('with Discord off, when the first account was deleted', async () => {
    discord(false);
    const id = await first();
    deleted();
    again = ['make_account'];
    const later = work.make(TIDE, typed(1, NAME));
    await work.settle();
    expect(work.work(later).state).toBe('done');
    expect(work.login(NAME)).toBe('held');
    await expectUntouched(id, byHand());
    expect(work.login(NAME)).toBe('held');
  });

  it('with the message of the later work refused: its login is not sent either', async () => {
    const id = await first();
    deleted();
    work.world.discord.gateway.refused.add(work.person(TIDE).discord_id!);
    again = ['make_account'];
    work.make(TIDE, typed(1, NAME));
    await work.settle();
    expect(work.login(NAME)).toBe('refused');
    work.world.discord.gateway.refused.clear();
    await expectUntouched(id, byHand());
    expect(work.login(NAME)).toBe('refused');
    expect(work.delivered(TIDE)).toEqual([]);
  });

  it('when the first account was renamed and the later one has another slot', async () => {
    discord(false);
    const id = await first();
    const old = work.account(NAME)!;
    made().accounts.get(old.account_id)!.name = 'tide_renamed';
    work.read('jellyfin');
    again = ['make_account'];
    work.make(TIDE, typed(2, NAME));
    await work.settle();
    expect(work.account(NAME)).toMatchObject({ slot: 2 });
    await expectUntouched(id, byHand());
    expect(work.work(id as never).facts.stopped).toMatchObject({
      facts: { account: { name: 'tide_renamed', set_up: false } },
    });
  });

  it('when the first could not read its template for an hour', async () => {
    work.keep(TIDE, 'free');
    const reads = work.world.inject({
      service: 'jellyfin',
      call: 'layout',
      times: Infinity,
      fault: { kind: 'status', status: 503 },
    });
    const id = work.make(TIDE, typed(1, NAME));
    await work.settle();
    await work.later(61 * MINUTE);
    expect(work.steps(id)).toEqual(['make_account done']);
    expect(work.work(id).state).toBe('stopped');
    reads.remove();
    deleted();
    work.world.discord.gateway.refused.add(work.person(TIDE).discord_id!);
    again = ['make_account'];
    work.make(TIDE, typed(1, NAME));
    await work.settle();
    work.world.discord.gateway.refused.clear();
    await expectUntouched(id, byHand());
  });

  it('also when its own make does not say which account it made', async () => {
    const id = await first();
    const [step] = work.records.steps(id as never);
    expect(step!.facts).toMatchObject({ made: work.account(NAME)!.account_id });
    work.records.change((change) =>
      change.saveStepFacts<'make_account'>(step!, { item: 0, absent_at: null, made: null }),
    );
    await expectUntouched(id, byHand());
  });
});

it('gives no template and no login to an account that is not as it was made', async () => {
  jellyfin('set_policy', { kind: 'status', status: 403 });
  const id = work.make(MAKER, 1);
  await work.settle();
  const [account] = inJellyfin(MAKER);
  const { accounts } = work.world.jellyfin.state;
  const codeAfter = async (change: () => void) => {
    change();
    await tryAgain(id);
    return work.work(id).code;
  };
  expect(await codeAfter(() => accounts.delete(account!.id))).toBe('account_missing');
  accounts.set(account!.id, account!);
  expect(await codeAfter(() => (account!.name = 'somebody else'))).toBe('changed');
  account!.name = MAKER;
  expect(await codeAfter(() => (account!.policy.IsDisabled = true))).toBe('changed');
  account!.policy.IsDisabled = false;
  expect(await codeAfter(() => (account!.policy.IsAdministrator = true))).toBe('protected_account');
  account!.policy.IsAdministrator = false;
  const unlink = () =>
    work.records.change((change) => change.unlinkAccount(work.account(MAKER)!.id));
  expect(await codeAfter(unlink)).toBe('changed');
  expect(work.arrived('make_account')).toBe(1);
  expect(work.arrived('set_policy')).toBe(1);
  expect(work.login(MAKER)).toBe('held');
  expect(work.delivered(MAKER)).toEqual([]);
});

// --- automatic work ------------------------------------------------------------------------------

describe('automatic work', () => {
  const HAND = 'new_hand';
  const make_switch = (on_since: string | null) =>
    work.records.change((change) =>
      change.saveSetting('switches', {
        ...change.setting('switches'),
        make: { on_since, ever_on: true },
      }),
    );
  const switchOff = () => make_switch(null);
  /** Turned off and on again: they began to pay before it was on. */
  const switchOffAndOn = () => make_switch(new Date(work.now() + 1_000).toISOString());

  /** Somebody who begins to pay while switch 1 is on. */
  function begins(...slots: Slot[]) {
    const { sloop, brigantine, verified, tos } = work.world.discord.roles;
    make_switch(new Date(work.now() - 1_000).toISOString());
    const paid = [slots.length > 1 ? brigantine : sloop, verified, tos];
    work.world.discord.gateway.join(HAND, paid, { silent: true });
    work.read('discord');
    const person = work.person(HAND);
    return work.create({
      person_id: person.id,
      kind: 'make',
      asked: { accounts: slots.map((slot) => ({ slot, typed_name: null })) },
      by: 'automatic',
      occasion: person.qualifies_changed_at!,
      held: false,
    });
  }

  it('makes the accounts of the plan after reading both lists', async () => {
    const id = begins(1, 2);
    await work.settle();
    expect(work.work(id)).toMatchObject({ state: 'done', code: null });
    expect(work.delivered(HAND)).toEqual([HAND, `${HAND}_2`]);
    const calls = work.world.calls.map(({ service, call }) => `${service} ${call}`);
    expect(calls).toContain('emby accounts');
    expect(calls.indexOf('emby accounts')).toBeLessThan(calls.indexOf('jellyfin make_account'));
  });

  const gone: [string, string, () => void][] = [
    ['matching_open', 'an account is unanswered', () => (work.unanswered = 2)],
    [
      'left_alone',
      'the owner left it',
      () =>
        work.records.change((change) =>
          change.saveAnswer({
            person_id: work.person(HAND).id,
            question: 'accounts_owed',
            fact: '1',
            at: new Date().toISOString(),
          }),
        ),
    ],
    ['changed', 'the switch was turned off', switchOff],
    ['changed', 'the switch was turned off and on again', switchOffAndOn],
    [
      'changed',
      'they lost the role since the reading',
      () => work.world.discord.gateway.update(work.person(HAND).discord_id!, [], true),
    ],
    ['changed', 'they got an account meanwhile', () => work.link('emby', 'Aunt Rosalind', HAND)],
  ];
  const expectPassedOver = (id: number, code: string) => {
    expect(work.work(id as never)).toMatchObject({ state: 'done', code });
    expect(work.arrived('make_account')).toBe(0);
    expect(work.steps(id as never)).toEqual([]);
    expect(work.history(HAND)).toEqual(['work_ended']);
  };
  it.each(gone)('is passed over as %s when %s', async (code, _, change) => {
    const id = begins(1);
    change();
    await work.settle();
    expectPassedOver(id, code);
  });
  it.each(gone)('is passed over as %s when, during the last read, %s', async (code, _, change) => {
    // The work is running then, so nobody else ends it. Only the engine can still see it.
    work.world.inject({
      service: 'discord',
      call: 'member',
      skip: 1,
      fault: { kind: 'meanwhile', when: 'before', do: change },
    });
    const id = begins(1);
    await work.settle();
    expectPassedOver(id, code);
  });

  it('finishes the account it made when the switch is turned off, and makes no other', async () => {
    jellyfin('make_account', { kind: 'meanwhile', when: 'after', do: switchOff });
    const id = begins(1, 2);
    await work.settle();
    expect(work.steps(id)).toEqual(MADE);
    // It has sent something, so it cannot be passed over.
    expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'changed' });
    expect(work.delivered(HAND)).toEqual([HAND]);
  });

  it('for an earlier occasion is passed over: they left and came back', async () => {
    const id = begins(1);
    const { members } = work.world.discord.gateway;
    const member = members.get(work.person(HAND).discord_id!)!;
    const pause = () => new Promise((resolve) => setTimeout(resolve, 5));
    members.delete(member.id);
    await pause();
    work.read('discord');
    members.set(member.id, member);
    await pause();
    work.read('discord');
    const { qualifies, qualifies_changed_at } = work.person(HAND);
    expect(qualifies).toBe(true);
    expect(qualifies_changed_at).not.toBe(work.work(id).occasion);
    await work.settle();
    expectPassedOver(id, 'changed');
  });

  it('waits for Emby, and says so, when Emby fails while the names are compared', async () => {
    const reads = work.world.inject({
      service: 'emby',
      call: 'accounts',
      skip: 1, // The reading at the start.
      times: Infinity,
      fault: { kind: 'status', status: 503 },
    });
    const id = begins(1);
    await work.settle();
    expect(reads.hits).toBeGreaterThan(0);
    expect(work.work(id)).toMatchObject({ state: 'waiting', waits_for: 'emby' });
  });

  it('stops and asks when a name is taken on Emby, and never invents one', async () => {
    const id = begins(1, 2);
    work.world.emby.state.add({ name: 'New_Hand_2' });
    await work.settle();
    expect(work.work(id)).toMatchObject({
      state: 'stopped',
      code: 'name_taken',
      facts: { stopped: { facts: { slot: 2, name: `${HAND}_2`, server: 'emby' } } },
    });
    expect(work.arrived('make_account')).toBe(0);
    // The owner may: from here on the work is his.
    expect(await tryAgain(id)).toMatchObject({ ok: true, value: { by: 'owner' } });
    expect(work.delivered(HAND)).toEqual([HAND, `${HAND}_2`]);
  });

  it('waits for a server that cannot be read, and then stops', async () => {
    await work.world.emby.stop();
    const id = begins(1);
    await work.settle();
    expect(work.work(id)).toMatchObject({ state: 'waiting', waits_for: 'emby' });
    await work.later(61 * MINUTE);
    expect(work.work(id)).toMatchObject({
      state: 'stopped',
      code: 'media_offline',
      facts: { stopped: { facts: { server: 'emby' } } },
    });
    expect(work.arrived('make_account')).toBe(0);
    await work.world.emby.start();
  });

  it('that the owner stopped is never opened again', async () => {
    const id = begins(1);
    expect(work.engine.stop(id)).toMatchObject({ ok: true });
    expect(await tryAgain(id)).toMatchObject({ refusal: { code: 'changed' } });
    await work.settle();
    expect(work.work(id).code).toBe('stopped_by_owner');
    expect(work.arrived('make_account')).toBe(0);
  });
});
