import { afterEach, describe, expect, it } from 'vitest';
import type { AccountOn, Occasion, Person } from '../server/contracts.js';
import type { ByHand, ByHandFacts, CopyEnd, NextFacts, Slot } from '../server/http/answers.js';
import type { ByHandCode, NextCode } from '../server/http/codes.js';
import { accountFact } from '../server/people/facts.js';
import { offers } from '../server/people/offers.js';
import { refuse } from '../server/refuse.js';
import {
  ago,
  cannotBeLeft,
  DISCORD_OFF,
  discordRead,
  EMBY_GONE,
  everyGiven,
  given,
  guess,
  JELLYFIN_GONE,
  lapsed,
  NO_TEMPLATE,
  off,
  OLD_FILE,
  payer,
  secondEmby,
  secondJellyfin,
  seenAgo,
  smaller,
  step,
  stranger,
  switches,
  TEMPLATE_UNUSABLE,
  twoPlans,
  work,
  type Given,
} from './fixtures/people-input.js';
import {
  copy,
  emby,
  embyId,
  jellyfin,
  jellyfinId,
  onEmby,
  onJellyfin,
  personId,
  READY,
  T0,
  T1,
  T2,
} from './fixtures/people-records.js';

const PAIR = { emby: embyId(10), jellyfin: jellyfinId(20) };
const of = (change: Given) => {
  const input = given(change);
  return offers(input[0].people[0]!, ...input);
};
const codes = (change: Given) => {
  const { needs, next, by_hand } = of(change);
  return {
    needs: needs.map((need) => need.code),
    next: next.map((one) => one.code),
    by_hand: by_hand.map((one) => one.code),
  };
};
const next = <C extends NextCode>(code: C, change: Given) =>
  of(change).next.find((one) => one.code === code)?.facts as NextFacts[C] | undefined;
const byHand = <C extends ByHandCode>(code: C, change: Given) =>
  of(change).by_hand.find((one) => one.code === code)?.facts as ByHandFacts[C] | undefined;
const ids = (accounts: readonly { readonly id: number }[] | undefined) =>
  accounts?.map((account) => account.id) ?? null;
const pairs = (
  facts:
    { readonly pairs: readonly { emby: { id: number }; jellyfin: { id: number } }[] } | undefined,
) => facts?.pairs.map((pair) => [pair.emby.id, pair.jellyfin.id]) ?? null;

const never = { copied_from: null, copied_at: null, copy_facts: null };
const fresh = (change: Partial<AccountOn<'jellyfin'>> = {}) =>
  jellyfin({ ...never, ...change } as Partial<AccountOn<'jellyfin'>>);
const ended = off('emby_ended');
const waitingLastCopy = work('end_emby', { pairs: [PAIR] }, { waits_for: 'next_emby_file' });
const lastCopySteps = [step('turn_off', 'done')];
const slots = (...which: Slot[]) => ({
  accounts: which.map((slot) => ({ slot, typed_name: null })),
});
const guessed = guess(
  accountFact(
    emby({ id: embyId(15), name: 'brook', person_id: null, slot: null, linked_by: null }),
  ),
);
const left3 = [{ person_id: personId(1), question: 'accounts_owed', fact: '3', at: T1 } as const];
const left1 = [{ person_id: personId(1), question: 'accounts_owed', fact: '1', at: T1 } as const];
const twoSlots = { people: [payer('brigantine')] };

// Over every row of every table here: what the home page offers to leave can be left.
afterEach(() => {
  expect(everyGiven().flatMap(cannotBeLeft)).toEqual([]);
});

