/**
 * End Emby in the test world (D): its check, turning the account off, the message, the wait for the
 * next Emby file, and the last copy.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkId } from '../server/http/answers.js';
import { pairCopied } from '../server/people/facts.js';
import { lastCopyRunsOutAt } from '../server/work/move.js';
import { HOUR, startMove, type MoveWorld } from './fixtures/move.js';
import { MINUTE } from './fixtures/work.js';
import type { Fault, WorldCall } from './fixtures/world.js';

const NAME = 'juniper';
const NEW = 'The ivory anchor 9'; // Watched on Emby after the first copy.
const ENDED = ['turn_off done', 'send_emby_off done', 'copy done'];

let m: MoveWorld;
let again: WorldCall['call'][];
/** Somebody whose Emby account was copied, and who can sign in to Jellyfin. */
async function start(options?: Parameters<typeof startMove>[0]) {
  m = await startMove(options);
  m.linkBoth(NAME);
  m.files.night();
}
beforeEach(async () => {
  again = [];
  await start();
});
afterEach(() => m.work.close({ again }));

async function copied(name = NAME): Promise<void> {
  const id = m.copy(name, [name, name]);
  await m.work.settle();
  expect(m.work.work(id).state).toBe('done');
}
/** Up to the wait for the next file. */
async function waiting(): Promise<WorkId> {
  await copied();
  const id = m.endEmby(NAME, [NAME, NAME]);
  await m.work.settle();
  expect(m.work.work(id)).toMatchObject({ state: 'waiting', waits_for: 'next_emby_file' });
  return id;
}
/** The next night, some hours later. */
async function nextNight(options?: Parameters<MoveWorld['files']['night']>[0]): Promise<void> {
  await m.work.later(6 * HOUR);
  m.files.night(options);
  await m.work.settle();
}
const marks = () => m.writes('set_marks').length;
const isOff = (name = NAME) => m.emby(name).policy.IsDisabled;
const lineOf = (code: string) =>
  m.work.records
    .history({ before: null, person_id: null, find: null, limit: 100 })
    .filter((line) => line.code === code);
const counts = (name = NAME) => {
  const [from, to] = [m.record('emby', name), m.record('jellyfin', name)];
  if (from.server !== 'emby' || to.server !== 'jellyfin') throw new Error('The wrong servers.');
  return pairCopied(from, to).counts;
};
function expectEnded(): void {
  expect(isOff()).toBe(true);
  expect(m.marked(NAME)).toContain(NEW);
  expect(m.writes('set_policy')).toHaveLength(1);
  expect(counts()).toBe(true);
}

describe('End Emby', () => {
  it('into another Jellyfin account replaces nothing: each has its last copy', async () => {
    const OTHER = 'juniper_two';
    m.work.keep(NAME, 'free');
    m.work.world.jellyfin.state.add({ name: OTHER });
    m.work.read('jellyfin');
    m.work.link('jellyfin', OTHER, NAME, 2);
    await copied();
    const first = m.endEmby(NAME, [NAME, NAME]);
    await m.work.settle();
    const copy = m.copy(NAME, [NAME, OTHER]);
    await m.work.settle();
    expect(m.work.work(copy).state).toBe('done');
    const second = m.endEmby(NAME, [NAME, OTHER]);
    await m.work.settle();
    expect([first, second].map((id) => m.work.work(id).state)).toEqual(['waiting', 'waiting']);
    m.watch(NAME, NEW);
    await nextNight();
    expect([first, second].map((id) => m.work.work(id).state)).toEqual(['done', 'done']);
    expect(m.marked(NAME)).toContain(NEW);
    expect(m.marked(OTHER)).toContain(NEW);
  });

  it('turns the account off, tells the person, waits, and copies one last time', async () => {
    await copied();
    const before = marks();
    const jellyfin = structuredClone(m.jellyfin(NAME).policy);
    const id = m.endEmby(NAME, [NAME, NAME]);
    await m.work.settle();
    expect(m.work.steps(id)).toEqual(ENDED.slice(0, 2));
    expect(m.work.work(id)).toMatchObject({ state: 'waiting', waits_for: 'next_emby_file' });
    expect(isOff()).toBe(true);
    expect(m.record('emby', NAME)).toMatchObject({ is_on: false, off_by: 'emby_ended' });
    expect(marks()).toBe(before);
    // One message, about the Jellyfin account, and nothing else was changed on Jellyfin.
    expect(m.work.delivered(NAME)).toHaveLength(1);
    expect(m.jellyfin(NAME).policy).toEqual(jellyfin);
    m.watch(NAME, NEW); // Known to Emby, and not yet in a file.
    await nextNight();
    expect(m.work.steps(id)).toEqual(ENDED);
    expect(m.work.work(id).state).toBe('done');
    expectEnded();
    expect(m.work.history(NAME)).toEqual([
      'history_copied',
      'account_turned_off',
      'emby_off_message',
      'history_copied',
    ]);
    // On Emby this one account was written to, once.
    expect(m.writes().filter(({ service }) => service === 'emby')).toMatchObject([
      { call: 'set_policy', target: m.emby(NAME).id },
    ]);
  });

  it('changes nothing of the account but that it is off', async () => {
    const before = structuredClone(m.emby(NAME).policy);
    await waiting();
    expect(m.emby(NAME).policy).toEqual({ ...before, IsDisabled: true });
    expect(m.emby(NAME).marks.size).toBeGreaterThan(0);
  });

  it('of an account that is off already writes nothing to Emby, and says who did it', async () => {
    await copied();
    m.emby(NAME).policy.IsDisabled = true;
    const id = m.endEmby(NAME, [NAME, NAME]);
    await m.work.settle();
    expect(m.work.steps(id)).toEqual(ENDED.slice(0, 2));
    expect(m.writes('set_policy')).toEqual([]);
    expect(m.record('emby', NAME).off_by).not.toBe('emby_ended');
    m.watch(NAME, NEW);
    await nextNight();
    expect(m.work.work(id).state).toBe('done');
    expect(m.marked(NAME)).toContain(NEW);
  });

  it('is refused as busy to a second tap, and a later one replaces the one that waits', async () => {
    await copied();
    const id = m.endEmby(NAME, [NAME, NAME]);
    expect(() => m.endEmby(NAME, [NAME, NAME])).toThrow('busy');
    await m.work.settle();
    const second = m.endEmby(NAME, [NAME, NAME]);
    await m.work.settle();
    expect(m.writes('set_policy')).toHaveLength(1);
    // The later one has the wait, and the earlier one is over.
    expect(m.work.work(id)).toMatchObject({ state: 'stopped', code: 'stopped_by_owner' });
    m.watch(NAME, NEW);
    await nextNight();
    expect(m.work.work(second).state).toBe('done');
    expectEnded();
    expect(lineOf('history_copied')).toHaveLength(2);
    again = ['send_message']; // It is another End Emby, asked for after the first one had ended.
  });
});

