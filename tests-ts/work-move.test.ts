/**
 * Moving and copying, in the test world: what stops them before anything is made, and every step
 * crossed with what can come of it (D). End Emby is in `work-move-end.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { StoredCopy } from '../server/contracts.js';
import type { AccountId, CopyEnd, MovePair, WorkId } from '../server/http/answers.js';
import { pairCopied } from '../server/people/facts.js';
import { pairsFit } from '../server/work/move.js';
import { HOUR, startMove, type MoveWorld } from './fixtures/move.js';
import { MINUTE } from './fixtures/work.js';
import type { WorldCall } from './fixtures/world.js';

/** Sloop, one account on Emby with everything watched, and none on Jellyfin. */
const MOVER = 'bramble';
/** The same name on both servers. */
const COPIER = 'juniper';
const MOVED = ['make_account done', 'apply_template done', 'copy done', 'send_login done'];

let m: MoveWorld;
let again: WorldCall['call'][];
async function start(options?: Parameters<typeof startMove>[0]) {
  m = await startMove(options);
  m.work.link('emby', MOVER, MOVER);
  m.linkBoth(COPIER);
  m.files.night();
}
beforeEach(async () => {
  again = [];
  await start();
});
afterEach(() => m.work.close({ again }));

const copyFacts = (name: string): StoredCopy | null => m.record('jellyfin', name).copy_facts;
const counts = (emby: string, jellyfin = emby): boolean => {
  const [from, to] = [m.record('emby', emby), m.record('jellyfin', jellyfin)];
  if (from.server !== 'emby' || to.server !== 'jellyfin') throw new Error('The wrong servers.');
  return pairCopied(from, to).counts;
};
/** Everything of Emby is on Jellyfin, and it counts as copied from this very account. */
function expectCopied(emby: string, jellyfin = emby): void {
  expect(m.marked(jellyfin)).toEqual(expect.arrayContaining(m.expected(emby)));
  expect(m.marked(jellyfin, 'IsFavorite')).toEqual(
    expect.arrayContaining(m.expected(emby, 'IsFavorite')),
  );
  expect(counts(emby, jellyfin)).toBe(true);
}
function expectMoved(name = MOVER): void {
  expectCopied(name);
  expect(m.jellyfin(name).policy).toMatchObject({
    IsAdministrator: false,
    IsDisabled: false,
    EnableContentDownloading: false,
  });
  expect(m.work.delivered(name)).toEqual([name]);
  expect(m.work.login(name)).toBeNull();
}
const run = async (id: WorkId) => {
  await m.work.settle();
  return m.work.work(id);
};
/** An account on Jellyfin for the one of Emby with fourteen titles, more than are written at once. */
function withMany(): void {
  m.work.world.jellyfin.state.add({ name: MOVER });
  m.work.read('jellyfin');
  m.work.link('jellyfin', MOVER, MOVER);
}
/** Resolves when this many marks were written and the next one is held. */
function holdMark(after = 2) {
  return m.fault('jellyfin', 'set_marks', { kind: 'hold' }, { skip: after });
}

// --- before anything is made ---------------------------------------------------------------------

describe('a move is stopped before anything is made', () => {
  const nothing = (id: WorkId) => {
    expect(m.work.work(id).state).toBe('stopped');
    expect(m.writes()).toEqual([]);
    expect(m.work.records.steps(id).every((step) => step.sent_at === null)).toBe(true);
    expect(m.work.history(MOVER)).toEqual(['work_ended']);
  };

  it.each([
    'helper_missing',
    'folder_missing',
    'no_file',
    'file_too_old',
    'file_unreadable',
    'wrong_server',
  ] as const)('by either file with %s', async (reason) => {
    for (const which of ['history', 'items'] as const) {
      m.files.night();
      m.files.spoil(which, reason);
      const id = m.move(MOVER, [MOVER, 1]);
      await m.work.settle();
      expect(m.stopped(id)).toMatchObject({ code: `${which}_not_ready`, facts: { reason } });
      expect(m.writes()).toEqual([]);
    }
  });

  it('by files that are more than 48 hours old, and goes on with new ones', async () => {
    const id = m.move(MOVER, [MOVER, 1]);
    await m.work.later(49 * HOUR);
    expect(m.stopped(id)).toMatchObject({
      code: 'history_not_ready',
      facts: { reason: 'file_too_old' },
    });
    nothing(id);
    m.files.night();
    expect(await m.tryAgain(id)).toMatchObject({ ok: true });
    expect(m.work.steps(id)).toEqual(MOVED);
    expectMoved();
  });

  it('by an Emby file without this account', async () => {
    m.files.night({ leave_out: [MOVER] });
    const id = m.move(MOVER, [MOVER, 1]);
    await m.work.settle();
    expect(m.stopped(id)).toMatchObject({
      code: 'history_not_ready',
      facts: { reason: 'account_not_in_file' },
    });
    nothing(id);
  });

  it('by a Jellyfin that cannot change single marks safely', async () => {
    m.work.world.jellyfin.state.safe_marks = false;
    const id = m.move(MOVER, [MOVER, 1]);
    await m.work.settle();
    expect(m.stopped(id)).toEqual({ code: 'marks_not_safe', facts: { pair: null, copy: null } });
    nothing(id);
  });

  it('by another Emby behind the address, also when it came while the file was read', async () => {
    const real = m.work.world.emby.state.id;
    m.files.meanwhile = () => (m.work.world.emby.state.id = 'e'.repeat(32));
    const id = m.move(MOVER, [MOVER, 1]);
    await m.work.settle();
    expect(m.stopped(id)).toEqual({ code: 'wrong_server', facts: { server: 'emby' } });
    nothing(id);
    m.work.world.emby.state.id = real;
  });

  it('by an Emby that does not answer for an hour', async () => {
    await m.work.world.emby.stop();
    const id = m.move(MOVER, [MOVER, 1]);
    await m.work.settle();
    expect(m.work.work(id)).toMatchObject({ state: 'waiting', waits_for: 'emby' });
    for (let n = 0; n < 7; n++) await m.work.later(10 * MINUTE);
    expect(m.work.work(id)).toMatchObject({ state: 'stopped', code: 'media_offline' });
    expect(m.writes()).toEqual([]);
    await m.work.world.emby.start();
  });

  it('by an Emby account that is gone, or belongs to nobody or to somebody else', async () => {
    const lines: unknown[] = [];
    m.work.link('emby', 'blank_page', 'fenwick');
    for (const emby of ['blank_page', 'lantern']) {
      const id = m.move(MOVER, [emby, 1]);
      await m.work.settle();
      lines.push(m.stopped(id));
    }
    expect(lines).toMatchObject([
      { code: 'not_linked', facts: { account: null } }, // Not named: it is somebody else's.
      { code: 'not_linked', facts: { account: { name: 'lantern' } } },
    ]);
    expect(m.files.opened).toEqual([]); // Their history was not even read.
    m.work.world.emby.state.accounts.delete(m.emby(MOVER).id);
    const id = m.move(MOVER, [MOVER, 1]);
    await m.work.settle();
    expect(m.stopped(id)).toMatchObject({
      code: 'account_missing',
      facts: { account: { server: 'emby', name: MOVER } },
    });
    expect(m.writes()).toEqual([]);
  });

  it('by an Emby account that is an administrator', async () => {
    m.emby(MOVER).policy.IsAdministrator = true;
    const id = m.move(MOVER, [MOVER, 1]);
    await m.work.settle();
    expect(m.stopped(id)).toMatchObject({ code: 'protected_account' });
    nothing(id);
  });

  it('by a plan that does not cover the slot, or a slot that is taken', async () => {
    const slot = m.move(MOVER, [MOVER, 2]);
    await m.work.settle();
    // Emby holds slot 1, and one is what the plan has.
    expect(m.stopped(slot)).toEqual({
      code: 'not_allowed_on',
      facts: { slot: 2, allowed: 1, account: null },
    });
    nothing(slot);
    const taken = m.move(COPIER, [COPIER, 1]);
    await m.work.settle();
    expect(m.stopped(taken)).toMatchObject({
      code: 'changed',
      facts: { account: { server: 'jellyfin', name: COPIER } },
    });
    expect(m.writes()).toEqual([]);
  });

  it('by a name that is taken, and goes on under another one', async () => {
    m.work.world.jellyfin.state.add({ name: MOVER });
    const id = m.move(MOVER, [MOVER, 1]);
    await m.work.settle();
    expect(m.work.work(id).code).toBe('name_taken');
    expect(m.writes()).toEqual([]);
    await m.tryAgain(id, [{ slot: 1, typed_name: 'bramble_new' }]);
    expect(m.work.steps(id)).toEqual(MOVED);
    expectCopied(MOVER, 'bramble_new');
    expect(m.marked(MOVER)).toEqual([]);
    expect(m.work.records.work(id)!.facts.asked).toEqual({
      pairs: [{ emby: m.id('emby', MOVER), jellyfin: { slot: 1, typed_name: 'bramble_new' } }],
    });
  });

  it('when a second pair fails, although the first one is fine', async () => {
    m.work.link('emby', 'fenwick', 'fenwick', 1);
    m.work.link('emby', 'fenwick_2', 'fenwick', 2);
    m.files.night({ leave_out: ['fenwick_2'] });
    const id = m.move('fenwick', ['fenwick', [1, 'one']], ['fenwick_2', 2]);
    await m.work.settle();
    expect(m.stopped(id)).toMatchObject({ facts: { reason: 'account_not_in_file' } });
    expect(m.writes()).toEqual([]);
  });
});

