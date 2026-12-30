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

  it.each(['owner', 'plan'] as const)(
    'of one that the %s turned off tells the person',
    async (by) => {
      await copied();
      m.emby(NAME).policy.IsDisabled = true;
      const off = {
        is_on: false,
        off_by: by,
        off_at: new Date(m.work.now()).toISOString(),
      } as const;
      m.work.records.change((change) => change.setAccountOn(m.id('emby', NAME), off));
      m.endEmby(NAME, [NAME, NAME]);
      await m.work.settle();
      expect(m.writes('set_policy')).toEqual([]);
      expect(m.record('emby', NAME).off_by).toBe(by);
      expect(m.work.delivered(NAME)).toHaveLength(1);
    },
  );

  describe('of an account that another End Emby turned off', () => {
    /** An End Emby whose message does not arrive, because Discord is away for more than an hour. */
    async function untold(): Promise<void> {
      const away = m.work.world.inject({
        service: 'discord',
        call: 'member',
        fault: { kind: 'status', status: 503 },
        times: Infinity,
      });
      const id = m.endEmby(NAME, [NAME, NAME]);
      await m.work.settle();
      for (let n = 0; n < 8; n++) await m.work.later(10 * MINUTE);
      expect(m.work.steps(id)).toEqual(['turn_off done', 'send_emby_off not_done discord_offline']);
      away.remove();
    }

    it('tells the person if the other one could not', async () => {
      await copied();
      await untold();
      expect(m.work.delivered(NAME)).toHaveLength(0);
      const second = m.endEmby(NAME, [NAME, NAME]);
      await m.work.settle();
      expect(m.writes('set_policy')).toHaveLength(1);
      expect(m.work.steps(second)).toEqual(ENDED.slice(0, 2));
      expect(m.work.delivered(NAME)).toHaveLength(1);
    });

    it('does not tell again after a later one told in place of the one that could not', async () => {
      await copied();
      await untold();
      const second = m.endEmby(NAME, [NAME, NAME]);
      await m.work.settle();
      expect(m.work.steps(second)).toEqual(ENDED.slice(0, 2));
      expect(m.work.delivered(NAME)).toHaveLength(1);
      const third = m.endEmby(NAME, [NAME, NAME]);
      await m.work.settle();
      expect(m.work.steps(third)).toEqual(['turn_off done', 'send_emby_off not_done changed']);
      expect(m.work.delivered(NAME)).toHaveLength(1);
    });

    it('tells about one that went off for another reason after an End Emby had told', async () => {
      await waiting();
      expect(m.work.delivered(NAME)).toHaveLength(1);
      // Turned on again, and then off by hand: the last turn-off is not an End Emby's.
      const off = {
        is_on: false,
        off_by: 'owner',
        off_at: new Date(m.work.now()).toISOString(),
      } as const;
      m.work.records.change((change) => change.setAccountOn(m.id('emby', NAME), off));
      const second = m.endEmby(NAME, [NAME, NAME]);
      await m.work.settle();
      expect(m.writes('set_policy')).toHaveLength(1);
      expect(m.work.steps(second)).toEqual(ENDED.slice(0, 2));
      expect(m.work.delivered(NAME)).toHaveLength(2);
      again = ['send_message']; // One by each End Emby.
    });

    it('tells somebody else who has the accounts now, although the one before was told', async () => {
      await waiting();
      expect(m.work.delivered(NAME)).toHaveLength(1);
      m.work.keep('fenwick', 'free');
      m.work.records.change((change) => {
        for (const server of ['emby', 'jellyfin'] as const) {
          change.unlinkAccount(m.id(server, NAME));
          change.linkAccount(m.id(server, NAME), m.work.person('fenwick').id, 1);
        }
      });
      const second = m.endEmby('fenwick', [NAME, NAME]);
      await m.work.settle();
      expect(m.writes('set_policy')).toHaveLength(1);
      expect(m.work.steps(second)).toEqual(ENDED.slice(0, 2));
      expect(m.work.delivered('fenwick')).toHaveLength(1);
      expect(m.work.delivered(NAME)).toHaveLength(1);
    });

    it('tells the person again when the message is about another Jellyfin account', async () => {
      const other = 'kestrel_too';
      m.work.keep(NAME, 'free'); // So that a second slot is covered.
      m.work.world.jellyfin.state.add({ name: other });
      m.work.read('jellyfin');
      m.work.records.change((change) => {
        change.linkAccount(m.id('jellyfin', other), m.work.person(NAME).id, 2);
        change.setAccountSetUp(m.id('jellyfin', other), new Date().toISOString());
      });
      const copy = m.copy(NAME, [NAME, other]);
      await m.work.settle();
      expect(m.work.work(copy).state).toBe('done');
      await waiting();
      expect(m.work.delivered(NAME)).toHaveLength(1);
      const second = m.endEmby(NAME, [NAME, other]);
      await m.work.settle();
      expect(m.writes('set_policy')).toHaveLength(1);
      expect(m.work.steps(second)).toEqual(ENDED.slice(0, 2));
      expect(m.work.delivered(NAME)).toHaveLength(2);
    });

    it('does not tell the person again, however often it is asked for', async () => {
      await waiting();
      for (let n = 0; n < 2; n++) {
        const id = m.endEmby(NAME, [NAME, NAME]);
        await m.work.settle();
        expect(m.work.steps(id)).toEqual(['turn_off done', 'send_emby_off not_done changed']);
      }
      expect(m.work.delivered(NAME)).toHaveLength(1);
    });

    it('goes by the last of them, and not by an earlier one that told the person', async () => {
      await waiting();
      expect(m.work.delivered(NAME)).toHaveLength(1);
      m.emby(NAME).policy.IsDisabled = false;
      m.work.read('emby');
      await untold();
      expect(m.writes('set_policy')).toHaveLength(2);
      const third = m.endEmby(NAME, [NAME, NAME]);
      await m.work.settle();
      expect(m.writes('set_policy')).toHaveLength(2);
      expect(m.work.steps(third)).toEqual(ENDED.slice(0, 2));
      expect(m.work.delivered(NAME)).toHaveLength(2);
      again = ['set_policy', 'send_message']; // One for each time that it went off.
    });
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
    expect(m.work.delivered(NAME)).toHaveLength(1); // By the one that turned it off.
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
    expect(m.work.delivered(HOME)).toHaveLength(2); // Once for each account.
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
    expect(m.work.delivered(HOME)).toHaveLength(2); // Once for each account.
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

// --- a result that is read after newer work has switched the account ------------------------------

describe('a turn-off whose result is read after newer work has switched the account', () => {
  /**
   * What the work of 2.6 leaves behind, whose rules are not in this table: work that turned the
   * Emby account on or off. `sent` false: it found the account so already.
   */
  async function switched(on: boolean, sent = true): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 5)); // Later than all that is there.
    const { records } = m.work;
    const account = m.record('emby', NAME);
    if (account.server !== 'emby') throw new Error('The wrong server.');
    const target = {
      server: 'emby',
      server_id: account.server_id,
      account_id: account.account_id,
      name: NAME,
    } as const;
    const action = on ? 'turn_on' : 'turn_off';
    m.emby(NAME).policy.IsDisabled = !on;
    const asked = { accounts: [account.id], because: 'owner' } as const;
    const base = { person_id: m.work.person(NAME).id, by: 'owner' } as const;
    const request_id = `request-${Math.random()}`;
    records.change((change) => {
      const created = change.createWork(
        on
          ? { ...base, kind: 'turn_on', asked: { accounts: asked.accounts }, request_id }
          : { ...base, kind: 'turn_off', asked, request_id },
      );
      if (created.how !== 'created') throw new Error('The work was not made.');
      const { id } = created.work;
      change.moveWork(id, { state: 'running', waits_for: null, code: null, finished_at: null });
      const key = { work_id: id, n: 1, attempt: 1 };
      const facts = { item: 0, planned: { before: 'a', after: 'b' }, is_on: null } as never;
      change.addStep(key, action, { item: 0, planned: null, is_on: null });
      if (sent) {
        change.markSent({ key, action, target, facts, login: null });
        change.settleStep<'turn_on' | 'turn_off'>(key, { state: 'done', value: facts });
        change.setAccountOn(
          account.id,
          on
            ? { is_on: true, off_by: null, off_at: null }
            : { is_on: false, off_by: 'owner', off_at: new Date(m.work.now()).toISOString() },
        );
      } else change.settleStep<'turn_on' | 'turn_off'>(key, { state: 'already', target });
      change.endWork(id, { state: 'done', code: null });
    });
  }
  /** End Emby that does its part and whose result cannot be read, and that the owner leaves. */
  async function left(): Promise<WorkId> {
    const id = m.endEmby(NAME, [NAME, NAME]);
    let down: { remove(): void } | null = null;
    m.fault('emby', 'set_policy', {
      kind: 'meanwhile',
      when: 'after',
      do: () => {
        const fault = { kind: 'status', status: 503 } as const;
        down = m.fault('emby', 'info', fault, { times: Infinity });
      },
    });
    await m.work.settle();
    expect(m.work.steps(id)).toEqual(['turn_off unknown media_offline']);
    m.leave(id);
    down!.remove();
    return id;
  }
  const check = async (id: WorkId) => {
    expect(await m.work.engine.check(id)).toMatchObject({ ok: true });
    await m.work.settle();
  };
  /** All that is written about the account, and in the history. */
  const written = () => ({
    account: m.record('emby', NAME),
    history: m.work.history(NAME).filter((code) => code !== 'work_ended'),
    sent: m.writes().length,
  });

  it('writes nothing about the account or the wait, and stops the work', async () => {
    await copied();
    const earlier = m.endEmby(NAME, [NAME, NAME]);
    await m.work.settle();
    await switched(true);
    const id = await left();
    await switched(true);
    await switched(false);
    await m.work.later(24 * HOUR);
    const before = written();
    expect(before.account).toMatchObject({ is_on: false, off_by: 'owner' });

    await check(id);
    expect(m.work.work(id)).toMatchObject({ state: 'stopped', code: 'changed' });
    expect(m.stopped(id)).toMatchObject({
      facts: { seen: null, is_on: null, account: { server: 'emby', name: NAME, is_on: false } },
    });
    expect(m.work.steps(id)).toEqual(['turn_off done']); // As it was read.
    expect(m.work.work(id).facts.next_file).toBeNull();
    expect(written()).toEqual(before);
    expect(m.work.work(earlier)).toMatchObject({ state: 'waiting', waits_for: 'next_emby_file' });
    again = ['set_policy']; // One for each End Emby.
  });

  it('is ours when the newer work only found the account off', async () => {
    await copied();
    const id = await left();
    await switched(false, false);
    await m.work.later(24 * HOUR);
    await check(id);
    expect(m.record('emby', NAME)).toMatchObject({ is_on: false, off_by: 'emby_ended' });
    expect(m.work.history(NAME)).toContain('account_turned_off');
    expect(m.work.work(id)).toMatchObject({ state: 'waiting', waits_for: 'next_emby_file' });
    expect(m.work.work(id).facts.next_file).not.toBeNull();
  });

  it('that shows the account on also stops the work with `changed`', async () => {
    await copied();
    const id = await left();
    await switched(true);
    await m.work.later(24 * HOUR);
    const before = written();
    await check(id);
    expect(m.work.work(id)).toMatchObject({ state: 'stopped', code: 'changed' });
    expect(m.work.steps(id)).toEqual(['turn_off not_done no_effect']);
    expect(m.work.work(id).facts.next_file).toBeNull();
    expect(written()).toEqual(before);
    expect(before.account).toMatchObject({ is_on: true, off_by: null });
  });

  it.each(['off', 'on'])(
    'sends nothing at "Try again", with the account %s by then, and copies nothing',
    async (by_then) => {
      await copied();
      const id = await left();
      await switched(true);
      await switched(false);
      await m.work.later(24 * HOUR);
      await check(id);
      if (by_then === 'on') await switched(true);
      m.watch(NAME, NEW);
      m.files.night(); // Made after all of it, so only the work itself can hold the copy back.
      const before = written();
      expect(await m.tryAgain(id)).toMatchObject({ ok: true });
      expect(m.work.work(id)).toMatchObject({ state: 'stopped', code: 'changed' });
      // The turn-off has its result. The message is given up, and the copy has no turn-off to wait for.
      expect(m.work.steps(id)).toEqual(['turn_off done', 'send_emby_off not_done changed']);
      expect(m.work.work(id).facts.next_file).toBeNull();
      expect(written()).toEqual({
        ...before,
        history: [...before.history, 'emby_off_message'],
      });
      expect(isOff()).toBe(by_then === 'off');
      expect(m.marked(NAME)).not.toContain(NEW);
    },
  );

  describe('with two pairs', () => {
    /** Both pairs are copied, and End Emby is asked for in this order. */
    async function endBoth(...names: string[]): Promise<WorkId> {
      m.work.keep(NAME, 'free');
      m.work.link('emby', 'fenwick', NAME, 2);
      m.work.link('jellyfin', 'fenwick', NAME, 2);
      m.files.night();
      const pairs = names.map((name): [string, string] => [name, name]);
      m.copy(NAME, ...pairs);
      await m.work.settle();
      return m.endEmby(NAME, ...pairs);
    }
    /** NAME is on for some hours, and watches a title after the file of that night. */
    async function onAndOffAgain(): Promise<void> {
      await switched(true);
      await m.work.later(6 * HOUR);
      m.files.night();
      m.watch(NAME, NEW);
      await switched(false);
    }
    const copies = () => m.work.history(NAME).filter((code) => code === 'history_copied').length;
    const copiedAt = (name: string) => {
      const account = m.record('jellyfin', name);
      return account.server === 'jellyfin' ? account.copied_at : null;
    };
    /** The other pair is copied from the file there is, and NAME from the one after its own time. */
    async function expectOneAfterTheOther(id: WorkId): Promise<void> {
      const waits = { state: 'waiting', waits_for: 'next_emby_file' };
      expect(m.work.work(id)).toMatchObject(waits);
      expect(copies()).toBe(3);
      expect(m.marked(NAME)).not.toContain(NEW);
      const other = copiedAt('fenwick');
      await m.work.settle(); // The file that is too old for NAME is still the newest.
      expect(m.work.work(id)).toMatchObject(waits);

      await nextNight();
      expect(m.work.work(id)).toMatchObject({ state: 'done', code: null });
      expect(copies()).toBe(4);
      expect(copiedAt('fenwick')).toBe(other);
      expect(m.marked(NAME)).toContain(NEW);
      expect(m.record('emby', NAME)).toMatchObject({ is_on: false, off_by: 'owner' });
    }

    it('copies the other one at "Try again", and this one from a file of its own', async () => {
      const id = await endBoth('fenwick', NAME);
      let down: { remove(): void } | null = null;
      const lose = () => {
        const fault = { kind: 'status', status: 503 } as const;
        down = m.fault('emby', 'info', fault, { times: Infinity });
      };
      m.fault('emby', 'set_policy', { kind: 'meanwhile', when: 'after', do: lose }, { skip: 1 });
      await m.work.settle();
      const first = ['turn_off done', 'send_emby_off done'];
      expect(m.work.steps(id)).toEqual([...first, 'turn_off unknown media_offline']);
      const { next_file } = m.work.work(id).facts;
      expect(next_file).not.toBeNull(); // That of the other pair.
      m.leave(id);
      down!.remove();
      await onAndOffAgain();

      await check(id);
      expect(m.work.work(id)).toMatchObject({ state: 'stopped', code: 'changed' });
      expect(m.work.work(id).facts.next_file).toEqual(next_file);
      await m.tryAgain(id);
      await expectOneAfterTheOther(id);
      expect(m.work.steps(id)).toEqual([
        ...[...first, 'copy done'],
        ...['turn_off done', 'send_emby_off not_done changed', 'copy done'],
      ]);
    });

    /** The accounts that the person was told about, and what came of it. */
    const told = () =>
      m.work.records
        .history({ before: null, person_id: null, find: null, limit: 100 })
        .flatMap((line) =>
          line.code === 'emby_off_message' ? [`${line.facts.account} ${line.facts.state}`] : [],
        )
        .sort();

    it('tells about each account once, also when another End Emby turned it off', async () => {
      const refused = { kind: 'status', status: 403 } as const;
      m.fault('emby', 'set_policy', refused, { times: 2 });
      const id = await endBoth(NAME, 'fenwick');
      await m.work.settle();
      expect(m.work.work(id)).toMatchObject({ state: 'stopped', code: 'media_refused' });
      const newer = m.endEmby(NAME, [NAME, NAME]);
      await m.work.settle();
      await nextNight();
      expect(m.work.work(newer).state).toBe('done');
      expect(told()).toEqual([`${NAME} done`]);

      await m.tryAgain(id);
      expect(isOff('fenwick')).toBe(true);
      expect(m.work.steps(id)).toContain('send_emby_off not_done changed');
      await nextNight();
      expect(m.work.work(id)).toMatchObject({ state: 'done', code: null });
      expect(told()).toEqual(['fenwick done', `${NAME} done`]);
      expect(m.work.delivered(NAME)).toHaveLength(2);
    });

    const refuseMessage = () =>
      m.work.world.inject({
        service: 'discord',
        call: 'send_message',
        fault: { kind: 'status', status: 403, body: { code: 50007, message: 'Closed.' } },
      });

    it('tells about an account whose own message failed, whatever came of the other', async () => {
      const id = await endBoth(NAME, 'fenwick');
      refuseMessage();
      await m.work.settle();
      expect(told()).toEqual(['fenwick done', `${NAME} refused`]);
      m.endEmby(NAME, ['fenwick', 'fenwick'], [NAME, NAME]);
      await m.work.settle();
      expect(told()).toEqual(['fenwick done', `${NAME} done`, `${NAME} refused`]);
      expect(m.work.work(id)).toMatchObject({ state: 'stopped', code: 'stopped_by_owner' });
    });

    it('does not tell again because a later End Emby of the other could not tell', async () => {
      m.work.engine.stop(await endBoth(NAME, 'fenwick'));
      m.endEmby(NAME, [NAME, NAME]);
      await m.work.settle();
      m.endEmby(NAME, ['fenwick', 'fenwick']);
      refuseMessage();
      await m.work.settle();
      expect(told()).toEqual(['fenwick refused', `${NAME} done`]);
      m.endEmby(NAME, [NAME, NAME]);
      await m.work.settle();
      expect(told()).toEqual(['fenwick refused', `${NAME} done`]);
    });

    it('tells again about the one that it turns off itself, and not about the other', async () => {
      await endBoth(NAME, 'fenwick');
      await m.work.settle();
      m.emby('fenwick').policy.IsDisabled = false;
      m.work.read('emby');
      m.endEmby(NAME, [NAME, NAME], ['fenwick', 'fenwick']);
      await m.work.settle();
      expect(told()).toEqual(['fenwick done', 'fenwick done', `${NAME} done`]);
      again = ['set_policy', 'send_message']; // One for each time that it went off.
    });

    it('tells about the other account when newer work has switched this one', async () => {
      const id = await endBoth(NAME, 'fenwick');
      let down: { remove(): void } | null = null;
      const lose = () => {
        const fault = { kind: 'status', status: 503 } as const;
        down = m.fault('emby', 'info', fault, { times: Infinity });
      };
      m.fault('emby', 'set_policy', { kind: 'meanwhile', when: 'after', do: lose });
      await m.work.settle();
      m.leave(id);
      down!.remove();
      await switched(true);
      await switched(false);
      await check(id);
      await m.tryAgain(id);
      expect(isOff('fenwick')).toBe(true);
      expect(told()).toEqual(['fenwick done', `${NAME} not_done`]);
    });

    it.each([
      ['first', [NAME, 'fenwick']],
      ['last', ['fenwick', NAME]],
    ])('does not let the wait of this one hold up the other, asked for %s', async (_, names) => {
      const id = await endBoth(...names);
      await m.work.settle();
      await onAndOffAgain();
      await m.work.settle();
      await expectOneAfterTheOther(id);
    });
  });

  it('takes no file that was made before the account went off and taken in after it', async () => {
    const id = await waiting();
    await m.work.later(12 * HOUR);
    m.files.night({ made_at: m.work.now() - 6 * HOUR, import_began_at: m.work.now() });
    m.watch(NAME, NEW);
    const off_at = new Date(m.work.now() - HOUR).toISOString();
    m.work.records.change((change) =>
      change.setAccountOn(m.id('emby', NAME), { is_on: false, off_by: null, off_at }),
    );
    await m.work.settle();
    expect(m.work.work(id)).toMatchObject({ state: 'waiting', waits_for: 'next_emby_file' });
    await nextNight();
    expect(m.work.work(id).state).toBe('done');
    expect(m.marked(NAME)).toContain(NEW);
  });

  it('waits no longer than the work does for a file of its own', async () => {
    const id = await waiting();
    await m.work.later(60 * HOUR);
    m.files.night();
    await switched(true);
    await switched(false);
    await m.work.settle();
    expect(m.work.work(id)).toMatchObject({ state: 'waiting', waits_for: 'next_emby_file' });
    await m.work.later(13 * HOUR);
    expect(m.stopped(id)).toMatchObject({
      code: 'history_not_ready',
      facts: { reason: 'file_too_old' },
    });
    // The way on, once there is a later file.
    m.files.night();
    await m.tryAgain(id);
    expect(m.work.work(id).state).toBe('done');
  });

  it.each(['later', 'null', 'on'] as const)(
    'takes the moment of the account itself without newer work: %s',
    async (moment) => {
      const id = await waiting();
      await m.work.later(12 * HOUR);
      m.files.night({ made_at: m.work.now() - 6 * HOUR });
      m.watch(NAME, NEW);
      const on = moment === 'on';
      m.emby(NAME).policy.IsDisabled = !on;
      const off_at = moment === 'later' ? new Date(m.work.now()).toISOString() : null;
      m.work.records.change((change) =>
        change.setAccountOn(
          m.id('emby', NAME),
          on ? { is_on: true, off_by: null, off_at: null } : { is_on: false, off_by: null, off_at },
        ),
      );
      await m.work.settle();
      if (moment === 'later') {
        expect(m.work.work(id)).toMatchObject({ state: 'waiting', waits_for: 'next_emby_file' });
        expect(m.work.steps(id)).toEqual(ENDED.slice(0, 2));
        await nextNight();
      }
      expect(m.work.work(id).state).toBe('done');
      expect(m.work.steps(id)).toEqual(ENDED);
      expect(m.marked(NAME).includes(NEW)).toBe(moment === 'later');
    },
  );
});