describe('the check of End Emby', () => {
  const pair = () => ({ emby: m.id('emby', NAME), jellyfin: m.id('jellyfin', NAME) });
  const file = { reason: 'file_too_old' };
  /** [what is wrong, how, the code, its facts] */
  const cases: [string, () => void | Promise<void>, string, () => object][] = [
    [
      'nothing was copied yet',
      () => {
        m.work.records.change((change) => change.unlinkAccount(m.id('jellyfin', NAME)));
        m.work.world.jellyfin.state.add({ name: 'juniper_two' });
        m.work.read('jellyfin');
        m.work.link('jellyfin', 'juniper_two', NAME);
        m.jellyfin(NAME).name = 'juniper_old';
        m.jellyfin('juniper_two').name = NAME;
        m.work.read('jellyfin');
      },
      'jellyfin_not_ready',
      () => ({ pair: pair(), reason: 'not_copied' }),
    ],
    [
      'the last copy was not clean',
      async () => {
        m.watch(NAME, NEW);
        m.files.night();
        m.fault('jellyfin', 'set_marks', { kind: 'status', status: 403 });
        m.copy(NAME, [NAME, NAME]);
        await m.work.settle();
      },
      'jellyfin_not_ready',
      () => ({ pair: pair(), reason: 'not_copied' }),
    ],
    [
      'the Jellyfin account is off',
      () => void (m.jellyfin(NAME).policy.IsDisabled = true),
      'jellyfin_not_ready',
      () => ({ pair: pair(), reason: 'jellyfin_off' }),
    ],
    [
      'the Emby account is somebody else’s',
      () =>
        m.work.records.change((change) => {
          change.unlinkAccount(m.id('emby', NAME));
          change.linkAccount(m.id('emby', NAME), m.work.person('fenwick').id, 1);
        }),
      'not_linked',
      () => ({ account: null }),
    ],
    [
      'the Jellyfin account is gone',
      () => void m.work.world.jellyfin.state.accounts.delete(m.jellyfin(NAME).id),
      'account_missing',
      () => ({ account: { server: 'jellyfin', name: NAME } }),
    ],
    [
      'the Emby account is an administrator',
      () => void (m.emby(NAME).policy.IsAdministrator = true),
      'protected_account',
      () => ({ account: { name: NAME } }),
    ],
    [
      'the Emby file is old',
      () => m.files.spoil('history', 'file_too_old'),
      'history_not_ready',
      () => file,
    ],
    [
      'the Jellyfin file is old',
      () => m.files.spoil('items', 'file_too_old'),
      'items_not_ready',
      () => file,
    ],
    [
      'the account is not in the Emby file',
      () => m.files.night({ leave_out: [NAME] }),
      'history_not_ready',
      () => ({ reason: 'account_not_in_file' }),
    ],
    [
      'Jellyfin cannot change single marks',
      () => void (m.work.world.jellyfin.state.safe_marks = false),
      'marks_not_safe',
      () => ({ copy: null }),
    ],
  ];

  it.each(cases)('refuses it when %s', async (_, happens, code, facts) => {
    await copied();
    await happens();
    const id = m.endEmby(NAME, [NAME, NAME]);
    await m.work.settle();
    expect(m.work.work(id)).toMatchObject({ state: 'stopped', code });
    expect(m.stopped(id)).toMatchObject({ facts: facts() });
    expect(isOff()).toBe(false);
    expect(m.writes('set_policy', 'send_message')).toEqual([]);
  });

  it('refuses it for a Jellyfin account that is the template', async () => {
    await copied();
    m.work.records.change((change) =>
      change.saveSetting('jellyfin', {
        ...change.setting('jellyfin'),
        template_id: m.jellyfin(NAME).id as never,
      }),
    );
    // No reading has marked it yet.
    expect(m.record('jellyfin', NAME).protected).toBe(false);
    const template = m.endEmby(NAME, [NAME, NAME]);
    await m.work.settle();
    expect(m.stopped(template)).toMatchObject({
      code: 'protected_account',
      facts: { account: { server: 'jellyfin', name: NAME } },
    });
    expect(isOff()).toBe(false);
  });

  it('refuses it for a new account whose template is still to come', async () => {
    // The account is made, and its template is refused. A copy by hand is possible all the same.
    m.work.link('emby', 'bramble', 'bramble');
    m.files.night();
    m.fault('jellyfin', 'set_policy', { kind: 'status', status: 403 });
    const move = m.move('bramble', ['bramble', 1]);
    await m.work.settle();
    expect(m.work.work(move)).toMatchObject({ state: 'stopped', code: 'media_refused' });
    await copied('bramble');
    const id = m.endEmby('bramble', ['bramble', 'bramble']);
    await m.work.settle();
    expect(m.stopped(id)).toMatchObject({
      code: 'jellyfin_not_ready',
      facts: { reason: 'not_set_up' },
    });
    expect(isOff('bramble')).toBe(false);
  });

  it('refuses it when the last copy matched nothing', async () => {
    const { titles } = m.work.world.jellyfin.state;
    for (const title of titles)
      Object.assign(title, { ProviderIds: { Tmdb: `other ${title.Id}` }, Path: `/x/${title.Id}` });
    m.files.night();
    const copy = m.copy(NAME, [NAME, NAME]);
    await m.work.settle();
    expect(m.work.work(copy).code).toBe('nothing_copied');
    const id = m.endEmby(NAME, [NAME, NAME]);
    await m.work.settle();
    expect(m.stopped(id)).toMatchObject({
      code: 'jellyfin_not_ready',
      facts: { reason: 'nothing_copied' },
    });
    expect(isOff()).toBe(false);
  });

  it('refuses it when a second copy was killed and its result is not known', async () => {
    await copied();
    m.watch(NAME, NEW);
    m.files.night();
    const held = m.fault('jellyfin', 'set_marks', { kind: 'hold' });
    const copy = m.copy(NAME, [NAME, NAME]);
    m.work.engine.run();
    await held.met;
    const killed = m.work.kill();
    held.release();
    await killed;
    const down = m.fault('jellyfin', 'marks', { kind: 'status', status: 503 }, { times: Infinity });
    await m.work.start();
    await m.work.settle();
    expect(m.record('jellyfin', NAME)).toMatchObject({ copy_facts: { end: 'result_unknown' } });
    m.leave(copy);
    down.remove();
    const id = m.endEmby(NAME, [NAME, NAME]);
    await m.work.settle();
    expect(m.stopped(id)).toMatchObject({
      code: 'jellyfin_not_ready',
      facts: { reason: 'not_copied' },
    });
    expect(isOff()).toBe(false);
  });

  it('is asked again when a link goes away during the last read before the turn-off', async () => {
    await copied();
    const read = m.fault('emby', 'account', {
      kind: 'meanwhile',
      when: 'after',
      do: () => m.work.records.change((change) => change.unlinkAccount(m.id('emby', NAME))),
    });
    const id = m.endEmby(NAME, [NAME, NAME]);
    await m.work.settle();
    expect(read.hits).toBe(1);
    expect(m.work.work(id)).toMatchObject({ state: 'stopped', code: 'not_linked' });
    expect(m.writes('set_policy', 'send_message')).toEqual([]);
  });

  it('refuses it while the login of the new account is not delivered', async () => {
    m.work.link('emby', 'shut_door', 'shut_door');
    const move = m.move('shut_door', ['shut_door', 1]);
    await m.work.settle();
    expect(m.work.work(move).state).toBe('done');
    const id = m.endEmby('shut_door', ['shut_door', 'shut_door']);
    await m.work.settle();
    expect(m.stopped(id)).toMatchObject({
      code: 'jellyfin_not_ready',
      facts: { reason: 'login_undelivered' },
    });
    expect(isOff('shut_door')).toBe(false);
  });

  it('refuses it for another Emby behind the address, before and while it is checked', async () => {
    await copied();
    const real = m.work.world.emby.state.id;
    for (const when of ['before', 'while']) {
      const swap = () => void (m.work.world.emby.state.id = 'e'.repeat(32));
      if (when === 'before') swap();
      else m.files.meanwhile = swap;
      const id = m.endEmby(NAME, [NAME, NAME]);
      await m.work.settle();
      expect(m.work.work(id).code).toMatch(/wrong_server|history_not_ready/);
      m.work.world.emby.state.id = real;
    }
    expect(m.writes('set_policy')).toEqual([]);
  });

  it('refuses a household whose Jellyfin accounts are named the wrong way round', async () => {
    m.work.keep('fenwick', 'free');
    m.work.world.jellyfin.state.add({ name: 'fenwick_2' });
    m.work.read('jellyfin');
    m.linkBoth('fenwick', 'fenwick', 1);
    m.linkBoth('fenwick_2', 'fenwick', 2);
    m.files.night();
    m.copy('fenwick', ['fenwick', 'fenwick'], ['fenwick_2', 'fenwick_2']);
    await m.work.settle();
    const id = m.endEmby('fenwick', ['fenwick', 'fenwick_2'], ['fenwick_2', 'fenwick']);
    await m.work.settle();
    expect(m.stopped(id)).toMatchObject({
      code: 'jellyfin_not_ready',
      facts: { reason: 'not_copied' },
    });
    expect(m.writes('set_policy')).toEqual([]);
  });

  it('follows an account that was renamed, by its ID', async () => {
    await copied();
    m.emby(NAME).name = 'juniper_berry';
    const id = m.endEmby(NAME, [NAME, NAME]);
    await m.work.settle();
    expect(m.emby('juniper_berry').policy.IsDisabled).toBe(true);
    m.watch('juniper_berry', NEW);
    m.emby('juniper_berry').name = 'juniper_leaf'; // And once more during the wait.
    await nextNight();
    expect(m.work.work(id).state).toBe('done');
    expect(m.marked(NAME)).toContain(NEW);
  });
});