describe('pairs', () => {
  const one = 1 as AccountId<'emby'>;
  const two = 2 as AccountId<'emby'>;
  const a = 11 as AccountId<'jellyfin'>;
  const b = 12 as AccountId<'jellyfin'>;
  const slot = (n: 1 | 2) => ({ slot: n, typed_name: null });
  it.each<[string, MovePair[], boolean]>([
    ['none', [], false],
    ['one', [{ emby: one, jellyfin: a }], true],
    [
      'two with four accounts',
      [
        { emby: one, jellyfin: a },
        { emby: two, jellyfin: b },
      ],
      true,
    ],
    [
      'the same twice',
      [
        { emby: one, jellyfin: a },
        { emby: one, jellyfin: a },
      ],
      false,
    ],
    [
      'one Emby account twice',
      [
        { emby: one, jellyfin: a },
        { emby: one, jellyfin: b },
      ],
      false,
    ],
    [
      'one Jellyfin account twice',
      [
        { emby: one, jellyfin: a },
        { emby: two, jellyfin: a },
      ],
      false,
    ],
    [
      'two new slots',
      [
        { emby: one, jellyfin: slot(1) },
        { emby: two, jellyfin: slot(2) },
      ],
      true,
    ],
    [
      'one new slot twice',
      [
        { emby: one, jellyfin: slot(1) },
        { emby: two, jellyfin: slot(1) },
      ],
      false,
    ],
  ])('%s: %#', (_, pairs, fit) => expect(pairsFit(pairs)).toBe(fit));

  it('that are missing or named twice are refused by the work itself', async () => {
    m.work.link('emby', 'fenwick', 'fenwick', 1);
    m.work.link('emby', 'fenwick_2', 'fenwick', 2);
    m.work.link('jellyfin', 'fenwick', 'fenwick', 1);
    const asks = [
      () => m.move('fenwick'),
      () => m.copy('fenwick'),
      () => m.endEmby('fenwick'),
      () => m.copy('fenwick', ['fenwick', 'fenwick'], ['fenwick_2', 'fenwick']),
      () => m.copy('fenwick', ['fenwick', 'fenwick'], ['fenwick', 'fenwick']),
      () => m.move('fenwick', ['fenwick', 2], ['fenwick_2', 2]),
      () => m.move('fenwick', ['fenwick', 2], ['fenwick', 3]),
      () => m.endEmby('fenwick', ['fenwick', 'fenwick'], ['fenwick', 'fenwick']),
    ];
    for (const ask of asks) {
      const id = ask();
      await m.work.settle();
      expect(m.work.work(id)).toMatchObject({ state: 'stopped', code: 'changed' });
      expect(m.work.steps(id)).toEqual([]);
    }
    expect(m.writes()).toEqual([]);
    expect(m.files.opened).toEqual([]);
  });
});

// --- what a move does ----------------------------------------------------------------------------