describe('the states nobody drew (03, 3.8), and nothing to do', () => {
  it.each<[string, Given, ReturnType<typeof codes>]>([
    [
      'on Jellyfin, Emby has ended',
      { accounts: [emby(ended), jellyfin()] },
      {
        needs: [],
        next: [],
        by_hand: ['copy_once_more', 'turn_on', 'turn_off', 'keep_if_plan_ends', 'not_theirs'],
      },
    ],
    [
      'on Jellyfin and never on Emby',
      { accounts: [fresh()] },
      { needs: [], next: [], by_hand: ['turn_off', 'keep_if_plan_ends', 'not_theirs'] },
    ],
    [
      'turned off by the owner',
      { accounts: [emby(off('owner')), jellyfin(off('owner'))] },
      { needs: [], next: [], by_hand: ['turn_on', 'keep_if_plan_ends', 'not_theirs'] },
    ],
    [
      'has access, does not pay, is not free',
      { people: [stranger()], accounts: [emby(), jellyfin()] },
      { needs: [], next: [], by_hand: ['turn_off', 'give_free', 'not_theirs'] },
    ],
    [
      'upgrade, Sloop to Galleon',
      {
        people: [payer('galleon', { plan_changed_at: seenAgo(60) })],
        accounts: [emby(ended), jellyfin()],
      },
      {
        needs: ['accounts_owed'],
        next: [],
        by_hand: ['copy_once_more', 'turn_on', 'turn_off', 'keep_if_plan_ends', 'not_theirs'],
      },
    ],
    [
      'downgrade, Galleon to Sloop',
      { people: [smaller('galleon', 'sloop', 60)], accounts: [jellyfin(), secondJellyfin()] },
      { needs: ['lost_plan'], next: [], by_hand: ['keep_if_plan_ends', 'not_theirs'] },
    ],
    [
      'both accounts exist, never moved here: a copy comes first',
      { accounts: [emby(), fresh()] },
      { needs: [], next: ['copy'], by_hand: ['turn_off', 'keep_if_plan_ends', 'not_theirs'] },
    ],
    [
      'a family account with free access, turned off',
      { people: [stranger({ keep: 'free' })], accounts: [jellyfin(off('owner'))] },
      { needs: [], next: [], by_hand: ['make_accounts', 'turn_on', 'end_free', 'not_theirs'] },
    ],
    [
      'only Emby',
      { accounts: [emby()] },
      {
        needs: [],
        next: ['make_jellyfin'],
        by_hand: ['turn_off', 'keep_if_plan_ends', 'not_theirs'],
      },
    ],
    [
      'copied, and still on Emby',
      { accounts: [emby(), jellyfin()] },
      {
        needs: [],
        next: ['copy_again', 'end_emby'],
        by_hand: ['turn_off', 'keep_if_plan_ends', 'not_theirs'],
      },
    ],
    [
      'the last copy waits for its file',
      { accounts: [emby(ended), jellyfin()], work: [waitingLastCopy], steps: lastCopySteps },
      { needs: [], next: [], by_hand: ['turn_on', 'turn_off', 'keep_if_plan_ends', 'not_theirs'] },
    ],
    [
      'no plan and no account',
      { people: [stranger()] },
      { needs: [], next: [], by_hand: ['give_free'] },
    ],
  ])('%s', (_name, change, expected) => {
    expect(codes(change)).toEqual(expected);
  });

  it('each of a person’s accounts is listed, with whether it is on', () => {
    const accounts = [jellyfin(), secondJellyfin()];
    expect(ids(byHand('turn_off', { ...twoSlots, accounts })?.accounts)).toEqual([20, 21]);
    const oneOff = [jellyfin(), secondJellyfin(off('owner'))];
    expect(
      byHand('turn_off', { ...twoSlots, accounts: oneOff })?.accounts.map((a) => [a.id, a.is_on]),
    ).toEqual([
      [20, true],
      [21, false],
    ]);
    expect(ids(byHand('turn_on', { ...twoSlots, accounts: oneOff })?.accounts)).toEqual([21]);
  });
});

describe('open work and open questions', () => {
  // Without the work, everything here has a next step and actions by hand.
  const base = { accounts: [emby(), jellyfin()] };
  const copying = work('copy', { pairs: [PAIR] }, { state: 'running' });

  it.each<[string, Given, ByHandCode[]]>([
    ['waiting, nothing sent', { work: [work('copy', { pairs: [PAIR] })] }, ['stop_work']],
    [
      'waiting, one step put back',
      { work: [work('make', slots(2))], steps: [step('make_account', 'waiting')] },
      ['stop_work'],
    ],
    [
      'waiting, something was sent',
      { work: [work('make', slots(2))], steps: [step('make_account', 'done')] },
      [],
    ],
    [
      'waiting, an earlier attempt was sent',
      {
        work: [work('make', slots(2))],
        steps: [step('make_account', 'refused'), step('make_account', 'waiting', { attempt: 2 })],
      },
      [],
    ],
    ['a copy is running', { work: [copying], steps: [step('copy', 'sent')] }, ['stop_work']],
    [
      'a move is running and copies',
      {
        work: [work('move', { pairs: [PAIR] }, { state: 'running' })],
        steps: [step('copy', 'sent', { n: 3 })],
      },
      ['stop_work'],
    ],
    [
      'a move is running and makes the account',
      {
        work: [work('move', { pairs: [PAIR] }, { state: 'running' })],
        steps: [step('make_account', 'sent')],
      },
      [],
    ],
    [
      'the last copy of End Emby is running',
      {
        work: [work('end_emby', { pairs: [PAIR] }, { state: 'running' })],
        steps: [...lastCopySteps, step('copy', 'sent', { n: 3 })],
      },
      ['stop_work'],
    ],
    [
      'a turn-off is running',
      {
        work: [
          work('turn_off', { accounts: [embyId(10)], because: 'owner' }, { state: 'running' }),
        ],
      },
      [],
    ],
    ['being checked', { work: [work('copy', { pairs: [PAIR] }, { state: 'checking' })] }, []],
  ])('no next step, and at most "stop" by hand: %s', (_name, change, by_hand) => {
    expect(of(base).next).not.toEqual([]);
    expect(codes({ ...base, ...change })).toMatchObject({ next: [], by_hand });
  });

  it('names the work to stop', () => {
    expect(byHand('stop_work', { ...base, work: [copying] })).toEqual({
      work_id: 30,
      kind: 'copy',
    });
  });

  it.each<[string, Given]>([
    ['a last copy that waits', { work: [waitingLastCopy], steps: lastCopySteps }],
    [
      'held work',
      {
        work: [
          work(
            'turn_off',
            { accounts: [embyId(10)], because: 'plan' },
            {
              state: 'held',
              by: 'automatic',
              occasion: seenAgo(60) as Occasion,
            },
          ),
        ],
      },
    ],
    ['work that is done', { work: [work('copy', { pairs: [PAIR] }, { state: 'done' })] }],
    [
      'work of somebody else',
      { work: [work('copy', { pairs: [PAIR] }, { person_id: personId(2) })] },
    ],
  ])('is not open work: %s', (_name, change) => {
    const { next: steps, by_hand } = codes({ ...base, ...change });
    expect(steps).toContain('end_emby');
    expect(by_hand).toContain('turn_off');
    expect(by_hand).not.toContain('stop_work');
  });

  it.each<[string, Given]>([
    ['accounts are owed', twoSlots],
    [
      'a smaller plan',
      {
        people: [smaller('brigantine', 'sloop', 60)],
        accounts: [emby(), jellyfin(), secondEmby()],
      },
    ],
    [
      'a kept login',
      { logins: [{ account_id: jellyfinId(20), state: 'refused', changed_at: T0 }] },
    ],
    ['whose account is this', { matches: { guesses: [guessed] } }],
    [
      'work that stopped',
      { work: [work('copy', { pairs: [PAIR] }, { refusal: refuse('unexpected') })] },
    ],
  ])('no next step while a question is open: %s', (_name, change) => {
    const { needs, next: steps } = codes({ ...base, ...change });
    expect(needs).toHaveLength(1);
    expect(steps).toEqual([]);
  });

  it('a question about the app or about others holds nobody up', () => {
    const making = {
      ...base,
      matches: { rest: [guessed.account] },
      settings: { switches: switches({ make: 9 }) },
    };
    expect(codes(making)).toMatchObject({ needs: [], next: ['copy_again', 'end_emby'] });
  });
});