describe('a household', () => {
  const HOME = 'fenwick';
  async function household(): Promise<WorkId> {
    m.work.keep(HOME, 'free');
    m.work.world.jellyfin.state.add({ name: 'fenwick_2' });
    m.work.read('jellyfin');
    m.linkBoth('fenwick', HOME, 1);
    m.linkBoth('fenwick_2', HOME, 2);
    m.files.night();
    m.copy(HOME, ['fenwick', 'fenwick'], ['fenwick_2', 'fenwick_2']);
    await m.work.settle();
    return m.endEmby(HOME, ['fenwick', 'fenwick'], ['fenwick_2', 'fenwick_2']);
  }

  it('has all its accounts turned off before one wait and all copies', async () => {
    const id = await household();
    await m.work.settle();
    expect(m.work.steps(id)).toEqual([...ENDED.slice(0, 2), ...ENDED.slice(0, 2)]);
    expect(isOff('fenwick') && isOff('fenwick_2')).toBe(true);
    await nextNight();
    expect(m.work.work(id).state).toBe('done');
    expect(m.work.steps(id).filter((step) => step === 'copy done')).toHaveLength(2);
    expect(m.work.delivered(HOME)).toHaveLength(2);
  });

  const LAST = ['The jolly anchor 10', NEW] as const;
  const missing = () => [
    m.marked('fenwick').includes(LAST[0]) ? null : 'fenwick',
    m.marked('fenwick_2').includes(LAST[1]) ? null : 'fenwick_2',
  ];
  /** On their last day each account watches a title that is not in the file of the copy. */
  function lastDay(): void {
    for (const name of ['fenwick', 'fenwick_2'])
      for (const title of LAST) {
        const { state } = m.work.world.emby;
        const { Id } = state.titles.find(({ Name }) => Name === title)!;
        state.get(name).marks.delete(Id);
      }
    m.watch('fenwick', LAST[0]);
    m.watch('fenwick_2', LAST[1]);
  }
  const of = (...names: string[]) =>
    m.endEmby(HOME, ...names.map((name): [string, string] => [name, name]));
  const states = (...ids: WorkId[]) => ids.map((id) => m.work.work(id).state);

  it('has the last copies of all accounts, although End Emby is asked again for one', async () => {
    const first = await household();
    await m.work.settle();
    lastDay();
    const second = of('fenwick');
    await m.work.settle();
    expect(states(first, second)).toEqual(['waiting', 'waiting']);
    await nextNight();
    expect(states(first, second)).toEqual(['done', 'done']);
    expect(missing()).toEqual([null, null]);
    again = ['send_message']; // Once for each End Emby that the owner asked for.
  });

  it('has them too when one account was turned on again in Emby meanwhile', async () => {
    const first = await household();
    await m.work.settle();
    lastDay();
    m.emby('fenwick').policy.IsDisabled = false;
    const second = of('fenwick');
    await m.work.settle();
    expect(isOff('fenwick')).toBe(true);
    await nextNight();
    expect(states(first, second)).toEqual(['done', 'done']);
    expect(missing()).toEqual([null, null]);
    again = ['set_policy', 'send_message'];
  });

  it('can end one account after the other', async () => {
    const both = await household();
    m.work.engine.stop(both);
    const ids = [of('fenwick')];
    await m.work.settle();
    ids.push(of('fenwick_2'));
    await m.work.settle();
    expect(states(...ids)).toEqual(['waiting', 'waiting']);
    lastDay();
    await nextNight();
    expect(states(...ids)).toEqual(['done', 'done']);
    expect(missing()).toEqual([null, null]);
  });

  it('has an earlier End Emby replaced by one that names every pair of it', async () => {
    const both = await household();
    m.work.engine.stop(both);
    const first = of('fenwick');
    await m.work.settle();
    const second = of('fenwick_2', 'fenwick');
    await m.work.settle();
    expect(m.work.work(first)).toMatchObject({ state: 'stopped', code: 'stopped_by_owner' });
    lastDay();
    await nextNight();
    expect(states(second)).toEqual(['done']);
    expect(missing()).toEqual([null, null]);
    again = ['send_message'];
  });

  describe('whose earlier End Emby is part of a new one that stops before it', () => {
    /** The first waits for one account. The new one turns off the other, and then this happens. */
    async function stoppedBetween(happens: () => void): Promise<[WorkId, WorkId]> {
      const both = await household();
      m.work.engine.stop(both);
      const first = of('fenwick');
      await m.work.settle();
      lastDay();
      m.fault('emby', 'set_policy', { kind: 'meanwhile', when: 'after', do: happens });
      const second = of('fenwick_2', 'fenwick');
      await m.work.settle();
      expect(isOff('fenwick_2')).toBe(true);
      return [first, second];
    }

    it('because Emby does not answer: the earlier one has its last copy', async () => {
      let down: { remove(): void } | null = null;
      const [first, second] = await stoppedBetween(() => {
        const fault = { kind: 'status', status: 503 } as const;
        down = m.fault('emby', 'accounts', fault, { times: Infinity });
      });
      for (let n = 0; n < 8; n++) await m.work.later(10 * MINUTE);
      expect(m.work.work(second)).toMatchObject({ state: 'stopped', code: 'media_offline' });
      expect(states(first)).toEqual(['waiting']);
      down!.remove();
      await nextNight();
      expect(states(first)).toEqual(['done']);
      expect(m.marked('fenwick')).toContain(LAST[0]);
    });

    it('because its Jellyfin account is off: the earlier one has its last copy', async () => {
      const [first, second] = await stoppedBetween(
        () => void (m.jellyfin('fenwick').policy.IsDisabled = true),
      );
      expect(m.work.work(second)).toMatchObject({ state: 'stopped', code: 'jellyfin_not_ready' });
      expect(states(first)).toEqual(['waiting']);
      await nextNight();
      expect(states(first)).toEqual(['done']);
      expect(m.marked('fenwick')).toContain(LAST[0]);
    });
  });

  it('whose second last copy stopped has it after "Try again", from a file of today', async () => {
    const id = await household();
    await m.work.settle();
    lastDay();
    // The second account is an administrator when its turn comes.
    m.hooks.copied = () => {
      m.hooks.copied = null;
      m.jellyfin('fenwick_2').policy.IsAdministrator = true;
    };
    await nextNight();
    expect(m.work.work(id)).toMatchObject({ state: 'stopped', code: 'protected_account' });
    expect(missing()).toEqual([null, 'fenwick_2']);
    m.jellyfin('fenwick_2').policy.IsAdministrator = false;
    m.work.read('jellyfin'); // The regular reading.
    await m.work.later(60 * HOUR);
    // Still the conditions of "the next file": one that was known when they went off is none.
    const { known } = m.work.work(id).facts.next_file!;
    m.files.night({ fingerprint: known.at(-1)! });
    await m.tryAgain(id);
    expect(m.work.work(id)).toMatchObject({ state: 'waiting', waits_for: 'next_emby_file' });
    expect(missing()).toEqual([null, 'fenwick_2']);
    m.files.night();
    await m.work.settle();
    expect(m.work.work(id).state).toBe('done');
    expect(missing()).toEqual([null, null]);
  });

  it('waits anew from the last account that goes off', async () => {
    const id = await household();
    m.fault('emby', 'set_policy', { kind: 'status', status: 403 }, { skip: 1 });
    await m.work.settle();
    expect([isOff('fenwick'), isOff('fenwick_2')]).toEqual([true, false]);
    await m.work.later(12 * HOUR);
    m.files.night(); // Between the two.
    await m.work.later(12 * HOUR);
    lastDay();
    await m.tryAgain(id);
    expect(isOff('fenwick_2')).toBe(true);
    expect(m.work.work(id)).toMatchObject({ state: 'waiting', waits_for: 'next_emby_file' });
    await m.work.settle();
    expect(m.work.steps(id)).not.toContain('copy done');
    await nextNight();
    expect(m.work.work(id).state).toBe('done');
    expect(missing()).toEqual([null, null]);
  });

  it('of which one account is refused goes on with it after "Try again"', async () => {
    const id = await household();
    const refused = m.fault('emby', 'set_policy', { kind: 'status', status: 403 });
    await m.work.settle();
    expect(refused.hits).toBe(1);
    expect(m.work.work(id)).toMatchObject({ state: 'stopped', code: 'media_refused' });
    expect(isOff('fenwick')).toBe(false);
    expect(isOff('fenwick_2')).toBe(true);
    await m.tryAgain(id);
    expect(isOff('fenwick')).toBe(true);
    await nextNight();
    expect(m.work.work(id).state).toBe('done');
  });
});