describe('a move', () => {
  it('makes the account, copies into it, and sends the login last', async () => {
    const id = m.move(MOVER, [MOVER, 1]);
    expect(await run(id)).toMatchObject({ state: 'done', code: null });
    expect(m.work.steps(id)).toEqual(MOVED);
    expectMoved();
    expect(m.work.history(MOVER)).toEqual(['account_made', 'history_copied', 'login_sent']);
    // Nothing but Jellyfin and one message, and nothing at all on Emby.
    expect(m.writes().filter(({ service }) => service === 'emby')).toEqual([]);
    const { counts: titles, end, from, history_at } = copyFacts(MOVER)!;
    expect({ end, titles }).toEqual({
      end: 'clean',
      titles: {
        copied: new Set([...m.expected(MOVER), ...m.expected(MOVER, 'IsFavorite')]).size,
        already_there: 0,
        unclear: 1,
        not_found: 1,
        not_written: 0,
      },
    });
    expect(from).toEqual({
      server_id: m.work.world.emby.state.id,
      account_id: m.emby(MOVER).id,
    });
    expect(Date.parse(history_at)).toBeLessThanOrEqual(Date.now());
    // No title is read from Emby itself, and none of Jellyfin's whole library.
    const reads = m.work.world.calls.filter(({ call }) => ['titles', 'catalog'].includes(call));
    expect(reads.filter(({ service }) => service === 'emby')).toEqual([]);
    expect(reads.filter(({ call }) => call === 'catalog')).toEqual([]);
  });

  it('writes no title into the records or the log', async () => {
    const id = m.move(MOVER, [MOVER, 1]);
    await run(id);
    const { records } = m.work;
    const { person_id } = m.work.work(id);
    const kept = JSON.stringify([
      records.steps(id),
      records.work(id),
      records.view().accounts,
      records.history({ before: null, person_id, find: null, limit: 100 }),
      m.work.log,
    ]);
    for (const { Name } of m.work.world.emby.state.titles) expect(kept).not.toContain(Name);
  });

  it('gives each account of a household its own history, by what was asked and not by slot', async () => {
    for (const [slot, name] of [
      [1, 'fenwick'],
      [2, 'fenwick_2'],
      [3, 'fenwick_3'],
    ] as const)
      m.work.link('emby', name, 'fenwick', slot);
    m.emby('fenwick').marks.clear();
    m.emby('fenwick_2').marks.clear();
    m.watch('fenwick', 'Watch 1');
    m.watch('fenwick_2', 'Watch 2');
    m.watch('fenwick_3', 'Watch 3');
    m.files.night();
    // Turned round on purpose: the first one of Emby goes to the third of Jellyfin.
    const id = m.move(
      'fenwick',
      ['fenwick', [3, 'third']],
      ['fenwick_2', [1, 'first']],
      ['fenwick_3', [2, 'second']],
    );
    expect(await run(id)).toMatchObject({ state: 'done' });
    expect(['third', 'first', 'second'].map((name) => m.marked(name))).toEqual([
      ['Watch 1'],
      ['Watch 2'],
      ['Watch 3'],
    ]);
    expect(counts('fenwick', 'third') && counts('fenwick_2', 'first')).toBe(true);
    expect(counts('fenwick_3', 'second')).toBe(true);
    expect(counts('fenwick', 'first')).toBe(false);
    expect(m.work.delivered('fenwick').sort()).toEqual(['first', 'second', 'third']);
  });

  it('goes into an account that is there and makes the other one', async () => {
    m.work.link('emby', 'fenwick', 'fenwick', 1);
    m.work.link('emby', 'fenwick_2', 'fenwick', 2);
    m.work.link('jellyfin', 'fenwick', 'fenwick', 1);
    m.files.night();
    const id = m.move('fenwick', ['fenwick', 'fenwick'], ['fenwick_2', 2]);
    expect(await run(id)).toMatchObject({ state: 'done' });
    expect(m.work.steps(id)).toEqual(['copy done', ...MOVED]);
    expectCopied('fenwick');
    expectCopied('fenwick_2');
    expect(m.work.delivered('fenwick')).toEqual(['fenwick_2']);
  });

  it('works for somebody who is not in Discord, whose login is kept', async () => {
    const name = 'Aunt Rosalind';
    const { records } = m.work;
    const { person } = records.change((change) => change.addPerson(name, null));
    records.change((change) => {
      change.setKeep(person, 'free');
      change.linkAccount(m.id('emby', name), person, 1);
    });
    const id = m.move(name, [name, [1, 'rosalind']]);
    expect(await run(id)).toMatchObject({ state: 'done' });
    expect(m.work.steps(id)).toEqual(MOVED.slice(0, 3));
    expectCopied(name, 'rosalind');
    expect(m.work.login('rosalind')).toBe('held');
  });

  it('that has nothing to copy is clean', async () => {
    m.work.link('emby', 'blank_page', 'blank_page');
    const id = m.move('blank_page', ['blank_page', 1]);
    expect(await run(id)).toMatchObject({ state: 'done' });
    expect(counts('blank_page')).toBe(true);
    expect(m.writes('set_marks')).toEqual([]);
  });

  it('stops at the copy when Emby became another one, and goes on when it is back', async () => {
    const real = m.work.world.emby.state.id;
    const template = m.fault('jellyfin', 'set_layout', {
      kind: 'meanwhile',
      when: 'after',
      do: () => (m.work.world.emby.state.id = 'e'.repeat(32)),
    });
    const id = m.move(MOVER, [MOVER, 1]);
    expect(await run(id)).toMatchObject({ state: 'stopped', code: 'wrong_server' });
    expect(template.hits).toBe(1);
    expect(m.writes('set_marks')).toEqual([]);
    // The account has its template, and its login waits for the copy (D, order of the steps).
    expect(m.work.steps(id)).toEqual(['make_account done', 'apply_template done']);
    expect(m.work.login(MOVER)).toBe('held');
    m.work.world.emby.state.id = real;
    await m.tryAgain(id);
    expect(m.work.steps(id)).toEqual(MOVED);
    expectMoved();
  });

  it('is not disturbed by a new version of Emby', async () => {
    const info = m.work.world.inject({
      service: 'emby',
      call: 'info',
      times: Infinity,
      fault: {
        kind: 'alter',
        answer: (body) => ({ ...(body as object), Version: '4.99.0.0' }),
      },
    });
    expect(await run(m.move(MOVER, [MOVER, 1]))).toMatchObject({ state: 'done' });
    expect(info.hits).toBeGreaterThan(0);
    expectMoved();
  });

  it('tells once of an account that landed late, and then goes on', async () => {
    // The make has no answer, and did nothing so far.
    m.fault('jellyfin', 'make_account', { kind: 'lost', applied: false });
    const id = m.move(MOVER, [MOVER, 1]);
    await m.work.settle();
    for (let n = 0; n < 4; n++) await m.work.later(3 * MINUTE);
    expect(m.work.work(id)).toMatchObject({ state: 'stopped', code: 'no_effect' });
    m.work.world.jellyfin.state.add({ name: MOVER });
    await m.tryAgain(id, null);
    expect(m.work.work(id).code).toBe('name_appeared');
    await m.tryAgain(id, [{ slot: 1, typed_name: 'bramble_two' }]);
    expect(m.work.work(id).state).toBe('done');
    expectCopied(MOVER, 'bramble_two');
    expect(m.marked(MOVER)).toEqual([]);
  });
});

// --- work for several pairs that goes on days later ----------------------------------------------

describe('work for two pairs whose second one comes days later', () => {
  const HOME = 'fenwick';
  /** Two accounts on Emby; on Jellyfin as many as asked for. */
  function household(on_jellyfin: 0 | 2): void {
    m.work.keep(HOME, 'free');
    m.work.link('emby', 'fenwick', HOME, 1);
    m.work.link('emby', 'fenwick_2', HOME, 2);
    if (on_jellyfin) {
      m.work.world.jellyfin.state.add({ name: 'fenwick_2' });
      m.work.read('jellyfin');
      m.work.link('jellyfin', 'fenwick', HOME, 1);
      m.work.link('jellyfin', 'fenwick_2', HOME, 2);
    }
    m.files.night();
  }
  const both = () => m.copy(HOME, ['fenwick', 'fenwick'], ['fenwick_2', 'fenwick_2']);
  /** Runs once, when the first pair is copied. */
  const afterFirst = (happens: () => void) => {
    m.hooks.copied = () => {
      m.hooks.copied = null;
      happens();
    };
  };
  const threeDays = async () => {
    await m.work.later(72 * HOUR);
    m.files.night();
  };

  it('moves the second one under another name, from the file of that day', async () => {
    household(0);
    afterFirst(() => void m.work.world.jellyfin.state.add({ name: 'second' }));
    const id = m.move(HOME, ['fenwick', [1, 'first']], ['fenwick_2', [2, 'second']]);
    expect(await run(id)).toMatchObject({ state: 'stopped', code: 'name_taken' });
    expectCopied('fenwick', 'first');
    await threeDays();
    await m.tryAgain(id, [{ slot: 2, typed_name: 'other' }]);
    expect(m.work.work(id)).toMatchObject({ state: 'done', code: null });
    expectCopied('fenwick_2', 'other');
    expect(m.work.delivered(HOME).sort()).toEqual(['first', 'other']);
  });

  it('copies the second one when its account is on again', async () => {
    household(2);
    afterFirst(() => void (m.jellyfin('fenwick_2').policy.IsDisabled = true));
    const id = both();
    expect(await run(id)).toMatchObject({ state: 'stopped', code: 'jellyfin_not_ready' });
    m.jellyfin('fenwick_2').policy.IsDisabled = false;
    await threeDays();
    await m.tryAgain(id);
    expect(m.work.work(id)).toMatchObject({ state: 'done', code: null });
    expectCopied('fenwick_2');
  });

  it('makes no second account when the files became too old while the app was off', async () => {
    household(0);
    // It closes after the first copy, before anything of the second pair.
    const id = m.move(HOME, ['fenwick', [1, 'first']], ['fenwick_2', [2, 'second']]);
    let closing: Promise<void> | null = null;
    afterFirst(() => void (closing = m.work.engine.close()));
    m.work.engine.run();
    await expect.poll(() => closing).not.toBeNull();
    await closing;
    await m.work.later(72 * HOUR);
    await m.work.restart();
    expect(await run(id)).toMatchObject({ state: 'stopped', code: 'history_not_ready' });
    expect(m.stopped(id)).toMatchObject({ facts: { reason: 'file_too_old' } });
    expect(m.writes('make_account').map(({ target }) => target)).toEqual(['first']);
    m.files.night();
    await m.tryAgain(id);
    expect(m.work.work(id)).toMatchObject({ state: 'done', code: null });
    expectCopied('fenwick_2', 'second');
  });

  it('makes no second account when the Jellyfin file of the work is gone', async () => {
    household(0);
    afterFirst(() => m.files.lose('items-2'));
    const id = m.move(HOME, ['fenwick', [1, 'first']], ['fenwick_2', [2, 'second']]);
    expect(await run(id)).toMatchObject({ state: 'stopped', code: 'items_not_ready' });
    expectCopied('fenwick', 'first');
    expect(m.writes('make_account').map(({ target }) => target)).toEqual(['first']);
    m.files.night();
    await m.tryAgain(id);
    expect(m.work.work(id)).toMatchObject({ state: 'done', code: null });
    expectCopied('fenwick_2', 'second');
  });

  it('makes no second account either when "Try again" finds no file of today', async () => {
    household(0);
    afterFirst(() => void m.work.world.jellyfin.state.add({ name: 'second' }));
    const id = m.move(HOME, ['fenwick', [1, 'first']], ['fenwick_2', [2, 'second']]);
    await run(id);
    await m.work.later(72 * HOUR);
    await m.tryAgain(id, [{ slot: 2, typed_name: 'other' }]);
    expect(m.work.work(id)).toMatchObject({ state: 'stopped', code: 'history_not_ready' });
    expect(m.writes('make_account')).toHaveLength(1);
  });

  it('copies the second one after the library changed under it', async () => {
    await m.work.close();
    await start({ reopens: true });
    household(2);
    afterFirst(() => {
      const { titles } = m.work.world.jellyfin.state;
      titles.find(({ Name }) => Name === 'Watch 1')!.Path = '/library/tv/elsewhere.mkv';
    });
    const id = both();
    expect(await run(id)).toMatchObject({ state: 'stopped', code: 'library_changed' });
    m.files.night();
    await m.tryAgain(id);
    expect(m.work.work(id)).toMatchObject({ state: 'done', code: null });
    expectCopied('fenwick_2');
  });

  it.each(['made', 'there'])(
    'is not begun if the plan does not cover the second one, and the first is to be %s',
    async (first) => {
      household(0);
      m.work.keep(HOME, 'plan');
      if (first === 'there') m.work.link('jellyfin', 'fenwick', HOME, 1);
      m.work.records.change((change) => {
        const plans = change.setting('plans');
        const smaller = plans.plans.map((plan) => ({ ...plan, slots: 1 as const }));
        change.saveSetting('plans', { ...plans, plans: smaller });
      });
      const to = first === 'there' ? 'fenwick' : ([1, 'first'] as const);
      const id = m.move(HOME, ['fenwick', to], ['fenwick_2', [2, 'second']]);
      expect(await run(id)).toMatchObject({ state: 'stopped', code: 'not_allowed_on' });
      expect(m.stopped(id)).toMatchObject({ facts: { slot: 2, allowed: 1 } });
      expect(m.writes()).toEqual([]);
    },
  );

  it.each(['made', 'there'])(
    'is not begun if the slot of the second one is taken, and the first is to be %s',
    async (first) => {
      household(0);
      m.work.world.jellyfin.state.add({ name: 'taken' });
      m.work.read('jellyfin');
      m.work.link('jellyfin', 'taken', HOME, 2);
      if (first === 'there') m.work.link('jellyfin', 'fenwick', HOME, 1);
      const to = first === 'there' ? 'fenwick' : ([1, 'first'] as const);
      const id = m.move(HOME, ['fenwick', to], ['fenwick_2', [2, 'second']]);
      expect(await run(id)).toMatchObject({ state: 'stopped', code: 'changed' });
      expect(m.stopped(id)).toMatchObject({ facts: { account: { name: 'taken' } } });
      expect(m.writes()).toEqual([]);
    },
  );
});