describe('say_whose', () => {
  it.each<[string, Given, boolean]>([
    [
      'a guess about somebody who never qualified',
      { people: [stranger()], matches: { guesses: [guessed] } },
      true,
    ],
    [
      'a guess about an account that is off',
      {
        accounts: [fresh()],
        matches: { guesses: [{ ...guessed, account: { ...guessed.account, is_on: false } }] },
      },
      true,
    ],
    ['`whose_account` asks', { accounts: [fresh()], matches: { guesses: [guessed] } }, false],
    [
      'an account of exactly their name',
      {
        people: [stranger()],
        matches: { same_name: [{ account: guessed.account, person_id: personId(1), slot: 1 }] },
      },
      true,
    ],
    [
      'a guess about somebody else',
      { people: [stranger()], matches: { guesses: [{ ...guessed, person_id: personId(2) }] } },
      false,
    ],
  ])('%s', (_name, change, offered) => {
    expect(next('say_whose', change)?.guesses.length ?? 0).toBe(offered ? 1 : 0);
  });
});

/** Whoever neither pays nor has free access gets no step that would give them something. */
const people: [string, Person, boolean][] = [
  ['pays', payer('sloop'), true],
  ['has free access', stranger({ keep: 'free' }), true],
  ['neither', stranger(), false],
];
const files: [string, Given['files'], boolean][] = [
  ['both files are current', {}, true],
  ['the Emby file is not', { history: OLD_FILE }, false],
  ['the Jellyfin file is not', { items: OLD_FILE }, false],
];

describe('make_jellyfin', () => {
  const made = (change: Given) =>
    next('make_jellyfin', change)?.accounts.map(({ emby: from, to_make }) => [
      from.id,
      to_make.slot,
      to_make.name,
    ]) ?? null;

  it.each(people)('is for whoever may have an account: %s', (_name, who, offered) => {
    expect(made({ people: [who], accounts: [emby()] })).toEqual(
      offered ? [[10, 1, 'river']] : null,
    );
  });
  it.each(files)('needs both files: %s', (_name, change, offered) => {
    expect(made({ accounts: [emby()], files: change })).toEqual(
      offered ? [[10, 1, 'river']] : null,
    );
  });

  it.each<[string, Given, [number, number, string][] | null]>([
    ['Emby is off', { accounts: [emby(off('owner'))] }, null],
    ['Emby is protected', { accounts: [emby({ protected: true })] }, null],
    ['Emby is missing', { accounts: [emby({ missing_since: T1 })] }, null],
    ['no template', { accounts: [emby()], settings: NO_TEMPLATE }, null],
    ['the template cannot be used', { accounts: [emby()], settings: TEMPLATE_UNUSABLE }, null],
    ['as many Jellyfin accounts as Emby accounts', { accounts: [emby(), fresh()] }, null],
    [
      'the second Emby account was never copied',
      { ...twoSlots, accounts: [emby(), jellyfin(), secondEmby()] },
      [[11, 2, 'river_2']],
    ],
    [
      'two Emby accounts',
      { ...twoSlots, accounts: [emby(), secondEmby()] },
      [
        [10, 1, 'river'],
        [11, 2, 'river_2'],
      ],
    ],
    [
      'only as many as are missing, each in its own slot if that is free',
      { ...twoSlots, accounts: [emby(), secondEmby(), fresh()] },
      [[11, 2, 'river_2']],
    ],
    [
      'its own slot has the Jellyfin account of another',
      {
        ...twoSlots,
        accounts: [
          emby(),
          secondEmby(),
          secondJellyfin({ copied_from: copy().from, copied_at: T1, copy_facts: copy() } as object),
        ],
      },
      [[11, 1, 'river']],
    ],
    ['the plan does not cover the slot', { accounts: [emby(), jellyfin(), secondEmby()] }, null],
    [
      'the one in a covered slot is off, the other is above the plan',
      { accounts: [emby(off('owner')), secondEmby()] },
      null,
    ],
    [
      'its own free slot comes before a slot for another',
      { people: [payer('galleon')], answers: left3, accounts: [emby(), secondEmby(), fresh()] },
      [[11, 2, 'river_2']],
    ],
    [
      'two could have one, and one is missing',
      {
        people: [payer('galleon')],
        answers: left3,
        accounts: [emby(), secondEmby(), secondJellyfin({ slot: 3 })],
      },
      [[10, 1, 'river']],
    ],
    [
      'it was copied, and a later copy from another was not clean',
      {
        ...twoSlots,
        accounts: [
          emby(),
          secondEmby(ended),
          jellyfin({
            copy_facts: copy({
              end: 'copy_incomplete',
              from: { ...copy().from, account_id: onEmby('e-river-2') },
            }),
          } as object),
        ],
      },
      null,
    ],
    [
      'the last copy from it was stopped, into an account they still have',
      {
        ...twoSlots,
        accounts: [
          emby(),
          secondEmby(ended),
          fresh({ copy_facts: copy({ end: 'stopped_by_owner' }) } as object),
        ],
      },
      null,
    ],
    [
      'another account was copied over it since, so it has none of its own again',
      {
        ...twoSlots,
        accounts: [
          emby(),
          secondEmby(ended),
          jellyfin({
            copied_from: { ...copy().from, account_id: onEmby('e-river-2') },
            copy_facts: copy({ from: { ...copy().from, account_id: onEmby('e-river-2') } }),
          } as object),
        ],
      },
      [[10, 2, 'river_2']],
    ],
  ])('%s', (_name, change, expected) => {
    expect(made(change)).toEqual(expected);
  });

  it('has the date of the Emby file', () => {
    const files = { history: READY };
    expect(next('make_jellyfin', { accounts: [emby()], files })).toEqual({
      accounts: [{ emby: accountFact(emby()), to_make: { slot: 1, name: 'river' } }],
      history_at: T0,
    });
  });
});