describe('the next Emby file', () => {
  const stays = (id: WorkId) => {
    expect(m.work.work(id)).toMatchObject({ state: 'waiting', waits_for: 'next_emby_file' });
    expect(m.work.steps(id)).toEqual(ENDED.slice(0, 2));
  };

  it('is waited for across a restart, by a person who is not busy', async () => {
    const id = await waiting();
    await m.work.restart();
    await m.work.later(5 * HOUR);
    stays(id);
    // They can have other work meanwhile, and it does not replace this one.
    await copied();
    stays(id);
    m.watch(NAME, NEW);
    await nextNight();
    expect(m.work.work(id).state).toBe('done');
    expectEnded();
  });

  it('is never one that was known at the turn-off, whatever its time says', async () => {
    await copied();
    const known = m.files.known().at(-1)!;
    const id = m.endEmby(NAME, [NAME, NAME]);
    await m.work.settle();
    const before = marks();
    m.watch(NAME, NEW);
    await m.work.later(6 * HOUR);
    // The very same file, read again and said to be new.
    m.files.night({ fingerprint: known });
    await m.work.settle();
    stays(id);
    // Also when the work is looked at because another file came in between.
    m.files.night();
    m.files.night({ fingerprint: known });
    await m.work.settle();
    stays(id);
    expect(marks()).toBe(before);
    m.files.night();
    await m.work.settle();
    expect(m.work.work(id).state).toBe('done');
    expectEnded();
  });

  it.each([
    ['made', { made_at: -HOUR, import_began_at: HOUR }],
    ['taken in', { import_began_at: -HOUR }],
  ])('is never one that was %s before the turn-off', async (_, times) => {
    const id = await waiting();
    const off = Date.parse(m.work.work(id).facts.next_file!.turned_off_at);
    const at = Object.fromEntries(Object.entries(times).map(([key, by]) => [key, off + by]));
    await nextNight(at);
    stays(id);
    await nextNight();
    expect(m.work.work(id).state).toBe('done');
  });

  it('is not used alone: with no usable Jellyfin file the work waits for the next night', async () => {
    const id = await waiting();
    await m.work.later(6 * HOUR);
    m.files.night();
    m.files.spoil('items', 'file_unreadable');
    await m.work.settle();
    stays(id);
    await nextNight();
    expect(m.work.work(id).state).toBe('done');
  });

  it('that does not come within 72 hours stops the work, and is used after "Try again"', async () => {
    const id = await waiting();
    const until = lastCopyRunsOutAt(m.work.records.view().work)!;
    const off = m.work.work(id).facts.next_file!.turned_off_at;
    expect(Date.parse(until) - Date.parse(off)).toBe(72 * HOUR);
    await m.work.later(71 * HOUR);
    stays(id);
    await m.work.later(2 * HOUR);
    expect(m.stopped(id)).toMatchObject({
      code: 'history_not_ready',
      facts: { reason: 'file_too_old' },
    });
    expect(lastCopyRunsOutAt(m.work.records.view().work)).toBeNull();
    expect(isOff()).toBe(true);
    // Too early, and then with the file.
    await m.tryAgain(id);
    expect(m.work.work(id)).toMatchObject({ state: 'stopped', code: 'history_not_ready' });
    m.watch(NAME, NEW);
    m.files.night();
    await m.tryAgain(id);
    expect(m.work.work(id).state).toBe('done');
    expectEnded();
    expect(m.work.delivered(NAME)).toHaveLength(1);
  });

  it('says after 72 hours that it is the Jellyfin file which is missing', async () => {
    const id = await waiting();
    await m.work.later(70 * HOUR);
    m.files.night();
    m.files.spoil('items', 'helper_missing');
    await m.work.later(3 * HOUR);
    expect(m.stopped(id)).toMatchObject({
      code: 'items_not_ready',
      facts: { reason: 'helper_missing' },
    });
  });
});