// --- the account of a copy -----------------------------------------------------------------------

describe('a copy goes only into the account that is written down', () => {
  it('also when somebody else has an account with its name', async () => {
    // A make whose answer is lost, and which is proved to be ours after a restart.
    const sign_in = m.fault(
      'jellyfin',
      'sign_in',
      { kind: 'status', status: 403 },
      { times: Infinity },
    );
    m.fault('jellyfin', 'make_account', { kind: 'lost' });
    const id = m.move(MOVER, [MOVER, 1]);
    expect(await run(id)).toMatchObject({ state: 'checking' });
    const { id: made } = m.jellyfin(MOVER);
    await m.work.restart();
    sign_in.remove();
    await m.work.later(MINUTE);
    expect(m.work.steps(id)).toEqual(MOVED);
    expectMoved();
    const copied = m.work.records.steps(id).find(({ action }) => action === 'copy')!;
    expect(copied.target).toMatchObject({
      from: { account_id: m.emby(MOVER).id },
      to: { account_id: made },
    });
    expect(new Set(m.writes('set_marks').map(({ target }) => target))).toEqual(new Set([made]));
  });

  it('of a household whose accounts are the wrong way round', async () => {
    m.work.keep('fenwick', 'free');
    m.work.world.jellyfin.state.add({ name: 'fenwick_2' });
    m.work.read('jellyfin');
    m.work.link('emby', 'fenwick', 'fenwick', 1);
    m.work.link('emby', 'fenwick_2', 'fenwick', 2);
    // On Jellyfin the slots are the other way round.
    m.work.link('jellyfin', 'fenwick', 'fenwick', 2);
    m.work.link('jellyfin', 'fenwick_2', 'fenwick', 1);
    for (const name of ['fenwick', 'fenwick_2']) m.emby(name).marks.clear();
    m.watch('fenwick', 'Watch 1');
    m.watch('fenwick_2', 'Watch 2');
    m.files.night();
    const id = m.copy('fenwick', ['fenwick', 'fenwick'], ['fenwick_2', 'fenwick_2']);
    expect(await run(id)).toMatchObject({ state: 'done' });
    expect(m.marked('fenwick')).toEqual(['Watch 1']);
    expect(m.marked('fenwick_2')).toEqual(['Watch 2']);
    // Both sides are in the record of the step, and in the history, by name.
    const lines = m.work.records.history({
      before: null,
      person_id: m.work.person('fenwick').id,
      find: null,
      limit: 10,
    });
    expect(
      lines.flatMap((line) =>
        line.code === 'history_copied' ? [[line.facts.from.account, line.facts.to.account]] : [],
      ),
    ).toEqual([
      ['fenwick_2', 'fenwick_2'],
      ['fenwick', 'fenwick'],
    ]);
  });

  it('that belongs to this person, whatever its name is', async () => {
    m.work.link('jellyfin', 'fenwick', 'fenwick');
    const other = m.copy(COPIER, [COPIER, 'fenwick']);
    expect(await run(other)).toMatchObject({ code: 'not_linked' });
    const nobody = m.copy(COPIER, [COPIER, 'old_tide']);
    expect(await run(nobody)).toMatchObject({ code: 'not_linked' });
    expect(m.stopped(nobody)).toMatchObject({ facts: { account: { name: 'old_tide' } } });
    expect(m.files.opened).toEqual([]);
    expect(m.writes()).toEqual([]);
  });

  it('that is not an administrator or the template, and is on', async () => {
    const { policy } = m.jellyfin(COPIER);
    policy.IsDisabled = true;
    const off = m.copy(COPIER, [COPIER, COPIER]);
    expect(await run(off)).toMatchObject({ code: 'jellyfin_not_ready' });
    expect(m.stopped(off)).toEqual({
      code: 'jellyfin_not_ready',
      facts: {
        pair: { emby: m.id('emby', COPIER), jellyfin: m.id('jellyfin', COPIER) },
        reason: 'jellyfin_off',
      },
    });
    policy.IsDisabled = false;
    policy.IsAdministrator = true;
    expect(await run(m.copy(COPIER, [COPIER, COPIER]))).toMatchObject({
      code: 'protected_account',
    });
    policy.IsAdministrator = false;
    m.work.read('jellyfin');
    m.work.records.change((change) =>
      change.saveSetting('jellyfin', {
        ...change.setting('jellyfin'),
        template_id: m.jellyfin(COPIER).id as never,
      }),
    );
    expect(await run(m.copy(COPIER, [COPIER, COPIER]))).toMatchObject({
      code: 'protected_account',
    });
    expect(m.writes()).toEqual([]);
  });

  it('that is not the chosen template, also while no reading has marked that one', async () => {
    m.work.records.change((change) =>
      change.saveSetting('jellyfin', {
        ...change.setting('jellyfin'),
        template_id: m.jellyfin(COPIER).id as never,
      }),
    );
    expect(m.record('jellyfin', COPIER).protected).toBe(false);
    const id = m.copy(COPIER, [COPIER, COPIER]);
    expect(await run(id)).toMatchObject({ state: 'stopped', code: 'protected_account' });
    expect(m.stopped(id)).toMatchObject({
      facts: { account: { server: 'jellyfin', name: COPIER } },
    });
    // Our own records say so, before a file is opened or a server is asked.
    expect(m.work.steps(id)).toEqual([]);
    expect(m.files.opened).toEqual([]);
    const asked = m.work.world.calls.filter(({ service }) => service === 'jellyfin');
    expect(asked.filter(({ call }) => ['marks', 'set_marks'].includes(call))).toEqual([]);
    expect(m.writes()).toEqual([]);
  });

  it('that is turned off just before the first mark, and then into none', async () => {
    const list = m.fault('jellyfin', 'contract', {
      kind: 'meanwhile',
      when: 'after',
      do: () => (m.jellyfin(COPIER).policy.IsDisabled = true),
    });
    const id = m.copy(COPIER, [COPIER, COPIER]);
    expect(await run(id)).toMatchObject({ code: 'jellyfin_not_ready' });
    expect(list.hits).toBe(1);
    expect(m.work.records.steps(id)).toMatchObject([
      { state: 'waiting', sent_at: null, facts: { copy: null } },
    ]);
    expect(m.work.work(id).facts.files).toBeNull();
    expect(m.writes()).toEqual([]);
  });

  it('that was renamed, because its ID is what counts', async () => {
    m.jellyfin(COPIER).name = 'juniper_tree';
    m.emby(COPIER).name = 'juniper_berry';
    const id = m.copy(COPIER, [COPIER, COPIER]);
    expect(await run(id)).toMatchObject({ state: 'done' });
    expectCopied('juniper_berry', 'juniper_tree');
  });

  it('and none if the account is unlinked while its history is read', async () => {
    m.files.meanwhile = () =>
      m.work.records.change((change) => change.unlinkAccount(m.id('jellyfin', COPIER)));
    expect(await run(m.copy(COPIER, [COPIER, COPIER]))).toMatchObject({ code: 'not_linked' });
    expect(m.writes()).toEqual([]);
  });

  it.each(['before the first mark', 'after the first mark'])(
    'and no further mark if both accounts are linked to another person %s',
    async (when) => {
      withMany();
      m.fault('jellyfin', when.startsWith('before') ? 'contract' : 'set_marks', {
        kind: 'meanwhile',
        when: 'after',
        do: () =>
          m.work.records.change((change) => {
            for (const server of ['emby', 'jellyfin'] as const) {
              change.unlinkAccount(m.id(server, MOVER));
              change.linkAccount(m.id(server, MOVER), m.work.person('pepper_moth').id, 1);
            }
          }),
      });
      const id = m.copy(MOVER, [MOVER, MOVER]);
      expect((await run(id)).state).toBe('stopped');
      expect(m.work.work(id).code).toMatch(/^(not_linked|changed)$/);
      // Marks that were on their way when it changed cannot be called back. The others are not sent.
      const written = m.writes('set_marks').length;
      if (when.startsWith('before')) expect(written).toBe(0);
      else
        expect(written).toBeLessThan(
          new Set([...m.expected(MOVER), ...m.expected(MOVER, 'IsFavorite')]).size,
        );
      expect(m.record('jellyfin', MOVER)).toMatchObject({ copied_at: null, copied_from: null });
    },
  );

  it('and does not count when a link went away in the last moment', async () => {
    m.hooks.copied = () =>
      m.work.records.change((change) => change.unlinkAccount(m.id('jellyfin', COPIER)));
    const id = m.copy(COPIER, [COPIER, COPIER]);
    expect(await run(id)).toMatchObject({ state: 'stopped', code: 'changed' });
    m.hooks.copied = null;
    expect(m.record('jellyfin', COPIER)).toMatchObject({
      copied_at: null,
      copied_from: null,
      copy_facts: { end: 'changed' },
    });
    expect(m.work.records.steps(id)).toMatchObject([
      { state: 'done', facts: { copy: { end: 'changed' } } },
    ]);
  });
});