describe('copy', () => {
  const accounts = [emby(), fresh()];
  it.each(people)('is for whoever may have an account: %s', (_name, who, offered) => {
    expect(pairs(next('copy', { people: [who], accounts }))).toEqual(offered ? [[10, 20]] : null);
  });
  it.each(files)('needs both files: %s', (_name, change, offered) => {
    expect(pairs(next('copy', { accounts, files: change }))).toEqual(offered ? [[10, 20]] : null);
  });

  it.each<CopyEnd>([
    'stopped_by_owner',
    'copy_incomplete',
    'nothing_copied',
    'marks_not_safe',
    'library_changed',
    'result_unknown',
    'changed',
  ])('is offered again after a copy that ended as %s', (end) => {
    const refusal = refuse('stopped_by_owner', { copy: null });
    const change = {
      accounts: [emby(), jellyfin({ copy_facts: copy({ end }) } as object)],
      work: [work('copy', { pairs: [PAIR] }, { refusal })],
    };
    expect(codes(change)).toMatchObject({ needs: [], next: ['copy'] });
    expect(next('copy', change)?.pairs[0]?.last).toMatchObject({ end });
    // A clean one is not copied again as if it were the first.
    expect(codes({ ...change, accounts: [emby(), jellyfin()] }).next).not.toContain('copy');
  });

  it.each<[string, Given, [number, number][] | null]>([
    ['the Jellyfin account is off', { accounts: [emby(), fresh(off('owner'))] }, null],
    ['the Emby account is off', { accounts: [emby(off(null)), fresh()] }, [[10, 20]]],
    ['the Emby account is protected', { accounts: [emby({ protected: true }), fresh()] }, null],
    ['the Jellyfin account is protected', { accounts: [emby(), fresh({ protected: true })] }, null],
    ['the Emby account is missing', { accounts: [emby({ missing_since: T1 }), fresh()] }, null],
    ['the Jellyfin account is missing', { accounts: [emby(), fresh({ missing_since: T1 })] }, null],
    [
      'the Emby account counts as copied elsewhere',
      { ...twoSlots, accounts: [emby(), jellyfin(), secondJellyfin()] },
      null,
    ],
    [
      'the Jellyfin account counts as copied from another',
      { ...twoSlots, accounts: [emby(), secondEmby(), jellyfin()] },
      null,
    ],
    [
      'a pair beside one that counts',
      { ...twoSlots, accounts: [emby(), secondEmby(), jellyfin(), secondJellyfin()] },
      [[11, 21]],
    ],
    [
      'two on each side: the owner picks, no slot does',
      { ...twoSlots, accounts: [emby(), secondEmby(), fresh(), secondJellyfin()] },
      [
        [10, 20],
        [10, 21],
        [11, 20],
        [11, 21],
      ],
    ],
    [
      'a last copy is waiting',
      {
        ...twoSlots,
        accounts: [emby(ended), secondEmby(), jellyfin(), secondJellyfin()],
        work: [waitingLastCopy],
        steps: lastCopySteps,
      },
      null,
    ],
  ])('%s', (_name, change, expected) => {
    expect(pairs(next('copy', change))).toEqual(expected);
  });
});