describe('the last copy', () => {
  it('also goes into an account that was turned off meanwhile', async () => {
    const id = await waiting();
    m.jellyfin(NAME).policy.IsDisabled = true;
    m.watch(NAME, NEW);
    await nextNight();
    expect(m.work.work(id).state).toBe('done');
    expectEnded();
    expect(m.jellyfin(NAME).policy.IsDisabled).toBe(true); // It is not turned on for that.
  });

  it('runs whatever became of the plan of this person', async () => {
    const id = await waiting();
    m.work.records.change((change) =>
      change.saveSetting('plans', { ...change.setting('plans'), plans: [] }),
    );
    m.watch(NAME, NEW);
    await nextNight();
    expect(m.work.work(id).state).toBe('done');
    expectEnded();
  });

  it('is not done when the account was unlinked during the wait', async () => {
    const id = await waiting();
    const before = marks();
    m.work.records.change((change) => change.unlinkAccount(m.id('jellyfin', NAME)));
    await nextNight();
    expect(m.work.work(id).state).toBe('stopped');
    expect(m.work.work(id).code).toMatch(/not_linked|changed|stopped_by_owner/);
    expect(marks()).toBe(before);
  });

  it('that is not clean does not end the work as done', async () => {
    const id = await waiting();
    m.watch(NAME, NEW);
    m.fault('jellyfin', 'set_marks', { kind: 'status', status: 403 });
    await nextNight();
    expect(m.work.work(id)).toMatchObject({ state: 'stopped', code: 'copy_incomplete' });
    expect(await m.tryAgain(id)).toMatchObject({ ok: false });
    // The way on is a new copy, and that is possible although Emby is off.
    await copied();
    expect(m.marked(NAME)).toContain(NEW);
  });

  it('closed in the middle is read at the next start, and never stopped by the owner', async () => {
    const id = await waiting();
    m.watch(NAME, NEW);
    await m.work.later(6 * HOUR);
    const held = m.fault('jellyfin', 'set_marks', { kind: 'hold' });
    m.files.night();
    m.work.engine.run();
    await held.met;
    const closed = m.work.stop();
    held.release();
    await closed;
    const before = marks();
    await m.work.start();
    for (let n = 0; n < 8; n++) await m.work.later(MINUTE);
    expect(m.work.work(id).code).not.toBe('stopped_by_owner');
    expect(['done', 'stopped']).toContain(m.work.work(id).state);
    expect(marks()).toBe(before);
    expect(m.writes('set_policy')).toHaveLength(1);
  });
});

