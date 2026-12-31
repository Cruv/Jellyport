/**
 * `whose_account` and somebody whose account is being made, or may have been made (task S1; 7,
 * "Sketch check"). Their slot is free only because an account that is being made is not linked yet, so
 * "do they have an account already?" is not asked about them for that slot.
 */
import { describe, expect, it } from 'vitest';
import type { Step, Work } from '../server/contracts.js';
import type { Need, Slot } from '../server/http/answers.js';
import { needsOf, questions, situationOf, worldOf } from '../server/people/questions.js';
import { refuse } from '../server/refuse.js';
import { given, guess, payer, step, switches, work, type Given } from './fixtures/people-input.js';
import {
  emby,
  embyId,
  jellyfin,
  jellyfinId,
  onEmby,
  onJellyfin,
  personId,
} from './fixtures/people-records.js';

type Whose = Extract<Need, { code: 'whose_account' }>;

/** An Emby account that is on and that nobody has claimed. */
const strange = emby({
  id: embyId(15),
  account_id: onEmby('e-strange'),
  name: 'strange',
  person_id: null,
  slot: null,
});
const account = {
  id: strange.id,
  server: strange.server,
  name: strange.name,
  slot: null,
  is_on: true,
  off: null,
  off_since: null,
  protected: false,
  missing_since: null,
  set_up: true,
} as const;
const rest = { matches: { rest: [account] } };
const slots = (...of: Slot[]) => ({
  accounts: of.map((slot) => ({ slot, typed_name: null })),
});
const make = (change: Parameters<typeof work>[2] = {}, ...of: Slot[]) =>
  work('make', slots(...(of.length ? of : ([1] as const))), change);
const unknown = step('make_account', 'unknown');
const notNew = refuse('account_not_new', { slot: 1, name: 'river' } as never);

const whose = (needs: readonly Need[]) =>
  needs.filter((need): need is Whose => need.code === 'whose_account');
/** The question on the person's own page. */
const own = (change: Given, id = 1) => {
  const input = given(change);
  const who = input[0].people.find((one) => one.id === id)!;
  return needsOf(situationOf(worldOf(...input), who));
};
const ownCodes = (change: Given, id = 1) => own(change, id).map(({ code }) => code);
/** The question on the home page: about whom it is, and its number. */
const shared = (change: Given) =>
  whose(questions(...given(change))).map(({ about, facts }) => [about, facts.unanswered]);

const going = (...rows: Work[]) => ({ ...rest, work: rows });
const stopped = (steps: readonly Step[] = [unknown], change: object = {}): Given => ({
  ...rest,
  work: [make({ refusal: notNew, ...change })],
  steps,
});

describe('somebody whose account may have been made', () => {
  it('is asked about for a free slot when nothing is being made', () => {
    expect(ownCodes(rest)).toEqual(['whose_account']);
    expect(shared(rest)).toEqual([[{ kind: 'people', people: [1] }, 1]]);
  });

  it.each(['waiting', 'running', 'checking'] as const)(
    'is not asked about for a free slot while a make for them is %s',
    (state) => {
      const change = going(make({ state }));
      expect(whose(own(change))).toEqual([]);
      expect(shared(change)).toEqual([]);
    },
  );

  it('is not asked about while the check of a make takes long and is asked about', () => {
    const change = { ...going(make({ state: 'checking' })), steps: [unknown] };
    expect(ownCodes(change)).toEqual(['work_stopped']);
  });

  it('is not asked about while a make that stopped without a known result is asked about', () => {
    expect(ownCodes(stopped())).toEqual(['work_stopped']);
    expect(shared(stopped())).toEqual([]);
    // The request went out and nothing came back.
    const sent = stopped([step('make_account', 'sent')]);
    expect(ownCodes(sent)).toEqual(['work_stopped']);
  });

  it('is asked about again once the owner has left that make', () => {
    const answers = [
      { person_id: personId(1), question: 'work_stopped', fact: '30', at: unknown.sent_at! },
    ] as const;
    expect(ownCodes({ ...stopped(), answers })).toEqual(['whose_account']);
  });

  it.each<[string, Given]>([
    ['was refused, so that nothing was made', stopped([step('make_account', 'refused')])],
    ['never came to making', stopped([])],
    [
      'found the name taken',
      stopped([step('make_account', 'not_done')], {
        refusal: refuse('name_taken', { slot: 1, name: 'river', server: 'jellyfin' }),
      }),
    ],
    [
      'saw the name appear, which is the result',
      stopped([step('make_account', 'not_done')], {
        refusal: refuse('name_appeared', { slot: 1, name: 'river' } as never),
      }),
    ],
    [
      'does not know only whether a message arrived',
      stopped([step('make_account', 'refused'), step('send_login', 'unknown', { n: 2 })]),
    ],
  ])('is asked about when the make %s', (_name, change) => {
    expect(ownCodes(change)).toEqual(expect.arrayContaining(['whose_account', 'work_stopped']));
    expect(shared(change)).toEqual([[{ kind: 'people', people: [1] }, 1]]);
  });

  it('is asked about when an earlier attempt had no result and the last one was refused', () => {
    const again = step('make_account', 'refused', { attempt: 2 });
    expect(ownCodes(stopped([unknown, again]))).toContain('whose_account');
  });

  it('is asked about while other work of theirs is under way', () => {
    const turning = work('turn_off', { accounts: [], because: 'owner' }, { state: 'running' });
    expect(ownCodes(going(turning))).toEqual(['whose_account']);
    const held = make({ state: 'held' as never });
    expect(ownCodes(going(held))).toEqual(['whose_account']);
  });

  it.each<[string, Given]>([
    ['is under way', { work: [make({ state: 'running' })] }],
    ['stopped without a known result', stopped()],
  ])('is still asked about a guess that names them while a make %s', (_name, change) => {
    const named = { ...change, matches: { guesses: [guess(account)] } };
    expect(whose(own(named))[0]?.facts).toEqual({
      unanswered: 1,
      guesses: [guess(account)],
      making_paused: false,
    });
    expect(shared(named)).toEqual([[{ kind: 'person', person_id: 1 }, 1]]);
    const same_name = [{ account, person_id: personId(1), slot: 1 as Slot }];
    expect(ownCodes({ ...change, matches: { same_name } })).toContain('whose_account');
  });

  it('takes nobody else out of the question, and changes no number', () => {
    const two = { ...account, id: embyId(16) };
    const people = [payer('sloop'), payer('sloop', { id: personId(2), name: 'lake' })];
    const matches = { rest: [account, two] };
    expect(shared({ people, matches })).toEqual([[{ kind: 'people', people: [1, 2] }, 2]]);
    for (const change of [going(make({ state: 'running' })), stopped()]) {
      expect(shared({ ...change, people, matches })).toEqual([
        [{ kind: 'people', people: [2] }, 2],
      ]);
      expect(ownCodes({ ...change, people, matches }, 2)).toEqual(['whose_account']);
    }
  });

  it('leaves the question of switch 1 as it was, with its number', () => {
    for (const change of [going(make({ state: 'running' })), stopped()])
      expect(withSwitch1(change)).toEqual(ofSwitch1([]));
  });
});