describe('copy_again and end_emby', () => {
  const accounts = [emby(), jellyfin()];
  const both = (change: Given) => [
    pairs(next('copy_again', change)),
    pairs(next('end_emby', change)),
  ];
  const yes = [[10, 20]];

  it.each(people)('are for whoever may have an account: %s', (_name, who, offered) => {
    expect(both({ people: [who], accounts })).toEqual(offered ? [yes, yes] : [null, null]);
  });
  it.each(files)('need both files: %s', (_name, change, offered) => {
    expect(both({ accounts, files: change })).toEqual(offered ? [yes, yes] : [null, null]);
  });

  it.each<[string, Given, unknown, unknown]>([
    ['Emby is off', { accounts: [emby(off('owner')), jellyfin()] }, null, null],
    ['Emby is missing', { accounts: [emby({ missing_since: T1 }), jellyfin()] }, null, null],
    ['Emby is protected', { accounts: [emby({ protected: true }), jellyfin()] }, null, null],
    ['Jellyfin is off', { accounts: [emby(), jellyfin(off('owner'))] }, null, null],
    ['Jellyfin is not set up', { accounts: [emby(), jellyfin({ set_up_at: null })] }, yes, null],
    ['the pair does not count as copied', { accounts: [emby(), fresh()] }, null, null],
    [
      'the last copy was not clean',
      { accounts: [emby(), jellyfin({ copy_facts: copy({ end: 'copy_incomplete' }) } as object)] },
      null,
      null,
    ],
    [
      'the last copy of the other pair is waiting',
      {
        ...twoSlots,
        accounts: [emby(), jellyfin(), secondEmby(ended), secondJellyfin()],
        work: [
          work(
            'end_emby',
            { pairs: [{ emby: embyId(11), jellyfin: jellyfinId(21) }] },
            { waits_for: 'next_emby_file' },
          ),
        ],
        steps: lastCopySteps,
      },
      null,
      yes,
    ],
  ])('%s', (_name, change, again, end) => {
    expect(both(change)).toEqual([again, end]);
  });

  it('state both accounts, the last copy and the date of the Emby file', () => {
    const history = { ...READY, made_at: ago(60) } as typeof READY;
    expect(next('end_emby', { accounts, files: { history } })).toEqual({
      pairs: [
        {
          emby: accountFact(accounts[0] as AccountOn<'emby'>),
          jellyfin: accountFact(accounts[1] as AccountOn<'jellyfin'>),
          copied_at: T1,
          last: { end: 'clean', at: T1, history_at: T0, counts: copy().counts },
        },
      ],
      history_at: ago(60),
    });
  });
});