// --- copying again -------------------------------------------------------------------------------

describe('a copy', () => {
  it('changes only marks, makes nothing, and sends nobody a message', async () => {
    const before = structuredClone({ ...m.jellyfin(COPIER), marks: null });
    const emby = structuredClone(m.emby(COPIER));
    const id = m.copy(COPIER, [COPIER, COPIER]);
    expect(await run(id)).toMatchObject({ state: 'done' });
    expectCopied(COPIER);
    expect(structuredClone({ ...m.jellyfin(COPIER), marks: null })).toEqual(before);
    expect(m.emby(COPIER)).toEqual(emby);
    expect(new Set(m.writes().map(({ call }) => call))).toEqual(new Set(['set_marks']));
    expect(m.work.delivered(COPIER)).toEqual([]);
  });

  it('adds the second time only what is new, and takes nothing away', async () => {
    m.jellyfin(COPIER).marks.set(
      m.work.world.jellyfin.state.titles.find(({ Name }) => Name === 'The jolly anchor 10')!.Id,
      { Played: true, PlayCount: 3 },
    );
    await run(m.copy(COPIER, [COPIER, COPIER]));
    const first = m.writes('set_marks').length;
    m.watch(COPIER, 'The ivory anchor 9');
    m.files.night();
    expect(await run(m.copy(COPIER, [COPIER, COPIER]))).toMatchObject({ state: 'done' });
    expect(m.writes('set_marks')).toHaveLength(first + 1);
    expect(m.marked(COPIER)).toEqual(
      expect.arrayContaining(['The ivory anchor 9', 'The jolly anchor 10']),
    );
    expect(copyFacts(COPIER)!.counts).toMatchObject({ copied: 1, not_written: 0 });
  });

  it('is also possible after Emby is off', async () => {
    m.emby(COPIER).policy.IsDisabled = true;
    expect(await run(m.copy(COPIER, [COPIER, COPIER]))).toMatchObject({ state: 'done' });
    expectCopied(COPIER);
  });

  it('is refused to somebody whose plan does not cover the account', async () => {
    m.linkBoth('driftwood', 'old_tide');
    m.jellyfin('driftwood').policy.IsDisabled = false;
    const id = m.copy('old_tide', ['driftwood', 'driftwood']);
    expect(await run(id)).toMatchObject({ code: 'not_allowed_on' });
    m.work.keep('old_tide', 'free');
    await m.tryAgain(id);
    expect(m.work.work(id)).toMatchObject({ state: 'done' });
  });

  it('uses the same two files to its end, and they are kept so long', async () => {
    m.work.keep('fenwick', 'free');
    m.work.world.jellyfin.state.add({ name: 'fenwick_2' });
    m.work.read('jellyfin');
    m.linkBoth('fenwick', 'fenwick', 1);
    m.linkBoth('fenwick_2', 'fenwick', 2);
    m.files.night();
    const id = m.copy('fenwick', ['fenwick', 'fenwick'], ['fenwick_2', 'fenwick_2']);
    m.hooks.copied = () => {
      m.hooks.copied = null;
      expect(m.work.records.filesInUse()).toEqual(new Set(['history-2', 'items-2']));
      m.files.night();
    };
    expect(await run(id)).toMatchObject({ state: 'done' });
    expect(new Set(m.files.opened.map(({ file }) => file))).toEqual(
      new Set(['history-2', 'items-2']),
    );
    expect(m.work.records.filesInUse()).toEqual(new Set());
  });
});