// --- the message ---------------------------------------------------------------------------------

describe('the message', () => {
  const message = (fault: Fault, call: WorldCall['call'] = 'send_message') =>
    m.work.world.inject({ service: 'discord', call, fault });
  async function ends(id: WorkId): Promise<void> {
    m.watch(NAME, NEW);
    await nextNight();
    expect(m.work.work(id).state).toBe('done');
    expectEnded();
  }

  it('that Discord refuses changes nothing for the last copy', async () => {
    await copied();
    message({ kind: 'status', status: 403, body: { code: 50007, message: 'no' } });
    const id = m.endEmby(NAME, [NAME, NAME]);
    await m.work.settle();
    expect(m.work.steps(id)[1]).toBe('send_emby_off refused message_refused');
    expect(m.work.work(id)).toMatchObject({ state: 'waiting', code: null });
    expect(lineOf('emby_off_message')).toMatchObject([
      { facts: { state: 'refused', code: 'message_refused' } },
    ]);
    await ends(id);
  });

  it('whose answer is lost is never sent again, nor after a restart', async () => {
    await copied();
    message({ kind: 'lost' });
    const id = m.endEmby(NAME, [NAME, NAME]);
    await m.work.settle();
    expect(m.work.steps(id)[1]).toBe('send_emby_off unknown result_unknown');
    await m.work.restart();
    await m.work.later(MINUTE);
    expect(m.writes('send_message')).toHaveLength(1);
    await ends(id);
    expect(m.writes('send_message')).toHaveLength(1);
  });

  it('is not sent to somebody who left', async () => {
    await copied();
    m.work.world.discord.leave(NAME);
    const id = m.endEmby(NAME, [NAME, NAME]);
    await m.work.settle();
    expect(m.work.steps(id)[1]).toMatch(/^send_emby_off not_done/);
    expect(m.writes('send_message')).toEqual([]);
    await ends(id);
  });

  it('has no step for somebody who is not in Discord', async () => {
    const name = 'Aunt Rosalind';
    const { records } = m.work;
    m.work.world.jellyfin.state.add({ name });
    m.work.read('jellyfin');
    const { person } = records.change((change) => change.addPerson(name, null));
    records.change((change) => {
      change.setKeep(person, 'free');
      change.linkAccount(m.id('emby', name), person, 1);
      change.linkAccount(m.id('jellyfin', name), person, 1);
      change.setAccountSetUp(m.id('jellyfin', name), new Date().toISOString());
    });
    await copied(name);
    const id = m.endEmby(name, [name, name]);
    await m.work.settle();
    expect(m.work.steps(id)).toEqual(['turn_off done']);
    await nextNight();
    expect(m.work.steps(id)).toEqual(['turn_off done', 'copy done']);
    expect(m.work.work(id).state).toBe('done');
    expect(m.writes('send_message')).toEqual([]);
  });

  it('is given up after an hour without Discord, and the work goes on', async () => {
    await copied();
    const down = m.work.world.inject({
      service: 'discord',
      call: 'member',
      times: Infinity,
      fault: { kind: 'status', status: 500 },
    });
    const id = m.endEmby(NAME, [NAME, NAME]);
    await m.work.settle();
    expect(m.work.work(id)).toMatchObject({ state: 'waiting', waits_for: 'discord' });
    for (let n = 0; n < 8; n++) await m.work.later(10 * MINUTE);
    expect(m.work.steps(id)[1]).toMatch(/^send_emby_off not_done/);
    expect(m.work.work(id)).toMatchObject({ state: 'waiting', waits_for: 'next_emby_file' });
    down.remove();
    await ends(id);
    expect(m.writes('send_message')).toEqual([]);
  });

  /** What happens to the Jellyfin account between the turn-off and the message. */
  const afterTurnOff = (happens: () => void) =>
    m.fault('emby', 'set_policy', { kind: 'meanwhile', when: 'after', do: happens });

  it('does not name an account that is somebody else’s by now', async () => {
    await copied();
    const id = m.endEmby(NAME, [NAME, NAME]);
    let done = false;
    // Directly after the commit of the turn-off, so that this is all the message has to go by.
    const relink = () => {
      if (done || m.work.steps(id)[0] !== 'turn_off done') return;
      done = true;
      m.work.records.change((change) => {
        change.unlinkAccount(m.id('jellyfin', NAME));
        change.linkAccount(m.id('jellyfin', NAME), m.work.person('pepper_moth').id, 1);
      });
    };
    m.work.world.inject({
      service: 'jellyfin',
      call: 'account',
      times: Infinity,
      fault: { kind: 'meanwhile', when: 'before', do: relink },
    });
    await m.work.settle();
    expect(done).toBe(true);
    expect(m.work.steps(id)[1]).toBe('send_emby_off not_done changed');
    expect(m.writes('send_message')).toEqual([]);
  });

  it('does not name an account that is an administrator by now', async () => {
    await copied();
    afterTurnOff(() => void (m.jellyfin(NAME).policy.IsAdministrator = true));
    const id = m.endEmby(NAME, [NAME, NAME]);
    await m.work.settle();
    expect(m.work.steps(id)[1]).toBe('send_emby_off not_done protected_account');
    expect(m.writes('send_message')).toEqual([]);
  });

  it('is not sent to somebody whose plan role was taken away at that moment', async () => {
    await copied();
    const { discord } = m.work.world;
    afterTurnOff(() => discord.gateway.update(discord.id(NAME), []));
    const id = m.endEmby(NAME, [NAME, NAME]);
    await m.work.settle();
    expect(m.work.steps(id)[1]).toBe('send_emby_off not_done not_allowed_on');
    expect(m.writes('send_message')).toEqual([]);
    await ends(id);
  });

  it('is given up when its check fails in an unexpected way', async () => {
    await copied();
    const member = vi.spyOn(m.discord, 'readMember').mockRejectedValue(new Error('about somebody'));
    const id = m.endEmby(NAME, [NAME, NAME]);
    await m.work.settle();
    member.mockRestore();
    expect(m.work.steps(id)[1]).toBe('send_emby_off not_done unexpected');
    expect(m.work.work(id)).toMatchObject({ state: 'waiting', waits_for: 'next_emby_file' });
    expect(m.work.log.join()).not.toContain('about somebody');
    await ends(id);
    expect(m.writes('send_message')).toEqual([]);
  });

  it('does not name an account that is off by now', async () => {
    await copied();
    afterTurnOff(() => void (m.jellyfin(NAME).policy.IsDisabled = true));
    const id = m.endEmby(NAME, [NAME, NAME]);
    await m.work.settle();
    expect(m.work.steps(id)[1]).toBe('send_emby_off not_done jellyfin_not_ready');
    expect(m.writes('send_message')).toEqual([]);
    await ends(id);
  });
});