describe('by hand', () => {
  const answers = [
    { person_id: personId(1), question: 'accounts_owed', fact: '2', at: T1 } as const,
  ];
  const make = (change: Given) =>
    byHand('make_accounts', change)?.to_make.map(({ slot, name }) => [slot, name]) ?? null;

  it.each<[string, Given, unknown]>([
    ['`accounts_owed` asks', twoSlots, null],
    [
      '`accounts_owed` was left',
      { ...twoSlots, answers },
      [
        [1, 'river'],
        [2, 'river_2'],
      ],
    ],
    ['accounts are unanswered', { matches: { rest: [guessed.account] } }, [[1, 'river']]],
    [
      'free access has room for three',
      { people: [stranger({ keep: 'free' })], accounts: [fresh()] },
      [
        [2, 'river_2'],
        [3, 'river_3'],
      ],
    ],
    ['neither a plan nor free access', { people: [stranger()] }, null],
    ['as many as the plan allows', { accounts: [fresh()] }, null],
    ['no template', { ...twoSlots, answers, settings: NO_TEMPLATE }, null],
    ['the template cannot be used', { ...twoSlots, answers, settings: TEMPLATE_UNUSABLE }, null],
    ['only Emby, and both files are current', { accounts: [emby()] }, null],
    [
      'only Emby, and no current Emby file',
      { accounts: [emby()], files: { history: OLD_FILE } },
      [[1, 'river']],
    ],
    [
      'only Emby, and no current Jellyfin file',
      { accounts: [emby()], files: { items: OLD_FILE } },
      [[1, 'river']],
    ],
    [
      'only Emby in a slot the plan does not cover',
      { accounts: [fresh(), secondEmby()], files: { history: OLD_FILE } },
      null,
    ],
    [
      'only Emby without a file, and an empty slot',
      { ...twoSlots, answers, accounts: [emby()], files: { history: OLD_FILE } },
      [
        [1, 'river'],
        [2, 'river_2'],
      ],
    ],
  ])('make_accounts: %s', (_name, change, expected) => {
    expect(make(change)).toEqual(expected);
  });

  const over = [emby(ended), jellyfin()];
  it.each<[string, Given, boolean]>([
    ['Emby has ended', { accounts: over }, true],
    ['Emby is on', { accounts: [emby(), jellyfin()] }, false],
    ['Emby was turned off by the owner', { accounts: [emby(off('owner')), jellyfin()] }, false],
    ['the pair does not count as copied', { accounts: [emby(ended), fresh()] }, false],
    ['the Jellyfin account is off', { accounts: [emby(ended), jellyfin(off('owner'))] }, false],
    [
      'a last copy is waiting',
      { accounts: over, work: [waitingLastCopy], steps: lastCopySteps },
      false,
    ],
    ['no current Emby file', { accounts: over, files: { history: OLD_FILE } }, false],
    ['no current Jellyfin file', { accounts: over, files: { items: OLD_FILE } }, false],
    ['neither a plan nor free access', { people: [stranger()], accounts: over }, false],
  ])('copy_once_more: %s', (_name, change, offered) => {
    expect(pairs(byHand('copy_once_more', change))).toEqual(offered ? [[10, 20]] : null);
  });

  describe('copy_once_more, and when the Emby file was made', () => {
    const second = secondJellyfin({
      copied_from: { ...copy().from, account_id: onEmby('e-river-2') },
      copied_at: T1,
      copy_facts: copy({ from: { ...copy().from, account_id: onEmby('e-river-2') } }),
    } as Partial<AccountOn<'jellyfin'>>);
    /** Both ended, 10 at `T1` and 11 at `T2`. */
    const accounts = [emby(ended), secondEmby({ ...ended, off_at: T2 }), jellyfin(), second];
    const offered = (made_at: string, more: Given = {}) =>
      pairs(
        byHand('copy_once_more', {
          ...twoSlots,
          accounts,
          files: { history: { ...READY, made_at } as typeof READY },
          ...more,
        }),
      );

    it.each<[string, string, number[][] | null]>([
      ['before both went off', T0, null],
      ['at the moment the first went off', T1, null],
      ['directly after that', '2030-01-02T00:00:00.001Z', [[10, 20]]],
      ['at the moment the second went off', T2, [[10, 20]]],
      [
        'after both went off',
        ago(60),
        [
          [10, 20],
          [11, 21],
        ],
      ],
    ])('is asked for each pair: made %s', (_name, made_at, expected) => {
      expect(offered(made_at)).toEqual(expected);
    });

    it('is not offered when nobody knows when the account went off', () => {
      const unknown = [emby({ ...ended, off_at: null }), jellyfin()];
      expect(offered(ago(60), { accounts: unknown })).toBeNull();
    });

    const waits = (id: number, emby: number, jellyfin: number) =>
      work(
        'end_emby',
        { pairs: [{ emby: embyId(emby), jellyfin: jellyfinId(jellyfin) }] },
        { id, waits_for: 'next_emby_file' },
      );
    it.each([
      ['both wait', [waits(30, 10, 20), waits(31, 11, 21)]],
      ['only the first waits', [waits(30, 10, 20)]],
      ['only the second waits', [waits(31, 11, 21)]],
      ['the first has ended', [{ ...waits(30, 10, 20), state: 'done' }, waits(31, 11, 21)]],
    ])('waits with every other copy while any last copy does: %s', (_name, waiting) => {
      const change = { work: waiting as Given['work'] };
      expect(offered(ago(60), change)).toBeNull();
      const on = { ...twoSlots, accounts: [emby(), secondEmby(), jellyfin(), secondJellyfin()] };
      expect(codes(on).next).toEqual(['copy', 'copy_again', 'end_emby']);
      expect(codes({ ...on, ...change }).next).toEqual(['end_emby']);
    });
  });

  it('turn_on says of each account why it is off', () => {
    const accounts = [
      emby(ended),
      jellyfin(off('owner')),
      secondEmby(off('plan')),
      secondJellyfin(off(null)),
    ];
    const who = [stranger({ keep: 'free' })];
    const offered = byHand('turn_on', { people: who, accounts })?.accounts;
    expect(offered?.map(({ id, off: why }) => [id, why])).toEqual([
      [10, 'emby_ended'],
      [20, 'owner'],
      [11, 'plan'],
      [21, 'somebody_else'],
    ]);
  });

  it.each<[string, Given, number[] | null]>([
    ['everything is on', { accounts: [emby(), jellyfin()] }, null],
    [
      'neither a plan nor free access',
      { people: [stranger()], accounts: [jellyfin(off('owner'))] },
      null,
    ],
    ['`qualifies_again` offers it', { accounts: [emby(ended), jellyfin(off('plan'))] }, [10]],
    ['`paid_but_off` offers it', { accounts: [emby(off('owner')), jellyfin(off(null))] }, [10]],
    [
      '`paid_but_off` was left',
      {
        accounts: [jellyfin(off(null))],
        answers: [{ person_id: personId(1), question: 'paid_but_off', fact: 'sloop', at: T1 }],
      },
      [20],
    ],
    ['above the plan', { accounts: [jellyfin(), secondJellyfin(off('owner'))] }, null],
    ['Emby is not connected', { accounts: [emby(off('owner'))], settings: EMBY_GONE }, null],
    ['protected', { accounts: [jellyfin({ ...off('owner'), protected: true })] }, null],
    ['missing', { accounts: [jellyfin({ ...off('owner'), missing_since: T1 })] }, null],
  ])('turn_on: %s', (_name, change, expected) => {
    expect(ids(byHand('turn_on', change)?.accounts)).toEqual(expected);
  });

  it.each<[string, Given, number[] | null]>([
    ['on', { accounts: [emby(), jellyfin()] }, [10, 20]],
    ['protected', { accounts: [emby({ protected: true }), jellyfin()] }, [20]],
    ['only a protected one', { accounts: [jellyfin({ protected: true })] }, null],
    ['one was off at the last reading', { accounts: [emby(ended), jellyfin()] }, [10, 20]],
    ['all were off', { accounts: [emby(ended), jellyfin(off('owner'))] }, null],
    [
      'only a protected one was on',
      { accounts: [emby({ protected: true }), jellyfin(off('owner'))] },
      null,
    ],
    ['missing', { accounts: [emby({ missing_since: T1 }), jellyfin()] }, [20]],
    ['Emby is not connected', { accounts: [emby(), jellyfin()], settings: EMBY_GONE }, [10, 20]],
    ['`lost_plan` offers it', { people: [lapsed(60)], accounts: [jellyfin()] }, null],
    ['the loss is not confirmed yet', { people: [lapsed(5)], accounts: [jellyfin()] }, [20]],
  ])('turn_off: %s', (_name, change, expected) => {
    expect(ids(byHand('turn_off', change)?.accounts)).toEqual(expected);
  });

  it.each<[string, Given]>([
    ['a chosen role is missing', { readings: discordRead({ code: 'role_missing' }) }],
    ['the baseline is erased', { readings: discordRead({ baseline_at: null }) }],
    ['Discord is switched off', { settings: DISCORD_OFF }],
    ['Discord refused the last reading', { readings: discordRead({ code: 'discord_refused' }) }],
  ])('turn_off: `lost_plan` asks and cannot offer it, because %s', (_name, unclear) => {
    const lost = { people: [lapsed(60)], accounts: [emby(), jellyfin()] };
    expect(codes(lost).needs).toEqual(['lost_plan']);
    expect(codes(lost).by_hand).not.toContain('turn_off');
    expect(codes({ ...lost, ...unclear }).needs).toEqual(['lost_plan']);
    expect(ids(byHand('turn_off', { ...lost, ...unclear })?.accounts)).toEqual([10, 20]);
    // Free access is an answer of the question all the time.
    expect(codes({ ...lost, ...unclear }).by_hand).not.toContain('give_free');
  });

  const three = [
    jellyfin(),
    secondJellyfin(),
    secondJellyfin({ id: jellyfinId(22), slot: 3, ...off('owner') }),
  ];
  const mixed = [emby(ended), jellyfin(off('plan')), secondJellyfin()];
  it.each<[string, Given, ByHand[]]>([
    [
      'no plan: what their plan had turned off comes on',
      { people: [stranger()], accounts: mixed },
      [{ code: 'give_free', facts: { turns_on: [accountFact(mixed[1]!)] } }],
    ],
    ['no plan, and `lost_plan` asks', { people: [lapsed(60)], accounts: [jellyfin()] }, []],
    [
      'a plan, and nothing to turn on',
      { accounts: [jellyfin()] },
      [{ code: 'keep_if_plan_ends', facts: { turns_on: [] } }],
    ],
    [
      'a smaller plan: what it had turned off comes on',
      {
        people: [smaller('galleon', 'sloop', 60)],
        accounts: [jellyfin(), secondJellyfin(off('plan'))],
      },
      [
        {
          code: 'keep_if_plan_ends',
          facts: { turns_on: [accountFact(secondJellyfin(off('plan')))] },
        },
      ],
    ],
    [
      'free access and a plan: ending it turns nothing off',
      { people: [payer('sloop', { keep: 'free' })], accounts: [jellyfin()] },
      [{ code: 'end_free', facts: { turns_off: [] } }],
    ],
    [
      'free access without a plan: ending it turns off all, whatever was read',
      { people: [stranger({ keep: 'free' })], accounts: mixed },
      [{ code: 'end_free', facts: { turns_off: mixed.map((a) => accountFact(a)) } }],
    ],
    [
      'free access and a plan for one: ending it turns off slots 2 and 3',
      { people: [payer('sloop', { keep: 'free' })], accounts: three },
      [{ code: 'end_free', facts: { turns_off: three.slice(1).map((a) => accountFact(a)) } }],
    ],
    [
      'ending it also turns off an account of a server that is not connected',
      {
        people: [stranger({ keep: 'free' })],
        accounts: [emby(), jellyfin({ protected: true }), secondJellyfin({ missing_since: T1 })],
        settings: EMBY_GONE,
      },
      [{ code: 'end_free', facts: { turns_off: [accountFact(emby())] } }],
    ],
    [
      'giving it turns on nothing on a server that is not connected',
      { people: [stranger()], accounts: [emby(off('plan'))], settings: EMBY_GONE },
      [{ code: 'give_free', facts: { turns_on: [] } }],
    ],
  ])('free access: %s', (_name, change, expected) => {
    const about = ['give_free', 'keep_if_plan_ends', 'end_free'];
    expect(of(change).by_hand.filter(({ code }) => about.includes(code))).toEqual(expected);
  });

  it('not_theirs names every linked account, also one that nothing else may touch', () => {
    const accounts = [emby({ protected: true }), jellyfin({ missing_since: T1 })];
    expect(ids(byHand('not_theirs', { accounts })?.accounts)).toEqual([10, 20]);
    expect(byHand('not_theirs', {})).toBeUndefined();
  });
});