// --- copies that are not clean -------------------------------------------------------------------

describe('a copy that is not clean', () => {
  /** What goes wrong, and how the copy ends with it. */
  const cases: [CopyEnd, string, () => void][] = [
    [
      'copy_incomplete',
      'one mark was refused',
      () => void m.fault('jellyfin', 'set_marks', { kind: 'status', status: 403 }, { skip: 2 }),
    ],
    [
      'nothing_copied',
      'no title matched',
      () => {
        for (const title of m.work.world.jellyfin.state.titles)
          Object.assign(title, {
            ProviderIds: { Tmdb: `other ${title.Id}` },
            Path: `/x/${title.Id}`,
          });
        m.files.night();
      },
    ],
    [
      'changed',
      'a permission changed in the middle',
      () => {
        // A library of more than 100 titles has the check in the middle; here it is the link.
        m.fault('jellyfin', 'set_marks', {
          kind: 'meanwhile',
          when: 'after',
          do: () => m.work.records.change((change) => change.unlinkAccount(m.id('emby', COPIER))),
        });
      },
    ],
  ];

  it.each(cases)('because %s: %s', async (end, _, happens) => {
    happens();
    const id = m.copy(COPIER, [COPIER, COPIER]);
    expect(await run(id)).toMatchObject({ state: 'stopped', code: end });
    expect(m.work.steps(id)).toEqual(['copy done']);
    expect(copyFacts(COPIER)).toMatchObject({ end });
    expect(m.record('jellyfin', COPIER)).toMatchObject({ copied_at: null, copied_from: null });
    expect(counts(COPIER)).toBe(false);
    expect(m.work.history(COPIER)).toEqual(
      expect.arrayContaining(['history_copied', 'work_ended']),
    );
    // It has started, so the way on is new work.
    expect(await m.tryAgain(id)).toMatchObject({ ok: false, refusal: { code: 'changed' } });
  });

  it('says exactly what was copied, and a new one brings the rest', async () => {
    m.fault('jellyfin', 'set_marks', { kind: 'status', status: 403 }, { skip: 2 });
    const id = m.copy(COPIER, [COPIER, COPIER]);
    await run(id);
    const { from: _from, ...copy } = copyFacts(COPIER)!;
    expect(m.stopped(id)).toEqual({
      code: 'copy_incomplete',
      facts: {
        pair: { emby: m.id('emby', COPIER), jellyfin: m.id('jellyfin', COPIER) },
        copy,
      },
    });
    const applied = m.writes('set_marks').filter((write) => write.applied).length;
    expect(copy.counts.copied).toBe(applied);
    expect(copy.counts.not_written).toBeGreaterThan(0);
    expect(await run(m.copy(COPIER, [COPIER, COPIER]))).toMatchObject({ state: 'done' });
    expectCopied(COPIER);
  });

  it('leaves an earlier clean one behind that no longer counts', async () => {
    await run(m.copy(COPIER, [COPIER, COPIER]));
    expect(counts(COPIER)).toBe(true);
    m.watch(COPIER, 'The ivory anchor 9');
    m.files.night();
    m.fault('jellyfin', 'set_marks', { kind: 'status', status: 403 });
    expect(await run(m.copy(COPIER, [COPIER, COPIER]))).toMatchObject({
      code: 'copy_incomplete',
    });
    expect(counts(COPIER)).toBe(false);
  });

  it('because Jellyfin says in the middle that single marks are not safe', async () => {
    // The question before the copy is answered with yes, the one of the copy itself with no.
    m.fault('jellyfin', 'contract', {
      kind: 'meanwhile',
      when: 'after',
      do: () => (m.work.world.jellyfin.state.safe_marks = false),
    });
    const id = m.copy(COPIER, [COPIER, COPIER]);
    expect(await run(id)).toMatchObject({ state: 'stopped', code: 'marks_not_safe' });
    expect(m.stopped(id)).toMatchObject({ facts: { pair: { emby: m.id('emby', COPIER) } } });
    expect(m.writes()).toEqual([]);
    expect(counts(COPIER)).toBe(false);
  });

  it('is `library_changed` when a title is another one by now, and nothing was written', async () => {
    await m.work.close();
    await start({ reopens: true });
    const title = m.work.world.jellyfin.state.titles.find(({ Name }) => Name === 'Watch 1')!;
    title.Path = '/library/tv/elsewhere.mkv';
    const id = m.copy(COPIER, [COPIER, COPIER]);
    expect(await run(id)).toMatchObject({ state: 'stopped', code: 'library_changed' });
    expect(m.writes()).toEqual([]);
    // Nothing was sent, so the same work goes on with the files of the next night.
    m.files.night();
    await m.tryAgain(id);
    expect(m.work.work(id)).toMatchObject({ state: 'done' });
    expectCopied(COPIER);
  });
});

// --- every step, crossed with what can come of it ------------------------------------------------

/** Lets everything end that a reading or some time can end. */
async function untilItEnds(id: WorkId): Promise<void> {
  for (let n = 0; n < 12 && m.work.work(id).finished_at === null; n++) await m.work.later(MINUTE);
}