// --- turning the account off, crossed with what can come of it -----------------------------------

describe('turning the Emby account off', () => {
  it('that is refused stops the work: nobody is told, nothing is waited for', async () => {
    await copied();
    m.fault('emby', 'set_policy', { kind: 'status', status: 403 });
    const id = m.endEmby(NAME, [NAME, NAME]);
    await m.work.settle();
    expect(m.work.work(id)).toMatchObject({ state: 'stopped', code: 'media_refused' });
    expect(m.work.work(id).facts.next_file).toBeNull();
    expect(m.writes('send_message')).toEqual([]);
    await m.tryAgain(id);
    m.watch(NAME, NEW);
    await nextNight();
    expect(m.work.work(id).state).toBe('done');
  });

  it('whose answer is lost is settled by reading, also after a restart', async () => {
    await copied();
    m.fault('emby', 'set_policy', { kind: 'lost' });
    const id = m.endEmby(NAME, [NAME, NAME]);
    await m.work.settle();
    await m.work.restart();
    for (let n = 0; n < 8; n++) await m.work.later(MINUTE);
    expect(m.work.steps(id)).toEqual(ENDED.slice(0, 2));
    expect(m.record('emby', NAME)).toMatchObject({ is_on: false, off_by: 'emby_ended' });
    expect(m.writes('set_policy')).toHaveLength(1);
    m.watch(NAME, NEW);
    await nextNight();
    expect(m.work.work(id).state).toBe('done');
    expectEnded();
  });

  it('can be stopped by the owner before it is sent, and not after it', async () => {
    await copied();
    const first = m.endEmby(NAME, [NAME, NAME]);
    expect(m.work.engine.stop(first)).toMatchObject({ ok: true });
    await m.work.settle();
    expect(isOff()).toBe(false);
    const id = m.endEmby(NAME, [NAME, NAME]);
    await m.work.settle();
    const before = marks();
    // Emby is off by now, so "nothing was sent" is not true any more and it goes on (D).
    expect(m.work.engine.stop(id)).toMatchObject({ ok: false, refusal: { code: 'changed' } });
    await nextNight();
    expect(m.work.work(id).state).toBe('done');
    expect(marks()).toBe(before);
    expect(m.writes('set_policy')).toHaveLength(1);
    expect(m.work.delivered(NAME)).toHaveLength(1);
  });

  describe.each(['turn_off', 'send_emby_off', 'copy'] as const)('killed at %s', (action) => {
    it.each(['before', 'after'] as const)('%s it was sent, does nothing twice', async (when) => {
      await copied();
      const id = m.endEmby(NAME, [NAME, NAME]);
      if (when === 'before') {
        // The next copy that is opened is the last one.
        const held = m.work.stall(action, 'before');
        m.work.engine.run();
        if (action === 'copy') {
          await m.work.engine.idle();
          m.watch(NAME, NEW);
          await m.work.later(6 * HOUR);
          m.files.night();
          m.work.engine.run();
        }
        await held;
      } else {
        m.work.failAfter(action);
        await m.work.settle();
        if (action === 'copy') {
          m.watch(NAME, NEW);
          await nextNight();
        }
      }
      await m.work.restart();
      for (let n = 0; n < 8; n++) await m.work.later(MINUTE);
      const { state, code } = m.work.work(id);
      if (action === 'copy') {
        expect({ state, code }).toEqual(
          when === 'after'
            ? { state: 'done', code: null }
            : { state: 'stopped', code: 'copy_incomplete' },
        );
        expect(counts()).toBe(when === 'after');
        return;
      }
      if (action === 'turn_off' && when === 'before') {
        // Nothing arrived, which is certain after five minutes. The owner tries again.
        expect({ state, code }).toEqual({ state: 'stopped', code: 'no_effect' });
        await m.tryAgain(id);
      }
      const steps = m.work.steps(id);
      expect(steps.at(-2)).toBe('turn_off done');
      expect(steps.at(-1)).toBe(
        action === 'turn_off' ? 'send_emby_off done' : 'send_emby_off unknown result_unknown',
      );
      m.watch(NAME, NEW);
      await nextNight();
      expect(m.work.work(id).state).toBe('done');
      expectEnded();
    });
  });
});