describe('a template that is linked to somebody since before it was chosen', () => {
  // No reading has marked it yet, so only its ID says that it is protected.
  const template = (change: Partial<AccountOn<'jellyfin'>>) =>
    secondJellyfin({ ...change, account_id: onJellyfin('j-template') } as Partial<
      AccountOn<'jellyfin'>
    >);
  const cases: [string, Partial<AccountOn<'jellyfin'>>, Given['settings']][] = [
    ['on and usable', {}, {}],
    ['off, by the owner', off('owner'), TEMPLATE_UNUSABLE],
    ['off, by the plan', off('plan'), TEMPLATE_UNUSABLE],
    ['off, by somebody else', off(null), TEMPLATE_UNUSABLE],
    ['on in the last list, and not usable', {}, TEMPLATE_UNUSABLE],
  ];
  it.each(cases)('is in no offer to turn on or off, or to copy: %s', (_name, state, settings) => {
    const free = { people: [stranger({ keep: 'free' })], settings };
    const beside = (other: AccountOn<'jellyfin'>) => ({
      ...free,
      accounts: [emby(), other, template(state)],
    });
    expect(ids(byHand('turn_off', beside(jellyfin()))?.accounts)).toEqual([10, 20]);
    expect(ids(byHand('end_free', beside(jellyfin()))?.turns_off)).toEqual([10, 20]);
    expect(ids(byHand('turn_on', beside(jellyfin(off('owner'))))?.accounts)).toEqual([20]);
    const lost = { ...beside(jellyfin(off('plan'))), people: [stranger()] };
    expect(ids(byHand('give_free', lost)?.turns_on)).toEqual([20]);
    expect(pairs(next('copy', beside(fresh())))).toEqual([[10, 20]]);

    const alone = { ...free, accounts: [emby(), template(state)] };
    expect(byHand('turn_on', alone)).toBeUndefined();
    expect(next('copy', alone)).toBeUndefined();
    expect(codes({ ...alone, accounts: [template(state)] }).by_hand).not.toContain('turn_off');
    // Nor to end Emby for it, although its own copy counts.
    const copied = { ...template(state), copied_at: T1, copied_from: jellyfin().copied_from };
    const pair = [emby(), { ...copied, copy_facts: copy() } as AccountOn<'jellyfin'>];
    for (const code of ['copy_again', 'end_emby'] as const)
      expect(next(code, { ...free, accounts: pair })).toBeUndefined();
    // It can still be said that it is not theirs, which changes nothing on a server.
    expect(ids(byHand('not_theirs', alone)?.accounts)).toEqual([10, 21]);
  });
});