describe('every step of a move', () => {
  const steps = ['make_account', 'apply_template', 'copy', 'send_login'] as const;

  describe.each(steps)('%s', (action) => {
    it('goes on after the process was killed before it was sent', async () => {
      const held = m.work.stall(action, 'before');
      const id = m.move(MOVER, [MOVER, 1]);
      m.work.engine.run();
      await held;
      await m.work.restart();
      await untilItEnds(id);
      const { state, code } = m.work.work(id);
      const sent = m.writes('set_marks');
      switch (action) {
        // Nothing arrived. That is certain after five minutes, and the owner tries again.
        case 'make_account':
        case 'apply_template':
          expect({ state, code }).toEqual({ state: 'stopped', code: 'no_effect' });
          await m.tryAgain(id);
          expect(m.work.work(id).state).toBe('done');
          return expectMoved();
        // A read shows that nothing is there. It is never sent again by itself.
        case 'copy':
          expect({ state, code }).toEqual({ state: 'stopped', code: 'copy_incomplete' });
          expect(sent).toEqual([]);
          expect(await m.tryAgain(id)).toMatchObject({ ok: false });
          expect(await run(m.copy(MOVER, [MOVER, MOVER]))).toMatchObject({ state: 'done' });
          return expectCopied(MOVER);
        case 'send_login':
          expect(state).toBe('done');
          expect(m.work.login(MOVER)).toBe('unknown');
          expect(m.work.delivered(MOVER)).toEqual([]);
          return expectCopied(MOVER);
      }
    });

    it('is not sent again when its result cannot be saved, nor after a restart', async () => {
      m.work.failAfter(action);
      const id = m.move(MOVER, [MOVER, 1]);
      await m.work.settle();
      await m.work.restart();
      await untilItEnds(id);
      expect(m.work.work(id).state).toBe('done');
      if (action !== 'send_login') return expectMoved();
      // It arrived, and nobody can know.
      expect(m.work.login(MOVER)).toBe('unknown');
      expect(m.work.delivered(MOVER)).toEqual([MOVER]);
    });

    it('goes on after the app was closed in order while it was sent', async () => {
      const call = {
        make_account: 'make_account',
        apply_template: 'set_policy',
        copy: 'set_marks',
        send_login: 'send_message',
      } as const;
      const held = m.work.world.inject({
        service: action === 'send_login' ? 'discord' : 'jellyfin',
        call: call[action],
        fault: { kind: 'hold' },
      });
      const id = m.move(MOVER, [MOVER, 1]);
      m.work.engine.run();
      await held.met;
      const closed = m.work.stop();
      held.release();
      await closed;
      await m.work.start();
      expect(m.work.work(id).code).not.toBe('stopped_by_owner');
      await untilItEnds(id);
      const { state, code } = m.work.work(id);
      if (action === 'make_account' || action === 'send_login')
        expect({ state, code }).toEqual({ state: 'done', code: null });
      else if (action === 'copy')
        expect({ state, code }).toEqual({ state: 'stopped', code: 'copy_incomplete' });
      else {
        // Part of the template is there. The step says so, and only it is done again.
        expect({ state, code }).toEqual({ state: 'stopped', code: 'changed' });
        await m.tryAgain(id);
        expect(m.work.work(id).state).toBe('done');
        expectMoved();
        again = ['set_policy']; // Because the owner asked for it.
      }
    });
  });

  it('is refused: the make and the template stop the work, and it is tried again', async () => {
    for (const [call, done] of [
      ['make_account', []],
      ['set_policy', ['make_account done']],
    ] as const) {
      const name = call === 'make_account' ? MOVER : 'cobalt';
      const emby = name === MOVER ? MOVER : 'Cobalt';
      if (name !== MOVER) m.work.link('emby', emby, name);
      m.fault('jellyfin', call, { kind: 'status', status: 403 });
      const id = m.move(name, [emby, 1]);
      expect(await run(id)).toMatchObject({ state: 'stopped', code: 'media_refused' });
      expect(m.work.steps(id).slice(0, -1)).toEqual([...done]);
      expect(
        m.writes('set_marks').filter(({ target }) => target !== m.jellyfin(COPIER).id),
      ).toHaveLength(name === MOVER ? 0 : m.writes('set_marks').length);
      await m.tryAgain(id);
      expect(m.work.work(id).state).toBe('done');
      expectCopied(emby, name);
    }
  });

  it('that is a login Discord refuses leaves the move done', async () => {
    m.work.link('emby', 'shut_door', 'shut_door');
    const id = m.move('shut_door', ['shut_door', 1]);
    expect(await run(id)).toMatchObject({ state: 'done' });
    expect(m.work.steps(id).at(-1)).toBe('send_login refused message_refused');
    expectCopied('shut_door');
    expect(m.work.login('shut_door')).toBe('refused');
  });

  it('is stopped by the owner while nothing was sent, and only then or in the copy', async () => {
    const id = m.move(MOVER, [MOVER, 1]);
    expect(m.work.engine.stop(id)).toMatchObject({ ok: true });
    expect(m.work.work(id)).toMatchObject({ state: 'stopped', code: 'stopped_by_owner' });
    expect(await m.tryAgain(id)).toMatchObject({ ok: false });
    expect(m.writes()).toEqual([]);

    const held = m.fault('jellyfin', 'set_policy', { kind: 'hold' });
    const second = m.move(MOVER, [MOVER, 1]);
    m.work.engine.run();
    await held.met;
    expect(m.work.engine.stop(second)).toMatchObject({ ok: false, refusal: { code: 'changed' } });
    held.release();
    await m.work.engine.idle();
    expectMoved();
  });
});