/** The question while switch 1 is on: it stays, about nobody if need be, with the same number. */
const withSwitch1 = (change: Given) =>
  whose(questions(...given({ ...change, settings: { switches: switches({ make: 60 }) } })));
const ofSwitch1 = (people: readonly number[]) => [
  {
    code: 'whose_account',
    about: { kind: 'people', people },
    facts: { unanswered: 1, guesses: [], making_paused: true },
    answers: ['go_to_matches'],
  },
];

/**
 * A move makes an account too. It counts only for a slot that is free: the account that it makes
 * beside an Emby account says nothing about another slot. Here is somebody with two slots.
 */
describe('somebody whose account a move makes', () => {
  const move = (slot: Slot, change: Parameters<typeof work>[2] = {}) =>
    work('move', { pairs: [{ emby: embyId(10), jellyfin: { slot, typed_name: null } }] }, change);
  const people = [payer('brigantine')];
  /** Both of theirs in slot 1, so slot 2 is free. */
  const both = { ...rest, people, accounts: [emby(), jellyfin()] };
  /** Only Emby in slot 1. Slot 2 is free all the same. */
  const one = { ...rest, people, accounts: [emby()] };
  const stop = (slot: Slot, state: Step['state'] = 'unknown') => ({
    work: [move(slot, { refusal: notNew })],
    steps: [step('make_account', state)],
  });

  it.each(['waiting', 'running', 'checking'] as const)(
    'is not asked about for the free slot that it fills while it is %s',
    (state) => {
      const change = { ...both, work: [move(2, { state })] };
      expect(ownCodes(both)).toEqual(['whose_account']);
      expect(whose(own(change))).toEqual([]);
      expect(shared(change)).toEqual([]);
      expect(withSwitch1(change)).toEqual(ofSwitch1([]));
    },
  );

  it('is not asked about while it stopped without a known result, until the owner has left it', () => {
    const change = { ...both, ...stop(2) };
    expect(ownCodes(change)).toEqual(['work_stopped']);
    expect(ownCodes({ ...both, ...stop(2, 'sent') })).toEqual(['work_stopped']);
    expect(shared(change)).toEqual([]);
    expect(withSwitch1(change)).toEqual(ofSwitch1([]));
    const answers = [
      { person_id: personId(1), question: 'work_stopped', fact: '30', at: unknown.sent_at! },
    ] as const;
    expect(ownCodes({ ...change, answers })).toEqual(['whose_account']);
    expect(shared({ ...change, answers })).toEqual([[{ kind: 'people', people: [1] }, 1]]);
  });

  it.each<[string, Given]>([
    ['is under way', { ...one, work: [move(1, { state: 'running' })] }],
    ['stopped without a known result', { ...one, ...stop(1) }],
  ])('is asked about another free slot while a move into a taken one %s', (_name, change) => {
    expect(ownCodes(change)).toContain('whose_account');
    expect(shared(change)).toEqual([[{ kind: 'people', people: [1] }, 1]]);
    expect(withSwitch1(change)).toEqual(ofSwitch1([1]));
  });

  it('is asked about when the move is known to have made nothing', () => {
    expect(ownCodes({ ...both, ...stop(2, 'refused') })).toContain('whose_account');
  });

  it('is asked about when only existing accounts are copied', () => {
    const pairs = [{ emby: embyId(10), jellyfin: jellyfinId(20) }];
    const copying = work('move', { pairs }, { state: 'running' });
    expect(ownCodes({ ...both, work: [copying] })).toEqual(['whose_account']);
  });

  it('counts every slot without an account as free, whatever the plan covers next', () => {
    // Slot 2 is next, and an account in slot 3 is the second of the two that they may have.
    const change = { ...both, work: [move(3, { state: 'running' })] };
    expect(ownCodes(change)).toEqual([]);
    const third = jellyfin({ id: jellyfinId(29), account_id: onJellyfin('third'), slot: 3 });
    const accounts = [...both.accounts, third];
    expect(ownCodes({ ...both, accounts })).toEqual([]);
  });

  it('is still asked about a guess that names them', () => {
    const change = { ...both, work: [move(2, { state: 'running' })] };
    const matched = { ...change, matches: { guesses: [guess(account, { slot: 2 })] } };
    expect(ownCodes(matched)).toEqual(['whose_account']);
  });
});