describe('a server that is not connected', () => {
  it.each<[string, Given]>([
    ['copy', { accounts: [emby(), fresh()] }],
    ['copy_again and end_emby', { accounts: [emby(), jellyfin()] }],
    ['make_jellyfin', { accounts: [emby()] }],
  ])('gets no %s', (_name, change) => {
    expect(of(change).next).not.toEqual([]);
    expect(of({ ...change, settings: EMBY_GONE }).next).toEqual([]);
  });

  it('gets no new account, neither as the next step nor by hand', () => {
    const only = { accounts: [emby()] };
    expect(codes(only).next).toEqual(['make_jellyfin']);
    expect(codes({ ...only, settings: JELLYFIN_GONE }).next).toEqual([]);
    const free = { people: [stranger({ keep: 'free' })] };
    expect(codes(free).by_hand).toContain('make_accounts');
    expect(codes({ ...free, settings: JELLYFIN_GONE }).by_hand).not.toContain('make_accounts');
  });
});

describe('somebody with two plan roles', () => {
  it.each<[string, Given, NextCode | ByHandCode]>([
    ['Jellyfin account beside Emby', { accounts: [emby()] }, 'make_jellyfin'],
    ['account by hand', { answers: left1 }, 'make_accounts'],
  ])('is offered no new %s, unless access is free', (_name, change, code) => {
    const offered = (who: Person) => {
      const { next: steps, by_hand } = codes({ ...change, people: [who] });
      return [...steps, ...by_hand].includes(code);
    };
    expect(offered(payer('sloop'))).toBe(true);
    expect(offered(twoPlans())).toBe(false);
    // Free access covers three slots whatever the roles say.
    expect(offered(twoPlans({ keep: 'free' }))).toBe(true);
  });

  it('keeps what the owner does by hand, but turns nothing on without free access', () => {
    const accounts = [emby(ended), jellyfin()];
    expect(codes({ people: [twoPlans()], accounts, files: { history: OLD_FILE } })).toEqual({
      needs: [],
      next: [],
      by_hand: ['turn_off', 'keep_if_plan_ends', 'not_theirs'],
    });
    // The same person without the second role, and with free access, which needs no plan.
    const by_hand = (who: Person) =>
      codes({ people: [who], accounts, files: { history: OLD_FILE } }).by_hand;
    expect(by_hand(payer('sloop'))).toContain('turn_on');
    expect(by_hand(twoPlans({ keep: 'free' }))).toContain('turn_on');
    // `lost_plan` is not asked, so what it would offer is there by hand.
    const gone = twoPlans({ qualifies: false, qualifies_changed_at: seenAgo(60) });
    expect(codes({ people: [gone], accounts })).toEqual({
      needs: [],
      next: [],
      by_hand: ['turn_off', 'give_free', 'not_theirs'],
    });
  });

  it('is not offered the end of free access', () => {
    const change = (who: Person) => codes({ people: [who], accounts: [jellyfin()] }).by_hand;
    expect(change(payer('sloop', { keep: 'free' }))).toContain('end_free');
    expect(change(twoPlans({ keep: 'free' }))).not.toContain('end_free');
  });
});

describe('a stopped make', () => {
  const make = work('make', slots(1), {
    refusal: refuse('name_appeared', { slot: 1, name: 'river' }),
  });
  it('is not offered again by hand while it is asked about', () => {
    const free = { people: [stranger({ keep: 'free' })], work: [make] };
    const offered = (change: Given) =>
      byHand('make_accounts', change)?.to_make.map(({ slot }) => slot);
    expect(offered(free)).toEqual([2, 3]);
    const left = [
      { person_id: personId(1), question: 'work_stopped', fact: '30', at: T1 } as const,
    ];
    expect(offered({ ...free, answers: left })).toEqual([1, 2, 3]);
  });
});

describe('all three lists', () => {
  it('leave out what belongs to somebody else', () => {
    const others = [
      emby({ person_id: personId(2) } as object),
      fresh({ person_id: personId(2) } as object),
    ];
    expect(
      codes({ people: [stranger(), payer('sloop', { id: personId(2) })], accounts: others }),
    ).toEqual({
      needs: [],
      next: [],
      by_hand: ['give_free'],
    });
  });

  it('carry the facts that ask nothing', () => {
    const { notices } = of({ accounts: [emby(off(null)), jellyfin()] });
    expect(notices.map((notice) => notice.code)).toEqual(['account_off_elsewhere']);
  });
});