describe('a copy', () => {
  it('whose answers are lost is settled by its second read', async () => {
    m.fault('jellyfin', 'set_marks', { kind: 'lost' }, { times: 2, skip: 1 });
    const id = m.copy(COPIER, [COPIER, COPIER]);
    expect(await run(id)).toMatchObject({ state: 'done' });
    expectCopied(COPIER);
  });

  /** Every mark is written, and from then on no title can be read. */
  async function unread(id: WorkId) {
    let down: ReturnType<typeof m.fault> | null = null;
    m.fault('jellyfin', 'set_marks', {
      kind: 'meanwhile',
      when: 'after',
      do: () =>
        (down = m.fault('jellyfin', 'marks', { kind: 'status', status: 503 }, { times: Infinity })),
    });
    await m.work.settle();
    expect(m.work.work(id).state).toBe('checking');
    return down!;
  }

  it('that could not be read back is not known, and is read until it is', async () => {
    const id = m.copy(COPIER, [COPIER, COPIER]);
    const down = await unread(id);
    expect(m.work.steps(id)).toEqual(['copy unknown result_unknown']);
    expect(copyFacts(COPIER)).toMatchObject({ end: 'result_unknown' });
    expect(counts(COPIER)).toBe(false);
    const written = m.writes('set_marks').length;
    // Neither by itself, nor by "Try again", nor after a restart.
    await m.work.later(MINUTE);
    expect(await m.tryAgain(id)).toMatchObject({ ok: false, refusal: { code: 'changed' } });
    await m.work.restart();
    await m.work.later(MINUTE);
    expect(m.work.work(id).state).toBe('checking');
    down.remove();
    await m.work.later(6 * MINUTE);
    expect(m.work.work(id).state).toBe('done');
    expect(m.writes('set_marks')).toHaveLength(written);
    expectCopied(COPIER);
    expect(m.work.history(COPIER)).toEqual(['history_copied']);
  });

  it('that is not known can be left, and does not count', async () => {
    await run(m.copy(COPIER, [COPIER, COPIER]));
    m.watch(COPIER, 'The ivory anchor 9');
    m.files.night();
    const id = m.copy(COPIER, [COPIER, COPIER]);
    const down = await unread(id);
    m.leave(id);
    expect(m.work.steps(id)).toEqual(['copy unknown result_unknown']);
    expect(counts(COPIER)).toBe(false); // Not by the earlier clean one either.
    down.remove();
    // "Check" reads it after all.
    expect(await m.work.engine.check(id)).toMatchObject({ ok: true });
    await m.work.engine.idle();
    expect(m.work.work(id)).toMatchObject({ state: 'done' });
    expect(counts(COPIER)).toBe(true);
  });

  it('that was left and read later is not clean if an account is not theirs any more', async () => {
    const id = m.copy(COPIER, [COPIER, COPIER]);
    const down = await unread(id);
    m.leave(id);
    m.work.records.change((change) => change.unlinkAccount(m.id('emby', COPIER)));
    down.remove();
    await m.work.engine.check(id);
    await m.work.engine.idle();
    expect(m.work.work(id)).toMatchObject({ state: 'stopped', code: 'changed' });
    expect(m.record('jellyfin', COPIER)).toMatchObject({ copied_at: null });
  });

  it('that is read after a newer one into the same account does not replace it', async () => {
    const old = m.copy(COPIER, [COPIER, COPIER]);
    const down = await unread(old);
    m.leave(old);
    down.remove();
    m.watch(COPIER, 'The ivory anchor 9');
    m.files.night();
    m.fault('jellyfin', 'set_marks', { kind: 'status', status: 403 });
    await m.work.later(1000);
    expect(await run(m.copy(COPIER, [COPIER, COPIER]))).toMatchObject({
      code: 'copy_incomplete',
    });
    await m.work.engine.check(old);
    await m.work.engine.idle();
    // The old one was clean for its own file. What counts is the last one.
    expect(m.work.work(old)).toMatchObject({ state: 'done' });
    expect(copyFacts(COPIER)).toMatchObject({ end: 'copy_incomplete' });
    expect(counts(COPIER)).toBe(false);
  });

  it('is never clean by a newer file, from which a title that was missing is gone', async () => {
    const held = holdMark(2);
    const id = m.copy(COPIER, [COPIER, COPIER]);
    m.work.engine.run();
    await held.met;
    const killed = m.work.kill();
    held.release();
    await killed;
    const { titles } = m.work.world.jellyfin.state;
    const there = new Set([...m.marked(COPIER), ...m.marked(COPIER, 'IsFavorite')]);
    const wanted = [...m.expected(COPIER), ...m.expected(COPIER, 'IsFavorite')];
    const missing = wanted.filter((title) => !there.has(title));
    expect(missing).not.toEqual([]);
    for (const name of missing) {
      const at = titles.findIndex(({ Name }) => Name === name);
      if (at >= 0) titles.splice(at, 1);
    }
    await m.work.start();
    m.files.night();
    m.files.opened.length = 0;
    for (let n = 0; n < 8; n++) await m.work.later(MINUTE);
    expect(m.work.work(id).state).not.toBe('done');
    expect(copyFacts(COPIER)!.end).not.toBe('clean');
    expect(counts(COPIER)).toBe(false);
    expect(new Set(m.files.opened.map(({ file }) => file))).toEqual(
      new Set(['history-1', 'items-1']),
    );
    // The way on.
    if (m.work.work(id).finished_at === null) m.leave(id);
    expect(await run(m.copy(COPIER, [COPIER, COPIER]))).toMatchObject({ state: 'done' });
  });

  it('stays unknown when one of its two files cannot be read any more', async () => {
    const id = m.copy(COPIER, [COPIER, COPIER]);
    const down = await unread(id);
    m.files.lose('items-1');
    m.files.night();
    down.remove();
    await m.work.later(6 * MINUTE);
    expect(m.work.work(id).state).toBe('checking');
    expect(counts(COPIER)).toBe(false);
  });

  it('that fails by a fault of our own is not known, and an earlier one counts no more', async () => {
    await run(m.copy(COPIER, [COPIER, COPIER]));
    expect(counts(COPIER)).toBe(true);
    m.hooks.copied = () => {
      throw new TypeError('about somebody');
    };
    const down = m.fault(
      'jellyfin',
      'folders',
      { kind: 'status', status: 503 },
      { times: Infinity, skip: 2 }, // The two reads of the copy itself.
    );
    const id = m.copy(COPIER, [COPIER, COPIER]);
    expect(await run(id)).toMatchObject({ state: 'checking' });
    m.hooks.copied = null;
    expect(m.work.steps(id)).toEqual(['copy unknown result_unknown']);
    expect(m.work.log).toContain(`unexpected work/copy ${id} TypeError`);
    m.leave(id);
    expect(copyFacts(COPIER)).toMatchObject({ end: 'result_unknown' });
    expect(counts(COPIER)).toBe(false);
    down.remove();
  });

  it('that was clean when the app began to close is kept', async () => {
    let closing: Promise<void> | null = null;
    m.hooks.copied = () => void (closing = m.work.engine.close());
    const id = m.copy(COPIER, [COPIER, COPIER]);
    m.work.engine.run();
    await expect.poll(() => closing).not.toBeNull();
    await closing;
    m.hooks.copied = null;
    expect(m.work.records.steps(id)).toMatchObject([
      { state: 'done', facts: { copy: { end: 'clean' } } },
    ]);
    expect(counts(COPIER)).toBe(true);
    await m.work.restart();
    await m.work.settle();
    expect(m.work.work(id).state).toBe('done');
  });

  it('is stopped by the owner between two marks, with exact counts', async () => {
    withMany();
    const held = holdMark(3);
    const id = m.copy(MOVER, [MOVER, MOVER]);
    m.work.engine.run();
    await held.met;
    expect(m.work.engine.stop(id)).toMatchObject({ ok: true });
    held.release();
    await m.work.engine.idle();
    expect(m.work.work(id)).toMatchObject({ state: 'stopped', code: 'stopped_by_owner' });
    const { end, counts: titles } = copyFacts(MOVER)!;
    expect(end).toBe('stopped_by_owner');
    expect(m.stopped(id)).toMatchObject({ facts: { copy: { end, counts: titles } } });
    const written = m.writes('set_marks');
    expect(titles.copied).toBe(new Set(written.map(({ item }) => item)).size);
    expect(titles.not_written).toBeGreaterThan(0);
    expect(counts(MOVER)).toBe(false);
    // The way on is new work, and never the same again.
    await m.work.restart();
    await m.work.later(MINUTE);
    expect(m.writes('set_marks')).toHaveLength(written.length);
    expect(await m.tryAgain(id)).toMatchObject({ ok: false });
    expect(await run(m.copy(MOVER, [MOVER, MOVER]))).toMatchObject({ state: 'done' });
    expectCopied(MOVER);
  });

  it('that is stopped before its first mark has copied nothing', async () => {
    const held = m.fault('jellyfin', 'marks', { kind: 'hold' });
    const id = m.copy(COPIER, [COPIER, COPIER]);
    m.work.engine.run();
    await held.met;
    m.work.engine.stop(id);
    held.release();
    await m.work.engine.idle();
    expect(m.stopped(id)).toEqual({ code: 'stopped_by_owner', facts: { copy: null } });
    expect(m.writes()).toEqual([]);
    expect(copyFacts(COPIER)).toBeNull();
    expect(await m.tryAgain(id)).toMatchObject({ ok: false });
  });

  it.each([0, 3])(
    'stays `sent` when the app closes after %i marks, and is read at the next start',
    async (after) => {
      withMany();
      const held = holdMark(after);
      const id = m.copy(MOVER, [MOVER, MOVER]);
      m.work.engine.run();
      await held.met;
      const { records } = m.work;
      const closed = m.work.engine.close();
      held.release();
      await closed;
      expect(records.steps(id)).toMatchObject([{ state: 'sent', settled_at: null }]);
      expect(records.work(id)).toMatchObject({ state: 'running', code: null });
      const written = m.writes('set_marks').length;
      await m.work.restart();
      await untilItEnds(id);
      // Some titles are missing. That is said, and it is nobody's doing.
      expect(m.work.work(id)).toMatchObject({ state: 'stopped', code: 'copy_incomplete' });
      expect(m.work.records.steps(id)).toMatchObject([
        { state: 'done', facts: { copy: { end: 'copy_incomplete' } } },
      ]);
      expect(m.writes('set_marks')).toHaveLength(written);
      expect(await run(m.copy(MOVER, [MOVER, MOVER]))).toMatchObject({ state: 'done' });
      expectCopied(MOVER);
    },
  );

  it('that had written everything when the process was killed is clean after a restart', async () => {
    const last = m.fault(
      'jellyfin',
      'marks',
      { kind: 'hold' },
      { skip: 14 }, // The first read is one request for each title.
    );
    const id = m.copy(COPIER, [COPIER, COPIER]);
    m.work.engine.run();
    await last.met;
    const written = m.writes('set_marks').length;
    expect(written).toBeGreaterThan(0);
    const killed = m.work.kill();
    last.release();
    await killed;
    await m.work.start();
    expect(m.work.records.steps(id)).toMatchObject([{ state: 'sent' }]);
    await untilItEnds(id);
    expect(m.work.work(id).state).toBe('done');
    expect(m.writes('set_marks')).toHaveLength(written);
    expectCopied(COPIER);
  });
});

describe('two copies', () => {
  it('never run at once, whoever they are for', async () => {
    m.work.link('emby', 'fenwick', 'fenwick');
    m.work.link('jellyfin', 'fenwick', 'fenwick');
    m.files.night();
    const held = holdMark(0);
    const first = m.copy(COPIER, [COPIER, COPIER]);
    const second = m.copy('fenwick', ['fenwick', 'fenwick']);
    const third = m.move(MOVER, [MOVER, 1]);
    m.work.engine.run();
    await held.met;
    // The move has made its account meanwhile, and waits for its turn to copy.
    await expect.poll(() => m.work.steps(third)).toEqual(MOVED.slice(0, 2));
    m.work.engine.run();
    expect(m.work.work(second).state).toBe('waiting');
    expect(m.work.steps(second)).toEqual([]);
    held.release();
    await m.work.engine.idle();
    for (const id of [first, second, third]) expect(m.work.work(id).state).toBe('done');
    // All marks for one account come before the first one for the next.
    const targets = m.writes('set_marks').map(({ target }) => target);
    expect(targets.filter((target, n) => target !== targets[n - 1])).toHaveLength(3);
  });

  it('cannot be asked for by a second request for the same person', async () => {
    m.copy(COPIER, [COPIER, COPIER]);
    expect(() => m.copy(COPIER, [COPIER, COPIER])).toThrow('busy');
  });
});
