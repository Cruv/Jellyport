import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  AccountOn,
  AccountRead,
  KeptLogin,
  LeftAnswer,
  NewWork,
  Occasion,
  PeopleInput,
  Person,
  Step,
  StoredCopy,
} from '../server/contracts.js';
import { openRecords } from '../server/db/index.js';
import {
  QUESTION_ANSWERS,
  type AccountId,
  type DiscordId,
  type LeavableQuestion,
  type Need,
  type PersonId,
  type Refusal,
  type Secret,
  type Slot,
  type WorkId,
} from '../server/http/answers.js';
import type { QuestionCode, WorkCode } from '../server/http/codes.js';
import { accountFact } from '../server/people/facts.js';
import { offers } from '../server/people/offers.js';
import {
  isLeft,
  leaveFact,
  leftFor,
  lossOf,
  needsOf,
  noticesOf,
  questions,
  situationOf,
  stillActs,
  toTurnOff,
  toTurnOn,
  worldOf,
} from '../server/people/questions.js';
import { seenOfPerson } from '../server/people/seen.js';
import { refuse } from '../server/refuse.js';
import {
  ago,
  backups,
  CURRENT,
  DAY,
  cannotBeLeft,
  DISCORD_OFF,
  EMBY_GONE,
  everyGiven,
  discordRead,
  given,
  guess,
  JELLYFIN_GONE,
  lapsed,
  NO_DISCORD_SERVER,
  NO_TEMPLATE,
  off,
  OLD_FILE,
  NO_MATCHES,
  NOW,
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
  COUNTS,
  emby,
  EMBY_SERVER,
  embyId,
  jellyfin,
  JELLYFIN_SERVER,
  jellyfinId,
  onEmby,
  onJellyfin,
  person,
  personId,
  plan,
  PLANS,
  role,
  T0,
  T1,
  T2,
} from './fixtures/people-records.js';

const PAIR = { emby: embyId(10), jellyfin: jellyfinId(20) };
const on = (input: PeopleInput, id: PersonId = personId(1)) => {
  const who = input[0].people.find((one) => one.id === id)!;
  return situationOf(worldOf(...input), who);
};
/** The question of that code on person 1's own page. */
const own = <C extends QuestionCode>(code: C, change: Given) =>
  needsOf(on(given(change))).find((need) => need.code === code) as
    Extract<Need, { code: C }> | undefined;
const ownCodes = (change: Given) => needsOf(on(given(change))).map((need) => need.code);
const all = (change: Given) => questions(...given(change));
const asked = <C extends QuestionCode>(code: C, change: Given) =>
  all(change).filter((need) => need.code === code) as Extract<Need, { code: C }>[];
const ids = (accounts: readonly { readonly id: number }[] | undefined) =>
  accounts?.map((account) => account.id);
const leave = (question: LeavableQuestion, fact: string, id = 1): LeftAnswer => ({
  person_id: personId(id),
  question,
  fact,
  at: T1,
});
const kept = (state: KeptLogin['state'] = 'held'): KeptLogin => ({
  account_id: jellyfinId(20),
  state,
  changed_at: T0,
});
const slots = (...of: Slot[]) => ({
  accounts: of.map((slot) => ({ slot, typed_name: null })),
});
const strange = accountFact(emby({ id: embyId(15), name: 'brook', person_id: null, slot: null }));

// Over every row of every table here: what the home page offers to leave can be left.
afterEach(() => {
  expect(everyGiven().flatMap(cannotBeLeft)).toEqual([]);
});

describe('login_undelivered', () => {
  const made = jellyfin({ copied_from: null, copied_at: null, copy_facts: null });
  const withLogin = (change: Given = {}): Given => ({
    accounts: [made],
    logins: [kept()],
    ...change,
  });

  it.each<[string, Given, string[] | null]>([
    ['a login is kept', withLogin(), ['send', 'show', 'received']],
    ['no login is kept', { accounts: [made] }, null],
    [
      'the open make has not sent it yet',
      withLogin({ work: [work('make', slots(1), { state: 'running' })] }),
      null,
    ],
    [
      'the open make has its message step waiting',
      withLogin({
        work: [work('make', slots(1), { state: 'running' })],
        steps: [step('send_login', 'waiting', { n: 3 })],
      }),
      null,
    ],
    [
      'the open make sent it without success and makes another account',
      withLogin({
        logins: [kept('refused')],
        work: [work('make', slots(1, 2), { state: 'running' })],
        steps: [step('send_login', 'refused', { n: 3 })],
      }),
      ['show', 'received'],
    ],
    [
      'the message of another account of the open make waits',
      withLogin({
        work: [work('make', slots(1, 2), { state: 'running' })],
        steps: [
          step('send_login', 'not_done', { n: 3, sent_at: null }),
          step('send_login', 'waiting', { n: 6, facts: { item: 1 } }),
        ],
      }),
      ['show', 'received'],
    ],
    [
      'its message is being sent now',
      withLogin({
        accounts: [jellyfin()],
        work: [work('make', slots(1), { state: 'running' })],
        steps: [step('send_login', 'sent', { n: 3 })],
      }),
      null,
    ],
    [
      'its own message waits, that of another account was refused',
      withLogin({
        people: [payer('brigantine')],
        accounts: [secondJellyfin({ id: jellyfinId(20) })],
        work: [work('make', slots(1, 2), { state: 'running' })],
        steps: [
          step('send_login', 'refused', { n: 3 }),
          step('send_login', 'waiting', { n: 6, facts: { item: 1 } }),
        ],
      }),
      null,
    ],
    [
      'an open move makes the account',
      withLogin({
        work: [
          work('move', { pairs: [{ emby: PAIR.emby, jellyfin: { slot: 1, typed_name: null } }] }),
        ],
      }),
      null,
    ],
    [
      'open work is about something else',
      withLogin({ work: [work('turn_off', { accounts: [embyId(10)], because: 'owner' })] }),
      ['show', 'received'],
    ],
    [
      'the owner is sending it',
      withLogin({ work: [work('send_login', { account: PAIR.jellyfin })] }),
      null,
    ],
    [
      'somebody without Discord, while another account is made',
      withLogin({
        people: [stranger({ discord_id: null, in_server: false, keep: 'free' })],
        work: [work('make', slots(1, 2), { state: 'running' })],
      }),
      ['show', 'received'],
    ],
    [
      'somebody without Discord, nothing open',
      withLogin({ people: [stranger({ discord_id: null, in_server: false, keep: 'free' })] }),
      ['show', 'received'],
    ],
    [
      'they left the Discord server',
      withLogin({ people: [payer('sloop', { in_server: false })] }),
      ['show', 'received'],
    ],
    ['they lost their plan', withLogin({ people: [lapsed(5)] }), ['show', 'received']],
    [
      'two plan roles',
      withLogin({
        people: [payer('sloop', { roles: PLANS.plans.flatMap((p) => p.role_id ?? []) })],
      }),
      ['show', 'received'],
    ],
    [
      'the plan does not cover this account',
      withLogin({ accounts: [emby(), secondJellyfin({ id: jellyfinId(20) })] }),
      ['show', 'received'],
    ],
    [
      'the account is missing',
      withLogin({ accounts: [{ ...made, missing_since: T1 }] }),
      ['show', 'received'],
    ],
    [
      'the account is the template now, which no reading has marked',
      withLogin({ accounts: [{ ...made, account_id: onJellyfin('j-template') }] }),
      ['show', 'received'],
    ],
    [
      'the account is the template now, and cannot be used',
      withLogin({
        accounts: [{ ...made, account_id: onJellyfin('j-template') }],
        settings: TEMPLATE_UNUSABLE,
      }),
      ['show', 'received'],
    ],
    [
      'the account is protected',
      withLogin({ accounts: [{ ...made, protected: true }] }),
      ['show', 'received'],
    ],
    [
      'not set up, and the make that can finish it is asked about',
      withLogin({
        accounts: [{ ...made, set_up_at: null }],
        work: [work('make', slots(1), { refusal: refuse('unexpected') })],
      }),
      null,
    ],
    [
      'not set up, and that make was left',
      withLogin({
        accounts: [{ ...made, set_up_at: null }],
        work: [work('make', slots(1), { refusal: refuse('unexpected') })],
        answers: [leave('work_stopped', '30')],
      }),
      ['received'],
    ],
  ])('%s', (_name, change, answers) => {
    expect(own('login_undelivered', change)?.answers ?? null).toEqual(answers);
    expect(asked('login_undelivered', change).map((need) => need.answers)).toEqual(
      answers ? [answers] : [],
    );
  });

  it.each([
    ['held', 'held'],
    ['refused', 'refused'],
    ['unknown', 'unknown'],
    // The app stopped while it was sending, and no work is left that would settle it.
    ['sending', 'unknown'],
  ] as const)('says of a login that is %s: %s', (state, says) => {
    expect(own('login_undelivered', withLogin({ logins: [kept(state)] }))?.facts).toEqual({
      account: accountFact(made),
      state: says,
      may_be_messaged: true,
    });
  });

  it('says when they cannot be messaged', () => {
    const discord = { on: false, server_id: null };
    const need = own('login_undelivered', withLogin({ settings: { discord } }));
    expect(need?.facts.may_be_messaged).toBe(false);
    expect(need?.answers).not.toContain('send');
  });

  it('stays for as long as the login is kept, however old, and holds no password', () => {
    const row = { ...kept('unknown'), encrypted: 'sealed', password: 'invented-password' };
    const change = withLogin({ logins: [row], now: '2040-01-01T00:00:00.000Z' });
    expect(asked('login_undelivered', change)).toHaveLength(1);
    expect(JSON.stringify(all(change))).not.toMatch(/sealed|invented-password/);
  });

  it('cannot be asked about an account of nobody, and returns when it is linked again', () => {
    const nobodys = jellyfin({ person_id: null, slot: null, linked_by: null });
    expect(asked('login_undelivered', withLogin({ accounts: [nobodys] }))).toEqual([]);
    expect(asked('login_undelivered', withLogin())).toHaveLength(1);
  });
});

describe('qualifies_again', () => {
  const back = (change: Partial<Person> = {}) =>
    payer('sloop', { qualifies_changed_at: seenAgo(30), ...change });
  const both = [emby(off('plan')), jellyfin(off('plan'))];

  it.each<[string, Given, number[] | null]>([
    ['the plan is back, both accounts', { people: [back()], accounts: both }, [10, 20]],
    ['still without a plan', { people: [lapsed(60)], accounts: both }, null],
    [
      'only what the plan had turned off',
      { people: [back()], accounts: [emby(off('emby_ended')), jellyfin(off('plan'))] },
      [20],
    ],
    ['turned off by the owner', { people: [back()], accounts: [jellyfin(off('owner'))] }, null],
    ['turned off by somebody else', { people: [back()], accounts: [jellyfin(off(null))] }, null],
    [
      'the smaller plan covers only the first slot',
      { people: [back()], accounts: [jellyfin(off('plan')), secondJellyfin(off('plan'))] },
      [20],
    ],
    [
      'the plan covers both slots',
      {
        people: [back({ plan: plan('brigantine') })],
        accounts: [jellyfin(off('plan')), secondJellyfin(off('plan'))],
      },
      [20, 21],
    ],
    [
      'free access does not widen the plan',
      {
        people: [back({ keep: 'free' })],
        accounts: [jellyfin(), secondJellyfin(off('plan'))],
      },
      null,
    ],
    [
      'an administrator now',
      { people: [back()], accounts: [jellyfin({ ...off('plan'), protected: true })] },
      null,
    ],
    [
      'missing now',
      { people: [back()], accounts: [jellyfin({ ...off('plan'), missing_since: T1 })] },
      null,
    ],
    [
      'an account of a server that is not connected',
      { people: [back()], accounts: both, settings: EMBY_GONE },
      [20],
    ],
    [
      'being turned on',
      {
        people: [back()],
        accounts: both,
        work: [work('turn_on', { accounts: [embyId(10), jellyfinId(20)] })],
      },
      null,
    ],
  ])('%s', (_name, change, accounts) => {
    expect(ids(own('qualifies_again', change)?.facts.accounts) ?? null).toEqual(accounts);
    expect(asked('qualifies_again', change)).toHaveLength(accounts ? 1 : 0);
  });

  it('offers only "leave it" while other work is open', () => {
    const change = { people: [back()], accounts: both };
    expect(own('qualifies_again', change)?.answers).toEqual(['turn_on', 'leave']);
    const busy = [work('copy', { pairs: [PAIR] })];
    expect(own('qualifies_again', { ...change, work: busy })?.answers).toEqual(['leave']);
  });

  it.each<[string, Person, string, boolean]>([
    ['the same occasion', back(), ago(30), true],
    ['a new occasion', back({ qualifies_changed_at: seenAgo(10) }), ago(30), false],
    ['a later change of plan', back({ plan_changed_at: seenAgo(10) }), ago(30), false],
    ['that later change', back({ plan_changed_at: seenAgo(10) }), ago(10), true],
    ['a new baseline, the same plan', back({ qualifies_changed_at: null }), 'sloop', true],
  ])('is left for %s', (_name, who, fact, left) => {
    const change = { people: [who], accounts: both, answers: [leave('qualifies_again', fact)] };
    // Left means left: `paid_but_off` does not ask the same thing again.
    expect(ownCodes(change)).toEqual(left ? [] : ['qualifies_again']);
  });
});

describe('two plan roles', () => {
  const second = twoPlans().roles;
  const unclear = (who: Person): Person => ({ ...who, roles: second });
  const accounts = [emby(), jellyfin()];
  const back = payer('sloop', { qualifies_changed_at: seenAgo(9) });
  const changed = lapsed(0, { qualifies_changed_at: null, plan_changed_at: null });

  it.each<[QuestionCode, string, Person, Given]>([
    ['qualifies_again', 'pays again', back, { accounts: [jellyfin(off('plan'))] }],
    ['paid_but_off', 'pays', back, { accounts: [jellyfin(off(null))] }],
    ['accounts_owed', 'pays', back, {}],
    ['accounts_owed', 'has free access and pays', { ...back, keep: 'free' }, {}],
    ['lost_plan', 'lost the plan', lapsed(60), { accounts }],
    [
      'lost_plan',
      'has less',
      smaller('galleon', 'sloop', 60, { plan_smaller_accounts: [embyId(10)] }),
      { accounts: [emby({ slot: 2 as Slot }), jellyfin()] },
    ],
    ['lost_plan', 'did not qualify at the new baseline', changed, { accounts }],
    [
      'lost_plan',
      'is held',
      lapsed(60),
      { accounts, work: [work('turn_off', { accounts: [], because: 'plan' }, { state: 'held' })] },
    ],
    ['many_new', 'is held', back, { work: [work('make', slots(1), { state: 'held' })] }],
    ['whose_account', 'is short of an account', back, { matches: { rest: [strange] } }],
  ])(
    'stand in the place of %s for somebody who %s, until one is gone',
    (code, _name, who, change) => {
      const during = { ...change, people: [unclear(who)] };
      expect(all(during)).toEqual([]);
      expect(ownCodes(during)).toEqual([]);
      expect(noticesOf(on(given(during))).map((notice) => notice.code)).toContain('two_plan_roles');
      // Nothing could be left in the meantime, so it is asked again as it was.
      for (const question of [
        'qualifies_again',
        'paid_but_off',
        'lost_plan',
        'accounts_owed',
      ] as const)
        expect(
          leftFor(given(during), { person_id: personId(1), question, work_id: null }),
        ).toBeNull();
      expect(all({ ...change, people: [who] }).map((need) => need.code)).toEqual([code]);
    },
  );

  it('leave a person out of the questions about several people', () => {
    const change: Given = {
      people: [changed, unclear({ ...changed, id: personId(2) })],
      accounts: [jellyfin(), jellyfin({ id: jellyfinId(22), person_id: personId(2) })],
    };
    expect(all(change)).toEqual([
      expect.objectContaining({ code: 'lost_plan', about: { kind: 'people', people: [1] } }),
    ]);
  });

  it('leave guesses and stopped work as they are', () => {
    const people = [twoPlans()];
    expect(ownCodes({ people, matches: { guesses: [guess(strange)] } })).toEqual(['whose_account']);
    const stopped = work('make', slots(1), { refusal: refuse('unexpected') });
    expect(ownCodes({ people, work: [stopped] })).toEqual(['work_stopped']);
    // A same-name match is on their own page, and not in the question about several people.
    const same_name = [{ account: strange, person_id: personId(1), slot: 1 as Slot }];
    expect(ownCodes({ people, matches: { same_name } })).toEqual(['whose_account']);
    expect(all({ people, matches: { same_name } })).toEqual([]);
  });
});

describe('paid_but_off', () => {
  it.each<[string, Given, number[] | null]>([
    [
      'Emby was on and is not connected, Jellyfin is off',
      { accounts: [emby(), jellyfin(off(null))], settings: EMBY_GONE },
      [20],
    ],
    [
      'the only account is on Emby, not connected',
      { accounts: [emby()], settings: EMBY_GONE },
      null,
    ],
    ['off elsewhere', { accounts: [jellyfin(off(null))] }, [20]],
    [
      'off elsewhere on both servers',
      { accounts: [emby(off(null)), jellyfin(off(null))] },
      [10, 20],
    ],
    ['one account is on', { accounts: [emby(), jellyfin(off(null))] }, null],
    [
      'the one that is on is missing',
      { accounts: [emby({ missing_since: T1 }), jellyfin(off(null))] },
      [20],
    ],
    [
      'Emby ended, Jellyfin off elsewhere',
      { accounts: [emby(off('emby_ended')), jellyfin(off(null))] },
      [20],
    ],
    [
      'everything off by the owner',
      { accounts: [emby(off('owner')), jellyfin(off('owner'))] },
      null,
    ],
    [
      'one by the owner, one elsewhere: only that one is named',
      { accounts: [emby(off(null)), jellyfin(off('owner'))] },
      [10],
    ],
    ['`qualifies_again` asks', { accounts: [emby(off(null)), jellyfin(off('plan'))] }, null],
    ['does not qualify', { people: [stranger()], accounts: [jellyfin(off(null))] }, null],
    ['no account at all', { accounts: [] }, null],
    ['protected', { accounts: [jellyfin({ ...off(null), protected: true })] }, null],
    [
      'being turned on',
      { accounts: [jellyfin(off(null))], work: [work('turn_on', { accounts: [jellyfinId(20)] })] },
      null,
    ],
  ])('%s', (_name, change, accounts) => {
    expect(ids(own('paid_but_off', change)?.facts.accounts) ?? null).toEqual(accounts);
    expect(asked('paid_but_off', change)).toHaveLength(accounts ? 1 : 0);
  });

  it.each<[string, Partial<Person>, string, boolean]>([
    ['the occasion', { qualifies_changed_at: seenAgo(30) }, ago(30), true],
    ['an older occasion', { qualifies_changed_at: seenAgo(20) }, ago(30), false],
    ['the plan, when there is no occasion', {}, 'sloop', true],
    ['another plan', {}, 'galleon', false],
    ['the plan, when there is an occasion', { qualifies_changed_at: seenAgo(20) }, 'sloop', false],
  ])('is left for %s', (_name, who, fact, left) => {
    const change = {
      people: [payer('sloop', who)],
      accounts: [jellyfin(off(null))],
      answers: [leave('paid_but_off', fact)],
    };
    expect(ownCodes(change)).toEqual(left ? [] : ['paid_but_off']);
  });
});

/** Both switches on, since this. */
const startedAt = (on_since: string | null) => {
  const state = { on_since, ever_on: true };
  return { make: state, turn_off: state };
};

describe('whether a switch still acts on a change by itself', () => {
  it.each([
    ['is on since before it', ago(90), ago(60), true],
    ['is on since the same moment', ago(60), ago(60), false],
    ['is on since after it', ago(30), ago(60), false],
    ['is off', null, ago(60), false],
    ['saw it a minute less than a day ago', ago(3 * DAY), ago(DAY - 1), true],
    ['saw it a day ago', ago(3 * DAY), ago(DAY), false],
    ['has an empty start time', '', ago(60), false],
    ['has a start time that is a number', '0', ago(60), false],
    ['has a start time that is no time', 'garbage', ago(60), false],
    ['has a start time that only begins like one', '2020-99-99T00:00:00.000Z', ago(60), false],
    ['has a change whose time cannot be read', ago(90), '', false],
  ])('it %s', (_, on_since, seen_at, acts) => {
    const world = worldOf(...given({ settings: { switches: startedAt(on_since) } }));
    expect(stillActs(world, 'make', seen_at)).toBe(acts);
    expect(stillActs(world, 'turn_off', seen_at)).toBe(acts);
  });

  it('asks each switch by itself', () => {
    const world = worldOf(...given({ settings: { switches: switches({ make: 90 }) } }));
    expect(stillActs(world, 'make', ago(60))).toBe(true);
    expect(stillActs(world, 'turn_off', ago(60))).toBe(false);
  });
});

describe('lost_plan', () => {
  const accounts = [emby(), jellyfin()];
  const three = [
    emby(),
    jellyfin(),
    secondJellyfin(),
    secondJellyfin({ id: jellyfinId(22), slot: 3, account_id: onJellyfin('j-river-3') }),
  ];
  const turnOff = (occasion: Occasion | null, change = {}) =>
    work(
      'turn_off',
      { accounts: [embyId(10), jellyfinId(20)], because: 'plan' },
      { by: 'automatic', occasion, ...change },
    );
  const gone = lapsed(60);
  const noChange = { qualifies_changed_at: null, plan_changed_at: null };

  it.each<[string, Given, string | null, number[]?]>([
    ['the plan ended an hour ago', { people: [gone], accounts }, 'late', [10, 20]],
    ['the loss is 14 minutes old at the last reading', { people: [lapsed(15)], accounts }, null],
    [
      'the loss is 15 minutes old at the last reading',
      { people: [lapsed(16)], accounts },
      'late',
      [10, 20],
    ],
    [
      'an old loss, but no complete reading since',
      { people: [gone], accounts, readings: discordRead({ started_at: ago(60) }) },
      null,
    ],
    [
      'Discord was never read',
      { people: [gone], accounts, readings: { discord: null, emby: null, jellyfin: null } },
      null,
    ],
    ['free access', { people: [lapsed(60, { keep: 'free' })], accounts }, null],
    ['everything is off', { people: [gone], accounts: [jellyfin(off('plan'))] }, null],
    [
      'one is on, and one was off at the last reading',
      { people: [gone], accounts: [emby(off(null)), jellyfin()] },
      'late',
      [10, 20],
    ],
    [
      'only held work of another kind',
      { people: [gone], accounts, work: [work('make', slots(1), { state: 'held' })] },
      'late',
      [10, 20],
    ],
    [
      'only an administrator is on',
      { people: [gone], accounts: [jellyfin({ protected: true })] },
      null,
    ],
    [
      'only a missing account is on',
      { people: [gone], accounts: [jellyfin({ missing_since: T1 })] },
      null,
    ],
    [
      'also on a server that is not connected',
      { people: [gone], accounts, settings: EMBY_GONE },
      'late',
      [10, 20],
    ],
    [
      'only on a server that is not connected, and the plan became smaller',
      {
        people: [smaller('brigantine', 'sloop', 60, { plan_smaller_accounts: [embyId(10)] })],
        accounts: [emby({ slot: 2 as Slot }), jellyfin()],
        settings: EMBY_GONE,
      },
      'late',
      [10],
    ],
    [
      'Galleon became Sloop',
      { people: [smaller('galleon', 'sloop', 60)], accounts: three },
      'late',
      [21, 22],
    ],
    [
      'Galleon became Sloop 10 minutes ago',
      { people: [smaller('galleon', 'sloop', 10)], accounts: three },
      null,
    ],
    [
      'Sloop still covers what is there',
      { people: [smaller('galleon', 'sloop', 60)], accounts },
      null,
    ],
    [
      'more accounts than the plan, but no decrease was seen',
      { people: [payer('sloop', { plan_changed_at: seenAgo(60) })], accounts: three },
      null,
    ],
    [
      'switch 2 saw the loss and will act',
      { people: [gone], accounts, settings: { switches: switches({ turn_off: 90 }) } },
      null,
    ],
    [
      'the loss began before switch 2 was turned on',
      { people: [gone], accounts, settings: { switches: switches({ turn_off: 30 }) } },
      'late',
      [10, 20],
    ],
    [
      'switch 2 has acted on it already',
      {
        people: [gone],
        accounts,
        settings: { switches: switches({ turn_off: 90 }) },
        work: [turnOff(seenAgo(60), { state: 'done' })],
      },
      'late',
      [10, 20],
    ],
    [
      'switch 2 acted on an earlier loss, not on this one',
      {
        people: [gone],
        accounts,
        settings: { switches: switches({ turn_off: 90 }) },
        work: [turnOff(seenAgo(80), { state: 'done' })],
      },
      null,
    ],
    [
      'switch 2 has acted on a newer loss, and this one came back into view',
      {
        people: [smaller('galleon', 'sloop', 60)],
        accounts: three,
        settings: { switches: switches({ turn_off: 90 }) },
        work: [turnOff(seenAgo(50), { state: 'done' })],
      },
      'late',
      [21, 22],
    ],
    [
      'the owner left another loss after this one was seen',
      {
        people: [smaller('galleon', 'sloop', 60)],
        accounts: three,
        settings: { switches: switches({ turn_off: 90 }) },
        answers: [{ ...leave('lost_plan', ago(70)), at: ago(50) }],
      },
      'late',
      [21, 22],
    ],
    [
      'the owner left another loss at the moment this one was seen',
      {
        people: [smaller('galleon', 'sloop', 60)],
        accounts: three,
        settings: { switches: switches({ turn_off: 90 }) },
        answers: [{ ...leave('lost_plan', ago(70)), at: ago(60) }],
      },
      'late',
      [21, 22],
    ],
    [
      'the owner left a loss before this one was seen, and switch 2 will act',
      {
        people: [smaller('galleon', 'sloop', 60)],
        accounts: three,
        settings: { switches: switches({ turn_off: 90 }) },
        answers: [{ ...leave('lost_plan', ago(70)), at: ago(61) }],
      },
      null,
    ],
    [
      'the owner left a loss of somebody else, and switch 2 will act',
      {
        people: [smaller('galleon', 'sloop', 60)],
        accounts: three,
        settings: { switches: switches({ turn_off: 90 }) },
        answers: [{ ...leave('lost_plan', ago(70), 2), at: ago(50) }],
      },
      null,
    ],
    [
      'the owner left another question, and switch 2 will act',
      {
        people: [smaller('galleon', 'sloop', 60)],
        accounts: three,
        settings: { switches: switches({ turn_off: 90 }) },
        answers: [{ ...leave('accounts_owed', '3'), at: ago(50) }],
      },
      null,
    ],
    [
      'the owner turned accounts off since, and switch 2 will act',
      {
        people: [gone],
        accounts,
        settings: { switches: switches({ turn_off: 90 }) },
        work: [turnOff(null, { state: 'done', by: 'owner' })],
      },
      null,
    ],
    [
      'switch 1 has acted since, and switch 2 will act',
      {
        people: [gone],
        accounts,
        settings: { switches: switches({ make: 90, turn_off: 90 }) },
        work: [
          work(
            'make',
            { accounts: [{ slot: 1, typed_name: null }] },
            { by: 'automatic', occasion: seenAgo(50), state: 'done' },
          ),
        ],
      },
      null,
    ],
    [
      'switch 2 saw the loss a minute less than a day ago and will act',
      {
        people: [lapsed(DAY - 1)],
        accounts,
        settings: { switches: switches({ turn_off: 2 * DAY }) },
      },
      null,
    ],
    [
      'switch 2 saw the loss a day ago and acts on it no more',
      { people: [lapsed(DAY)], accounts, settings: { switches: switches({ turn_off: 2 * DAY }) } },
      'late',
      [10, 20],
    ],
    [
      'held for longer than a day',
      {
        people: [lapsed(3 * DAY)],
        accounts,
        settings: { switches: switches({ turn_off: 4 * DAY }) },
        work: [turnOff(seenAgo(3 * DAY), { state: 'held' })],
      },
      'held',
      [10, 20],
    ],
    [
      'the start time of switch 2 cannot be read',
      { people: [gone], accounts, settings: { switches: startedAt('0') } },
      'late',
      [10, 20],
    ],
    [
      'the automatic turn-off is running',
      { people: [gone], accounts, work: [turnOff(seenAgo(60), { state: 'running' })] },
      null,
    ],
    [
      'the turn-off is held',
      { people: [gone], accounts, work: [turnOff(seenAgo(60), { state: 'held' })] },
      'held',
      [10, 20],
    ],
    [
      'held, and the plan is back',
      { people: [payer('sloop')], accounts, work: [turnOff(seenAgo(60), { state: 'held' })] },
      null,
    ],
    [
      'qualified before a new baseline and not at it',
      { people: [lapsed(0, noChange)], accounts },
      'roles_changed',
      [10, 20],
    ],
    [
      'the roles changed and there is no baseline yet',
      { people: [lapsed(0, noChange)], accounts, readings: discordRead({ baseline_at: null }) },
      null,
    ],
    ['on without a plan, never seen to qualify', { people: [stranger()], accounts }, null],
  ])('%s', (_name, change, why, named = []) => {
    const need = own('lost_plan', change);
    expect(need?.facts.why ?? null).toBe(why);
    expect(ids(need?.facts.accounts) ?? []).toEqual(named);
    expect(asked('lost_plan', change).map((one) => one.facts.why)).toEqual(why ? [why] : []);
  });

  it('names both plans, for one person', () => {
    expect(
      own('lost_plan', { people: [smaller('galleon', 'sloop', 60)], accounts: three }),
    ).toEqual({
      code: 'lost_plan',
      about: { kind: 'person', person_id: 1 },
      facts: {
        why: 'late',
        accounts: [accountFact(three[2]!), accountFact(three[3]!)],
        free_turns_on: [],
        plan_was: 'Galleon',
        plan: 'Sloop',
      },
      answers: ['give_free', 'turn_off', 'leave'],
    });
  });

  describe('does not offer to turn off where that could only answer `changed`', () => {
    const roleMissing = discordRead({ code: 'role_missing' });
    const erased = discordRead({ baseline_at: null });
    const answers = (change: Given) => own('lost_plan', { accounts, ...change })?.answers;
    it.each<[string, Given]>([
      ['a chosen role is missing', { readings: roleMissing }],
      ['the baseline is erased', { readings: erased }],
      ['Discord is switched off', { settings: DISCORD_OFF }],
      ['no Discord server is chosen', { settings: NO_DISCORD_SERVER }],
      ['Discord refused the last reading', { readings: discordRead({ code: 'discord_refused' }) }],
    ])('while %s', (_name, unclear) => {
      expect(answers({ people: [gone] })).toEqual(['give_free', 'turn_off', 'leave']);
      expect(answers({ people: [gone], ...unclear })).toEqual(['give_free', 'leave']);
    });
    it('but does while the last reading failed in another way', () => {
      const readings = discordRead({ code: 'discord_offline' });
      expect(answers({ people: [gone], readings })).toEqual(['give_free', 'turn_off', 'leave']);
    });
    it('nor in the question about several people, unless it can be done for one of them', () => {
      const held = (id: number) =>
        turnOff(seenAgo(60), { id: 30 + id, person_id: personId(id), state: 'held' });
      const shared = (first: Partial<Person>, readings = roleMissing) =>
        asked('lost_plan', {
          people: [lapsed(60, first), lapsed(60, { id: personId(2) })],
          accounts: [
            jellyfin(),
            jellyfin({
              id: jellyfinId(21),
              account_id: onJellyfin('j-2'),
              person_id: personId(2),
            }),
          ],
          work: [held(1), held(2)],
          readings,
        }).map((need) => [need.about, need.answers]);
      const about = { kind: 'people', people: [1, 2] };
      expect(shared({}, discordRead())).toEqual([[about, ['turn_off', 'leave', 'open_one']]]);
      expect(shared({})).toEqual([[about, ['leave', 'open_one']]]);
      expect(shared({ discord_id: null })).toEqual([[about, ['turn_off', 'leave', 'open_one']]]);
    });
  });

  it('offers only "leave it" while other work is open', () => {
    const busy = [work('copy', { pairs: [PAIR] })];
    expect(own('lost_plan', { people: [gone], accounts, work: busy })?.answers).toEqual(['leave']);
    const turningOff = [work('turn_off', { accounts: [jellyfinId(20)], because: 'plan' })];
    expect(own('lost_plan', { people: [gone], accounts, work: turningOff })).toBeUndefined();
  });

  it.each(['held', 'roles_changed'] as const)('is one question about all who are %s', (why) => {
    const who = [1, 2, 3].map((id) =>
      why === 'held'
        ? lapsed(60, { id: personId(id) })
        : lapsed(0, { id: personId(id), ...noChange }),
    );
    const change: Given = {
      people: [...who, lapsed(60, { id: personId(4) })],
      accounts: [1, 2, 3, 4].map((id) =>
        jellyfin({
          id: jellyfinId(20 + id),
          account_id: onJellyfin(`j-${id}`),
          person_id: personId(id),
        }),
      ),
      work: [1, 2, 3].map((id) =>
        work(
          'turn_off',
          { accounts: [jellyfinId(20 + id)], because: 'plan' },
          {
            id: 30 + id,
            person_id: personId(id),
            by: 'automatic',
            occasion: seenAgo(60),
            ...(why === 'held' ? { state: 'held' } : { passed: 'changed' }),
          },
        ),
      ),
      answers: [leave('lost_plan', why === 'held' ? ago(60) : ago(30 * DAY), 2)],
    };
    expect(asked('lost_plan', change)).toEqual([
      expect.objectContaining({ about: { kind: 'person', person_id: 4 } }),
      {
        code: 'lost_plan',
        // The second one was left.
        about: { kind: 'people', people: [1, 3] },
        facts: { why, accounts: [], free_turns_on: [], plan_was: null, plan: null },
        answers: ['turn_off', 'leave', 'open_one'],
      },
    ]);
    // On their own page it is about them alone.
    expect(own('lost_plan', change)).toMatchObject({
      about: { kind: 'person', person_id: 1 },
      facts: { why, accounts: [{ id: 21 }] },
      answers: ['give_free', 'turn_off', 'leave'],
    });
  });

  it.each<[string, Person, string, boolean]>([
    ['the same loss', gone, ago(60), true],
    ['a later loss', lapsed(30), ago(60), false],
    ['the same smaller plan', smaller('galleon', 'sloop', 60), ago(60), true],
    ['an earlier smaller plan', smaller('galleon', 'sloop', 60), ago(90), false],
    ['the same baseline', lapsed(0, noChange), ago(30 * DAY), true],
    ['an earlier baseline', lapsed(0, noChange), ago(60 * DAY), false],
  ])('is left for %s', (_name, who, fact, left) => {
    const change = { people: [who], accounts: three, answers: [leave('lost_plan', fact)] };
    expect(asked('lost_plan', change)).toHaveLength(left ? 0 : 1);
  });

  it('answered with "turn off", then a new plan, gives `qualifies_again`', () => {
    expect(ownCodes({ people: [gone], accounts })).toEqual(['lost_plan']);
    const turnedOff = [emby(off('plan')), jellyfin(off('plan'))];
    expect(ownCodes({ people: [gone], accounts: turnedOff })).toEqual([]);
    const paysAgain = payer('sloop', { qualifies_changed_at: seenAgo(5) });
    expect(ownCodes({ people: [paysAgain], accounts: turnedOff })).toEqual(['qualifies_again']);
  });

  describe('a smaller plan, and its number changed in Setup afterwards', () => {
    const who = smaller('galleon', 'brigantine', 60);
    const numbered = (slots: Slot): Given => ({
      people: [who],
      accounts: three,
      settings: {
        plans: {
          ...PLANS,
          plans: PLANS.plans.map((p) => (p.id === 'brigantine' ? { ...p, slots } : p)),
        },
      },
    });
    it.each<[string, Slot, number[]]>([
      ['unchanged', 2, [22]],
      ['lowered: no account more is named', 1, [22]],
      ['raised: more is covered', 3, []],
    ])('%s', (_name, slots, named) => {
      const change = numbered(slots);
      expect(ids(lossOf(on(given(change)))?.accounts)).toEqual(named);
      expect(ids(own('lost_plan', change)?.facts.accounts) ?? []).toEqual(named);
      expect(asked('lost_plan', change)).toHaveLength(named.length ? 1 : 0);
    });

    it('asks nothing about somebody whom the decrease left with every account', () => {
      const left = { ...who, plan_smaller_accounts: [] };
      const change = { ...numbered(1), people: [left], accounts: three.slice(0, 3) };
      expect(ids(change.accounts)).toEqual([10, 20, 21]);
      expect(lossOf(on(given(change)))?.accounts).toEqual([]);
      expect(ownCodes(change)).toEqual([]);
      expect(all(change)).toEqual([]);
    });
  });

  it('names every account when a required role is lost after a decrease, not its list', () => {
    const who = smaller('galleon', 'brigantine', 90, {
      roles: [role('verified'), role('brigantine')],
      qualifies: false,
      qualifies_changed_at: seenAgo(60),
    });
    expect(who.plan_smaller_accounts).toEqual([12, 22]);
    const change = { people: [who], accounts: three };
    expect(lossOf(on(given(change)))).toMatchObject({ why: 'plan_gone', since: ago(60) });
    expect(ids(lossOf(on(given(change)))?.accounts)).toEqual([10, 20, 21, 22]);
    expect(ids(own('lost_plan', change)?.facts.accounts)).toEqual([10, 20, 21, 22]);
  });

  it('names no account that came after the decrease, on or off', () => {
    const later = secondJellyfin({ id: jellyfinId(29), account_id: onJellyfin('j-later') });
    const who = smaller('galleon', 'sloop', 60);
    const change = { people: [who], accounts: [emby(), jellyfin(), later] };
    expect(lossOf(on(given(change)))?.accounts).toEqual([]);
    expect(all(change)).toEqual([]);
    // Without a plan it is lost with the rest.
    expect(ids(own('lost_plan', { ...change, people: [gone] })?.facts.accounts)).toEqual([
      10, 20, 29,
    ]);
  });

  it('names no template among what is lost', () => {
    const template = secondJellyfin({ account_id: onJellyfin('j-template') });
    const change = { people: [gone], accounts: [jellyfin(), template] };
    for (const settings of [{}, TEMPLATE_UNUSABLE])
      expect(ids(own('lost_plan', { ...change, settings })?.facts.accounts)).toEqual([20]);
  });

  it('gives no occasion for a smaller plan without a time, after a new baseline', () => {
    const who = smaller('galleon', 'sloop', 60, { plan_changed_at: null });
    expect(who.plan_smaller).toBe(true);
    const change = { people: [who], accounts: three };
    expect(lossOf(on(given(change)))).toBeNull();
    expect(leaveFact(on(given(change)), 'lost_plan')).toBeNull();
    expect(ownCodes(change)).toEqual([]);
  });

  it('gives the loss that automation acts on, before it is confirmed', () => {
    const loss = (change: Given) => lossOf(on(given(change)));
    expect(loss({ people: [lapsed(5)], accounts })).toMatchObject({
      why: 'plan_gone',
      since: ago(5),
      confirmed: false,
    });
    expect(loss({ people: [smaller('galleon', 'sloop', 60)], accounts: three })).toMatchObject({
      why: 'plan_smaller',
      since: ago(60),
      confirmed: true,
      accounts: [{ id: 21 }, { id: 22 }],
    });
    // Never seen as a change, so nothing automatic may follow from it.
    expect(loss({ people: [lapsed(0, noChange)], accounts })).toMatchObject({ confirmed: false });
  });
});

describe('many_new and accounts_owed', () => {
  const held = (id = 1) =>
    work('make', slots(1), {
      id: 30 + id,
      person_id: personId(id),
      state: 'held',
      by: 'automatic',
      occasion: seenAgo(20),
    });

  it.each<[string, Given, { allowed: number; has: number; make: string[] } | null]>([
    ['pays and has nothing', {}, { allowed: 1, has: 0, make: ['river'] }],
    ['has what the plan allows', { accounts: [emby()] }, null],
    [
      'went from Sloop to Galleon',
      { people: [payer('galleon', { plan_was: plan('sloop') })], accounts: [emby(), jellyfin()] },
      { allowed: 3, has: 1, make: ['river_2', 'river_3'] },
    ],
    [
      'the empty slot is the first one',
      { people: [payer('brigantine')], accounts: [secondJellyfin()] },
      { allowed: 2, has: 1, make: ['river'] },
    ],
    [
      'an account that is off or missing uses its slot',
      { accounts: [jellyfin({ ...off('owner'), missing_since: T1 })] },
      null,
    ],
    ['does not qualify', { people: [stranger()] }, null],
    ['free access without a plan', { people: [stranger({ keep: 'free' })] }, null],
    [
      'free access does not widen what the plan owes',
      { people: [payer('sloop', { keep: 'free' })], accounts: [jellyfin()] },
      null,
    ],
    ['being made', { work: [work('make', slots(1))] }, null],
    ['an unanswered account', { matches: { rest: [strange] } }, null],
  ])('owes: %s', (_name, change, owed) => {
    const facts = own('accounts_owed', change)?.facts;
    expect(
      facts
        ? { allowed: facts.allowed, has: facts.has, make: facts.to_make.map(({ name }) => name) }
        : null,
    ).toEqual(owed);
    expect(asked('accounts_owed', change)).toHaveLength(owed ? 1 : 0);
  });

  it.each<[string, Given, string | null]>([
    ['a usable template', {}, null],
    ['no template', { settings: NO_TEMPLATE }, 'no_template'],
    ['one is chosen and cannot be used', { settings: TEMPLATE_UNUSABLE }, 'template_unusable'],
  ])('says why nothing can be made: %s', (_name, change, blocked) => {
    const need = own('accounts_owed', change);
    expect(need?.facts.blocked).toBe(blocked);
    expect(need?.answers).toEqual(blocked ? ['leave'] : ['make_accounts', 'leave']);
  });

  it('offers only "leave it" while other work is open', () => {
    const change = { people: [payer('brigantine')], accounts: [emby(), jellyfin()] };
    const busy = [work('copy', { pairs: [PAIR] })];
    expect(own('accounts_owed', { ...change, work: busy })?.answers).toEqual(['leave']);
  });

  it('does not offer to make while Jellyfin is not connected, and says nothing is blocked', () => {
    for (const settings of [
      JELLYFIN_GONE,
      { jellyfin: { ...JELLYFIN_GONE.jellyfin, template_id: null } },
    ])
      expect(own('accounts_owed', { settings })).toMatchObject({
        facts: { blocked: null },
        answers: ['leave'],
      });
  });

  it('is not `held` by held work of another kind', () => {
    const other = work('turn_off', { accounts: [], because: 'plan' }, { state: 'held' });
    expect(own('accounts_owed', { work: [other] })?.facts.held).toBe(false);
    expect(asked('many_new', { work: [other] })).toEqual([]);
  });

  describe('beside a make that stopped', () => {
    const make = (refusal: Refusal<WorkCode>) => work('make', slots(1), { refusal });
    const named = { slot: 1 as Slot, name: 'river' };
    const unknown = [step('make_account', 'unknown')];
    it.each<[string, Given]>([
      ['the name appeared', { work: [make(refuse('name_appeared', named))] }],
      [
        'the account is not new',
        { work: [make(refuse('account_not_new', named))], steps: unknown },
      ],
      ['no known result', { work: [make(refuse('result_unknown'))], steps: unknown }],
      ['an ordinary failure', { work: [make(refuse('unexpected'))] }],
    ])('is asked after "leave it" only: %s', (_name, change) => {
      expect(ownCodes(change)).toEqual(['work_stopped']);
      expect(all(change).map((need) => need.code)).toEqual(['work_stopped']);
      const left = { ...change, answers: [leave('work_stopped', '30')] };
      expect(ownCodes(left)).toEqual(['accounts_owed']);
    });

    it('is asked for the other slots', () => {
      const change = { people: [payer('galleon')], work: [make(refuse('unexpected'))] };
      expect(own('accounts_owed', change)?.facts).toMatchObject({
        allowed: 3,
        has: 0,
        to_make: [{ slot: 2 }, { slot: 3 }],
      });
    });

    it('waits for the first make while that has no result, also after a later one', () => {
      const later = work('make', slots(1), { id: 31, refusal: refuse('unexpected') });
      const change = { work: [make(refuse('result_unknown')), later], steps: unknown };
      const answers = [leave('work_stopped', '31')];
      expect(ownCodes({ ...change, answers })).toEqual(['work_stopped']);
    });

    it('waits for the first make while that may have made the name, also after a later one', () => {
      const later = work('make', slots(1), { id: 31, refusal: refuse('unexpected') });
      const change = { work: [make(refuse('name_appeared', named)), later] };
      const answers = [leave('work_stopped', '31')];
      expect(ownCodes({ ...change, answers })).toEqual(['work_stopped']);
    });
  });

  it('counts "leave it" again when the same plan returns', () => {
    const answers = [leave('accounts_owed', '1')];
    const asks = (who: Person) => ownCodes({ people: [who], answers });
    expect(asks(payer('sloop'))).toEqual([]);
    expect(asks(payer('brigantine', { plan_changed_at: seenAgo(60) }))).toEqual(['accounts_owed']);
    expect(asks(lapsed(60))).toEqual([]);
    expect(asks(payer('sloop', { qualifies_changed_at: seenAgo(5) }))).toEqual([]);
    // Another person's answer, or one to another question, counts for nothing.
    expect(ownCodes({ answers: [leave('accounts_owed', '1', 2)] })).toEqual(['accounts_owed']);
    expect(ownCodes({ answers: [leave('paid_but_off', '1')] })).toEqual(['accounts_owed']);
  });

  it('is one question about all whose make is held, and each on their own page', () => {
    const people = [1, 2, 3, 4, 5].map((id) => payer('sloop', { id: personId(id) }));
    // The third was left, the fourth has an account by now, the fifth is not held.
    const change: Given = {
      people,
      accounts: [jellyfin({ person_id: personId(4) })],
      work: [1, 2, 3, 4].map(held),
      answers: [leave('accounts_owed', '1', 3)],
    };
    expect(all(change)).toEqual([
      {
        code: 'many_new',
        about: { kind: 'people', people: [1, 2] },
        facts: {},
        answers: ['leave', 'open_one'],
      },
      expect.objectContaining({ code: 'accounts_owed', about: { kind: 'person', person_id: 5 } }),
    ]);
    expect(own('accounts_owed', change)).toMatchObject({
      about: { kind: 'person', person_id: 1 },
      facts: { held: true },
      answers: ['make_accounts', 'leave'],
    });
    expect(ownCodes(change)).toEqual(['accounts_owed']);
  });

  it('is not asked while an account is unanswered, and returns with the same people', () => {
    const change: Given = {
      people: [1, 2].map((id) => payer('sloop', { id: personId(id) })),
      work: [1, 2].map(held),
      settings: { switches: switches({ make: 60 }) },
    };
    const people = { kind: 'people', people: [1, 2] };
    const unanswered = { ...change, matches: { rest: [strange] } };
    expect(all(unanswered)).toEqual([
      expect.objectContaining({
        code: 'whose_account',
        about: people,
        facts: { unanswered: 1, guesses: [], making_paused: true },
      }),
    ]);
    expect(ownCodes(unanswered)).toEqual(['whose_account']);
    expect(all(change)).toEqual([expect.objectContaining({ code: 'many_new', about: people })]);
  });

  it('is not asked about somebody whose make is open again', () => {
    const open = work('make', slots(1), { id: 40 });
    expect(all({ work: [held(), open] })).toEqual([]);
  });
});

describe('whose_account', () => {
  const guesses = [guess(strange)];
  const making = { switches: switches({ make: 60 }) };
  const other = { ...strange, id: embyId(16) };
  const same_name = [{ account: strange, person_id: personId(1), slot: 1 as Slot }];

  const fits_several = [{ account: strange, people: [personId(1), personId(2)] }];

  it('counts a hundred same-name matches as one entry', () => {
    const everybody = Array.from({ length: 100 }, (_, index) => personId(index + 1));
    const matches = {
      same_name: everybody.map((person_id) => ({
        account: { ...strange, id: embyId(1000 + person_id) },
        person_id,
        slot: 1 as Slot,
      })),
    };
    expect(all({ people: everybody.map((id) => payer('sloop', { id })), matches })).toEqual([
      {
        code: 'whose_account',
        about: { kind: 'people', people: everybody },
        facts: { unanswered: 100, guesses: [], making_paused: false },
        answers: ['go_to_matches'],
      },
    ]);
  });

  it('counts an account that fits several people as unanswered, and gives nobody a guess', () => {
    const facts = own('whose_account', { matches: { fits_several, rest: [other] } })?.facts;
    expect(facts).toMatchObject({ unanswered: 2, guesses: [] });
    // Making waits for it like for any other.
    expect(ownCodes({ matches: { fits_several } })).toEqual(['whose_account']);
  });

  it('gives an exact same name the reason that holds for it', () => {
    expect(own('whose_account', { matches: { same_name, guesses } })?.facts.guesses).toEqual([
      guess(strange, { reasons: ['username_alike'] }),
      guess(strange),
    ]);
  });

  it.each<[string, Given, 'alone' | 'counted' | null]>([
    [
      'a guess about somebody who qualifies',
      { accounts: [jellyfin()], matches: { guesses } },
      'alone',
    ],
    [
      'a guess about somebody who lost their plan',
      { people: [lapsed(5)], matches: { guesses } },
      'alone',
    ],
    [
      'a guess about somebody who never qualified',
      { people: [stranger()], matches: { guesses } },
      null,
    ],
    [
      'a guess about somebody with free access and no plan',
      { people: [lapsed(5, { keep: 'free' })], matches: { guesses } },
      null,
    ],
    [
      'the guessed account is off',
      { accounts: [jellyfin()], matches: { guesses: [guess({ ...strange, is_on: false })] } },
      null,
    ],
    [
      'a guess about somebody else',
      {
        accounts: [jellyfin()],
        matches: { guesses: [guess(strange, { person_id: personId(2) })] },
      },
      null,
    ],
    ['pays, has too few, and accounts are left over', { matches: { rest: [strange] } }, 'counted'],
    [
      'an account of exactly their name, and they pay',
      { accounts: [jellyfin()], matches: { same_name } },
      'counted',
    ],
    [
      'an account of exactly their name, and they lost their plan',
      { people: [lapsed(5)], matches: { same_name } },
      'counted',
    ],
    [
      'an account of exactly their name, and another that is guessed',
      { accounts: [jellyfin()], matches: { same_name, guesses } },
      'alone',
    ],
    [
      'an account of exactly their name, and the guessed one is off',
      {
        accounts: [jellyfin()],
        matches: { same_name, guesses: [guess({ ...strange, is_on: false })] },
      },
      'counted',
    ],
    [
      'an account fits them and somebody else, and they have all',
      { accounts: [jellyfin()], matches: { fits_several } },
      null,
    ],
    [
      'an account fits them and somebody else, and they have too few',
      { matches: { fits_several } },
      'counted',
    ],
    [
      'pays, has too few, and an account has exactly the name of somebody else',
      { matches: { same_name: [{ ...same_name[0]!, person_id: personId(2) }] } },
      'counted',
    ],
    [
      'pays, has all, and accounts are left over',
      { accounts: [emby()], matches: { rest: [strange] } },
      null,
    ],
    ['nothing is unanswered', {}, null],
  ])('%s', (_name, change, how) => {
    const need = own('whose_account', change);
    expect(need?.about ?? null).toEqual(how ? { kind: 'person', person_id: 1 } : null);
    expect(asked('whose_account', change).map((one) => one.about)).toEqual(
      how === 'alone'
        ? [{ kind: 'person', person_id: 1 }]
        : how === 'counted'
          ? [{ kind: 'people', people: [1] }]
          : [],
    );
  });

  it('is asked while switch 1 is on, although nobody is short of an account', () => {
    const change = { accounts: [emby()], matches: { rest: [strange] }, settings: making };
    expect(all(change)).toEqual([
      {
        code: 'whose_account',
        about: { kind: 'people', people: [] },
        facts: { unanswered: 1, guesses: [], making_paused: true },
        answers: ['go_to_matches'],
      },
    ]);
    expect(ownCodes(change)).toEqual([]);
    expect(all({ accounts: [emby()], settings: making })).toEqual([]);
  });

  it('counts each account once, and nobody twice', () => {
    const change: Given = {
      people: [payer('sloop'), payer('sloop', { id: personId(2) })],
      matches: { guesses: [guess(strange), guess(strange)], rest: [other] },
    };
    expect(asked('whose_account', change)).toEqual([
      {
        code: 'whose_account',
        about: { kind: 'person', person_id: 1 },
        facts: {
          unanswered: 2,
          guesses: [guess(strange), guess(strange)],
          making_paused: false,
        },
        answers: ['go_to_matches'],
      },
      expect.objectContaining({ about: { kind: 'people', people: [2] } }),
    ]);
  });
});

describe('work_stopped', () => {
  const stop = refuse('media_offline', { server: 'jellyfin' });
  const nameTaken = refuse('name_taken', { slot: 1, name: 'river', server: 'jellyfin' });
  const appeared = refuse('name_appeared', { slot: 1, name: 'river' });
  const incomplete = refuse('copy_incomplete', {
    pair: PAIR,
    copy: { end: 'copy_incomplete', at: ago(50), history_at: T0, counts: COUNTS },
  });
  const unclean = jellyfin({
    copied_from: null,
    copied_at: null,
    copy_facts: copy({ end: 'copy_incomplete', at: ago(50) }),
  });
  const again = ['again', 'leave'];
  const turnOff = (because: 'owner' | 'plan', change = {}) =>
    work('turn_off', { accounts: [jellyfinId(20)], because }, { refusal: stop, ...change });
  const turnOn = (change = {}) =>
    work('turn_on', { accounts: [jellyfinId(20)] }, { refusal: stop, ...change });
  const copying = (change = {}) =>
    work('copy', { pairs: [PAIR] }, { refusal: incomplete, ...change });
  const endEmby = (change = {}) =>
    work('end_emby', { pairs: [PAIR] }, { refusal: stop, ...change });
  const moving = (change = {}) =>
    work(
      'move',
      { pairs: [{ emby: PAIR.emby, jellyfin: { slot: 1, typed_name: null } }] },
      { refusal: stop, ...change },
    );
  const making = (refusal: Parameters<typeof work>[2] = { refusal: stop }, ...of: Slot[]) =>
    work('make', slots(...(of.length ? of : [1 as Slot])), refusal);
  const done = step('copy', 'done', { facts: { item: 0, copy: copy({ end: 'copy_incomplete' }) } });

  it.each<[string, Given, readonly string[] | null]>([
    // The reason: it was not done, it is still wanted, and nothing later was about the same.
    ['a make that made nothing', { work: [making()] }, again],
    [
      'a make stopped by the owner',
      { work: [making({ refusal: refuse('stopped_by_owner', { copy: null }) })] },
      null,
    ],
    ['a make that is done', { accounts: [jellyfin()], work: [making()] }, null],
    [
      'a make whose account has no template yet',
      { accounts: [jellyfin({ set_up_at: null })], work: [making()] },
      again,
    ],
    ['a make, and the plan is gone', { people: [lapsed(5)], work: [making()] }, null],
    [
      'a make above the plan of now',
      { accounts: [jellyfin()], work: [making(undefined, 2)] },
      null,
    ],
    [
      'a make, and a later one for the same slot',
      { work: [making(), making({ id: 31, refusal: refuse('stopped_by_owner', { copy: null }) })] },
      null,
    ],
    [
      'a make, and a later one was passed over',
      {
        work: [
          making(),
          making({ id: 31, by: 'automatic', occasion: seenAgo(5), passed: 'changed' }),
        ],
      },
      again,
    ],
    [
      'a make, and a later one is held',
      {
        work: [making(), making({ id: 31, by: 'automatic', occasion: seenAgo(5), state: 'held' })],
      },
      again,
    ],
    ['a make that was passed over', { work: [making({ passed: 'matching_open' })] }, null],
    [
      'a make without a usable template',
      {
        work: [making({ refusal: refuse('no_template') })],
        settings: NO_TEMPLATE,
      },
      ['leave'],
    ],
    ['a turn-off that did not happen', { accounts: [jellyfin()], work: [turnOff('owner')] }, again],
    [
      'a turn-off on a server that is not connected',
      {
        accounts: [emby()],
        work: [
          work(
            'turn_off',
            { accounts: [embyId(10)], because: 'owner' },
            {
              refusal: refuse('media_offline', { server: 'emby' }),
            },
          ),
        ],
        settings: EMBY_GONE,
      },
      again,
    ],
    [
      'a turn-on on a server that is not connected',
      {
        accounts: [emby(off('owner'))],
        work: [work('turn_on', { accounts: [embyId(10)] }, { refusal: stop })],
        settings: EMBY_GONE,
      },
      ['leave'],
    ],
    [
      'a turn-off, and the account is missing now',
      { accounts: [jellyfin({ missing_since: T1 })], work: [turnOff('owner')] },
      null,
    ],
    [
      'a turn-off that happened after all',
      { accounts: [jellyfin(off(null))], work: [turnOff('owner')] },
      null,
    ],
    [
      'a turn-off because of the plan, and the plan is back',
      { accounts: [jellyfin()], work: [turnOff('plan')] },
      null,
    ],
    [
      'a turn-off, and the account became protected',
      {
        accounts: [jellyfin({ protected: true })],
        work: [turnOff('owner', { refusal: refuse('protected_account', { account: null }) })],
      },
      ['leave'],
    ],
    [
      'a turn-off of an account that is not theirs now',
      { accounts: [emby()], work: [turnOff('owner')] },
      null,
    ],
    [
      'a turn-off, and it was turned on by hand later',
      {
        accounts: [jellyfin()],
        work: [turnOff('owner'), turnOn({ id: 31, refusal: undefined, state: 'done' })],
      },
      null,
    ],
    [
      'a turn-on that did not happen',
      { accounts: [jellyfin(off('owner'))], work: [turnOn()] },
      again,
    ],
    ['a turn-on that happened after all', { accounts: [jellyfin()], work: [turnOn()] }, null],
    [
      'a turn-on the plan does not cover now',
      { people: [stranger()], accounts: [jellyfin(off('owner'))], work: [turnOn()] },
      null,
    ],
    [
      'a turn-on, and the owner turned it off later',
      {
        accounts: [jellyfin(off('owner'))],
        work: [turnOn(), turnOff('owner', { id: 31, refusal: undefined, state: 'done' })],
      },
      null,
    ],
    // A copy: a new one is the way on once it has started, "try again" only before that.
    [
      'a copy that was not clean',
      { accounts: [emby(), unclean], work: [copying()], steps: [done] },
      ['copy', 'leave'],
    ],
    [
      'a copy that was not clean, and the file is too old',
      {
        accounts: [emby(), unclean],
        work: [copying()],
        steps: [done],
        files: { history: OLD_FILE },
      },
      ['leave'],
    ],
    [
      'a copy that was not clean, and the Jellyfin account is off',
      { accounts: [emby(), { ...unclean, ...off('owner') }], work: [copying()], steps: [done] },
      ['leave'],
    ],
    [
      'a copy that never started',
      { accounts: [emby(), unclean], work: [copying({ refusal: stop })] },
      again,
    ],
    [
      'a copy that never started, and the file is too old',
      {
        accounts: [emby(), unclean],
        work: [copying({ refusal: stop })],
        files: { items: OLD_FILE },
      },
      ['leave'],
    ],
    [
      'a second copy that never started, of a pair that counts as copied',
      { accounts: [emby(), jellyfin()], work: [copying({ refusal: stop })] },
      again,
    ],
    [
      'a copy, and that pair was copied since',
      {
        accounts: [emby(), jellyfin({ copied_at: ago(10), copy_facts: copy({ at: ago(10) }) })],
        work: [copying()],
        steps: [done],
      },
      null,
    ],
    [
      'a copy, and a later one was stopped by the owner',
      {
        accounts: [emby(), unclean],
        work: [copying(), copying({ id: 31, refusal: refuse('stopped_by_owner', { copy: null }) })],
        steps: [done],
      },
      null,
    ],
    [
      'a copy without a plan or free access',
      { people: [stranger()], accounts: [emby(), unclean], work: [copying()], steps: [done] },
      null,
    ],
    [
      'a copy whose read-back failed',
      {
        accounts: [emby(), unclean],
        work: [copying({ refusal: refuse('result_unknown') })],
        steps: [step('copy', 'unknown')],
      },
      ['check', 'copy', 'leave'],
    ],
    [
      'the same, and the pair was copied before',
      {
        accounts: [emby(), jellyfin()],
        work: [copying({ refusal: refuse('result_unknown') })],
        steps: [step('copy', 'unknown')],
      },
      ['check', 'leave'],
    ],
    [
      'a copy that was not clean, and the Emby account is protected',
      { accounts: [emby({ protected: true }), unclean], work: [copying()], steps: [done] },
      ['leave'],
    ],
    [
      'a copy that was not clean, and the Jellyfin account is protected',
      { accounts: [emby(), { ...unclean, protected: true }], work: [copying()], steps: [done] },
      ['leave'],
    ],
    [
      'a copy that was not clean, and other work is open',
      {
        accounts: [emby(), unclean],
        work: [copying(), turnOff('owner', { id: 31, refusal: undefined })],
        steps: [done],
      },
      ['leave'],
    ],
    [
      'a copy that was not clean, and the last copy of another pair waits',
      {
        accounts: [emby(), unclean],
        work: [
          copying(),
          work(
            'end_emby',
            { pairs: [{ emby: embyId(11), jellyfin: jellyfinId(21) }] },
            { id: 31, waits_for: 'next_emby_file' },
          ),
        ],
        steps: [done],
      },
      ['leave'],
    ],
    ['a move that made nothing', { accounts: [emby()], work: [moving()] }, again],
    [
      'a move whose name appeared, and the Emby account is not theirs now',
      { accounts: [], work: [moving({ refusal: appeared })] },
      ['leave'],
    ],
    ['a move, and the Emby account is not theirs now', { accounts: [], work: [moving()] }, null],
    [
      'a move without a usable template',
      {
        accounts: [emby()],
        work: [moving()],
        settings: NO_TEMPLATE,
      },
      ['leave'],
    ],
    [
      'an End Emby that did not turn Emby off',
      { accounts: [emby(), jellyfin()], work: [endEmby()] },
      again,
    ],
    [
      'an End Emby whose last copy never came',
      {
        accounts: [emby(off('emby_ended')), jellyfin()],
        work: [
          endEmby({
            refusal: refuse('history_not_ready', { reason: 'file_too_old', made_at: T0 }),
          }),
        ],
      },
      ['again', 'copy', 'leave'],
    ],
    [
      'an End Emby whose last copy was not clean',
      {
        accounts: [emby(off('emby_ended')), unclean],
        work: [endEmby({ refusal: incomplete })],
        steps: [step('turn_off', 'done'), { ...done, n: 2 }],
      },
      ['copy', 'leave'],
    ],
    [
      'an End Emby, and Emby was turned on again later',
      {
        accounts: [emby(), jellyfin()],
        work: [endEmby(), work('turn_on', { accounts: [embyId(10)] }, { id: 31, state: 'done' })],
      },
      null,
    ],
    // `login_undelivered` asks about it.
    [
      'the sending of a login',
      {
        accounts: [jellyfin()],
        logins: [kept()],
        work: [work('send_login', { account: PAIR.jellyfin }, { refusal: stop })],
      },
      null,
    ],
    // Names.
    [
      'a name that is taken',
      { work: [making({ refusal: nameTaken })] },
      ['again', 'another_name', 'leave'],
    ],
    [
      'an account that appeared, and the result is not known',
      { work: [making({ refusal: appeared })], steps: [step('make_account', 'unknown')] },
      ['check', 'leave'],
    ],
    [
      'an account that appeared, and the plan is gone',
      {
        people: [lapsed(5)],
        work: [making({ refusal: appeared })],
        steps: [step('make_account', 'not_done')],
      },
      ['leave'],
    ],
    [
      'a make without a known result, and the plan is gone',
      {
        people: [lapsed(5)],
        work: [making({ refusal: refuse('result_unknown') })],
        steps: [step('make_account', 'unknown')],
      },
      ['check', 'leave'],
    ],
    [
      'a make answered with an account that was there',
      {
        work: [making({ refusal: refuse('account_not_new', { slot: 1, name: 'river' }) })],
        steps: [step('make_account', 'unknown')],
      },
      ['leave'],
    ],
    [
      'only the last attempt of a step counts',
      {
        work: [making()],
        steps: [step('make_account', 'unknown', { attempt: 2 }), step('make_account', 'refused')],
      },
      ['check', 'leave'],
    ],
    [
      'a message without a result forbids nothing',
      {
        people: [payer('brigantine')],
        accounts: [jellyfin()],
        work: [making(undefined, 1, 2)],
        steps: [step('send_login', 'unknown', { n: 3 })],
      },
      again,
    ],
    [
      'other work of theirs is open',
      {
        people: [payer('brigantine')],
        accounts: [emby(), jellyfin()],
        work: [making(undefined, 2), work('copy', { pairs: [PAIR] }, { id: 31 })],
      },
      ['leave'],
    ],
    [
      'being checked for 29 minutes',
      {
        work: [making({ state: 'checking' })],
        steps: [step('make_account', 'unknown', { sent_at: ago(29) })],
      },
      null,
    ],
    [
      'being checked for 30 minutes',
      {
        work: [making({ state: 'checking' })],
        steps: [step('make_account', 'unknown', { sent_at: ago(30) })],
      },
      ['check', 'leave'],
    ],
    ['running for an hour', { work: [making({ state: 'running' })] }, null],
  ])('%s', (_name, change, answers) => {
    const found = asked('work_stopped', change);
    expect(own('work_stopped', change)?.answers ?? null).toEqual(answers);
    expect(found.map((need) => need.answers)).toEqual(answers ? [answers] : []);
  });

  describe('turning on or off is not tried again where that can only answer `changed`', () => {
    const LEAVE = ['leave'];
    const J = { server: 'jellyfin', server_id: JELLYFIN_SERVER, account_id: onJellyfin('j-river') };
    const J2 = { ...J, account_id: onJellyfin('j-river-2') };
    const roleMissing = discordRead({ code: 'role_missing' });
    const refused = discordRead({ code: 'discord_refused' });
    const erased = discordRead({ baseline_at: null });
    const gone = lapsed(60);
    /** Of the account in slot 2, which Sloop does not cover. */
    const offBecause = (because: 'owner' | 'plan' | 'free_ended', change = {}) =>
      work('turn_off', { accounts: [jellyfinId(21)], because }, { refusal: stop, ...change });
    const answers = (change: Given) =>
      asked('work_stopped', change)
        .filter((need) => need.facts.work_id === 30)
        .map((need) => need.answers);
    const second = [jellyfin(), secondJellyfin()];
    const third = secondJellyfin({
      id: jellyfinId(22),
      slot: 3,
      account_id: onJellyfin('j-river-3'),
    });
    const loses = smaller('galleon', 'sloop', 60, { plan_smaller_accounts: [jellyfinId(21)] });

    describe('by the plan', () => {
      it.each<[string, Given, Given]>([
        [
          'two plan roles (D16)',
          { people: [loses] },
          { people: [{ ...loses, roles: [...loses.roles, role('galleon')] }] },
        ],
        ['the baseline is erased (D16)', { people: [loses] }, { readings: erased }],
        ['a chosen role is missing (D5)', { people: [loses] }, { readings: roleMissing }],
        ['Discord is switched off (T11)', { people: [loses] }, { settings: DISCORD_OFF }],
        ['no Discord server is chosen', { people: [loses] }, { settings: NO_DISCORD_SERVER }],
        ['Discord refused the last reading (F1)', { people: [loses] }, { readings: refused }],
        [
          'the decrease no longer claims the account (D6)',
          { people: [loses] },
          { people: [{ ...loses, plan_smaller_accounts: [] }] },
        ],
        [
          'the account was unlinked and linked again, and the decrease claims another (D6)',
          { people: [loses], accounts: [...second, third] },
          { people: [{ ...loses, plan_smaller_accounts: [jellyfinId(22)] }] },
        ],
        [
          'only the number of the plan was lowered',
          { people: [loses] },
          { people: [payer('sloop')] },
        ],
      ])('%s', (_name, before, after) => {
        const given_ = (because: 'owner' | 'plan', more: Given): Given => ({
          accounts: second,
          work: [offBecause(because)],
          ...before,
          ...more,
        });
        expect(answers(given_('plan', {}))).toEqual([again]);
        expect(answers(given_('plan', after))).toEqual([LEAVE]);
        expect(answers(given_('owner', after))).toEqual([again]);
      });

      it.each<[string, Given]>([
        ['a chosen role is missing (D7)', { readings: roleMissing }],
        ['Discord is switched off', { settings: DISCORD_OFF }],
        ['Discord refused the last reading', { readings: refused }],
        ['the baseline is erased', { readings: erased }],
        ['two plan roles', { people: [twoPlans()] }],
      ])('after free access ended: %s', (_name, after) => {
        const ended = { people: [payer('sloop')], accounts: second };
        // No decrease was seen, and none is asked for.
        expect(answers({ ...ended, work: [offBecause('free_ended')] })).toEqual([again]);
        expect(answers({ ...ended, work: [offBecause('free_ended')], ...after })).toEqual([LEAVE]);
        expect(answers({ ...ended, work: [offBecause('owner')], ...after })).toEqual([again]);
      });

      it('for a lost plan too', () => {
        const lost = { people: [gone], accounts: second, work: [offBecause('plan')] };
        expect(answers(lost)).toEqual([again]);
        expect(answers({ ...lost, readings: roleMissing })).toEqual([LEAVE]);
        expect(answers({ ...lost, readings: erased })).toEqual([LEAVE]);
      });
      it('but it is while the last reading failed in another way, or there was none', () => {
        const ended = { people: [payer('sloop')], accounts: second };
        const work_ = [offBecause('free_ended')];
        const offline = discordRead({ code: 'discord_offline' });
        expect(answers({ ...ended, work: work_, readings: offline })).toEqual([again]);
        const never = { discord: null, emby: null, jellyfin: null };
        expect(answers({ ...ended, work: work_, readings: never })).toEqual([again]);
      });
      it('but it is for somebody who was added by name, who has no roles', () => {
        const added = stranger({ discord_id: null, in_server: false });
        const ended = { people: [added], accounts: second, work: [offBecause('free_ended')] };
        expect(answers({ ...ended, readings: roleMissing })).toEqual([again]);
        expect(answers({ ...ended, readings: erased })).toEqual([again]);
        expect(answers({ ...ended, settings: DISCORD_OFF })).toEqual([again]);
      });
      it('and automatic work goes by the plan whatever it says', () => {
        const auto = offBecause('owner', { occasion: seenAgo(60) });
        const given_ = { accounts: second, work: [auto] };
        expect(answers({ ...given_, people: [loses] })).toEqual([again]);
        expect(answers({ ...given_, people: [loses], readings: roleMissing })).toEqual([LEAVE]);
        expect(answers({ ...given_, people: [payer('sloop')] })).toEqual([LEAVE]);
      });
    });

    describe('a turn-on that could only answer `not_connected`', () => {
      const stopped: Given = { accounts: [jellyfin(off('owner'))], work: [turnOn()] };
      it.each<[string, Given]>([
        ['Discord is switched off (F6)', { settings: DISCORD_OFF }],
        ['no Discord server is chosen', { settings: NO_DISCORD_SERVER }],
      ])('is not tried again while %s', (_name, unclear) => {
        expect(answers(stopped)).toEqual([again]);
        expect(answers({ ...stopped, ...unclear })).toEqual([LEAVE]);
      });
      it('but is for somebody with free access, who needs no Discord', () => {
        const free = { ...stopped, people: [person({ keep: 'free' })] };
        expect(answers({ ...free, settings: DISCORD_OFF })).toEqual([again]);
      });
    });

    describe('when newer work has decided about the account', () => {
      const newer = (change: object = {}) =>
        step('turn_off', 'done', { work_id: 31, target: J, ...change });
      const on = (more: Given): Given => ({
        accounts: [jellyfin(off('owner'))],
        work: [turnOn()],
        ...more,
      });
      it('which was somebody else’s, who had the account in between (D3)', () => {
        const theirs = turnOff('owner', {
          id: 31,
          person_id: personId(2),
          refusal: undefined,
          state: 'done',
        });
        const given_ = on({ people: [person(), person({ id: personId(2) })] });
        expect(answers({ ...given_, work: [turnOn(), theirs] })).toEqual([again]);
        expect(answers({ ...given_, work: [turnOn(), theirs], steps: [newer()] })).toEqual([LEAVE]);
      });
      it('which found it off already and was then passed over (D4)', () => {
        const passed = turnOff('plan', {
          id: 31,
          refusal: undefined,
          by: 'automatic',
          occasion: seenAgo(20),
          passed: 'changed',
        });
        const given_ = on({ work: [turnOn(), passed] });
        expect(answers(given_)).toEqual([again]);
        expect(answers({ ...given_, steps: [newer({ sent_at: null })] })).toEqual([LEAVE]);
      });
      it('and a turn-off by hand is then not tried again either', () => {
        const passed = turnOff('plan', { id: 31, refusal: undefined, passed: 'changed' });
        const given_ = { accounts: [jellyfin()], work: [turnOff('owner'), passed] };
        expect(answers(given_)).toEqual([again]);
        expect(answers({ ...given_, steps: [newer()] })).toEqual([LEAVE]);
      });
      it.each<[string, object, readonly string[]]>([
        ['waits', { state: 'waiting', target: null, sent_at: null }, again],
        // The records never hold this. The engine asks for both.
        ['waits, whatever its target', { state: 'waiting', sent_at: null }, again],
        ['was refused', { state: 'refused', code: 'media_refused' }, again],
        ['did nothing', { state: 'not_done', code: 'no_effect' }, again],
        ['ended `changed`', { state: 'not_done', code: 'changed' }, LEAVE],
        ['has no result', { state: 'unknown', code: 'result_unknown' }, LEAVE],
        ['is on its way', { state: 'sent' }, LEAVE],
        ['is done', {}, LEAVE],
      ])('whose step %s', (_name, change, expected) => {
        const theirs = turnOff('owner', { id: 31, person_id: personId(2), refusal: stop });
        const given_ = on({ work: [turnOn(), theirs], steps: [newer(change)] });
        expect(answers(given_)).toEqual([expected]);
      });
    });

    describe('with two accounts, while one of them can still be switched', () => {
      const both = { accounts: [jellyfinId(20), jellyfinId(21)] };
      const own_ = (n: number, state: 'done' | 'refused') =>
        step('turn_on', state, { n, facts: { item: n - 1 }, target: n === 1 ? J : J2 });
      const newer = (target: object) => step('turn_off', 'done', { work_id: 31, target });
      const given_ = (...steps: Step[]): Given => ({
        people: [payer('brigantine')],
        accounts: [jellyfin(off('owner')), secondJellyfin(off('owner'))],
        work: [
          work('turn_on', both, { refusal: stop }),
          turnOff('owner', { id: 31, person_id: personId(2), refusal: stop }),
        ],
        steps,
      });
      it('it is tried again, but not for one whose own step is done', () => {
        const refused = [own_(1, 'refused'), own_(2, 'refused')];
        expect(answers(given_(...refused, newer(J)))).toEqual([again]);
        expect(answers(given_(...refused, newer(J), newer(J2)))).toEqual([LEAVE]);
        // The first went on, and off again outside this app. Its step is not sent again.
        const half = [own_(1, 'done'), own_(2, 'refused')];
        expect(answers(given_(...half))).toEqual([again]);
        expect(answers(given_(...half, newer(J2)))).toEqual([LEAVE]);
      });
    });
  });

  describe('names an account that later work named and never reached (T12)', () => {
    const J = { server: 'jellyfin', server_id: JELLYFIN_SERVER, account_id: onJellyfin('j-river') };
    const both = { accounts: [jellyfinId(20), jellyfinId(21)] };
    /** Turning on both stopped, and then turning off the first did. */
    const given_ = (newer: object, ...steps: Step[]): Given => ({
      people: [payer('brigantine')],
      accounts: [jellyfin(off('owner')), secondJellyfin(off('owner'))],
      work: [work('turn_on', both, { refusal: stop }), turnOff('owner', { id: 31, ...newer })],
      steps,
    });
    const says = (change: Given) =>
      asked('work_stopped', change)
        .filter((need) => need.facts.work_id === 30)
        .map(({ answers, facts }) => [answers, ids(facts.accounts)]);
    const newer = (change: object = {}) =>
      step('turn_off', 'done', { work_id: 31, target: J, ...change });
    const cancelled = { refusal: refuse('stopped_by_owner', { copy: null }) };

    it('because trying again would switch it', () => {
      expect(says(given_({}))).toEqual([[again, [20, 21]]]);
      expect(says(given_(cancelled))).toEqual([[again, [20, 21]]]);
      const refused = newer({ state: 'refused', code: 'media_refused' });
      expect(says(given_({}, refused))).toEqual([[again, [20, 21]]]);
    });
    it('but not one that it has decided about, or is still to come to', () => {
      expect(says(given_({}, newer()))).toEqual([[again, [21]]]);
      const running = { refusal: undefined, state: 'running' };
      expect(says(given_(running))).toEqual([[['leave'], [21]]]);
    });
    it('nor one that trying again does not come to', () => {
      const own_ = step('turn_on', 'done', { target: J });
      expect(says(given_(cancelled, own_))).toEqual([[again, [21]]]);
    });
    it('and is not asked about for that account alone', () => {
      const alone = { ...given_({}), work: [turnOn(), turnOff('owner', { id: 31 })] };
      expect(says(alone)).toEqual([]);
      expect(says({ ...alone, work: [turnOn()] })).toEqual([[again, [20]]]);
    });
  });

  describe('trying a pair again needs both sides, and Jellyfin on', () => {
    const two = [
      emby(),
      jellyfin({ copied_from: null, copied_at: null, copy_facts: null }),
    ] as const;
    it.each<[string, Given, readonly string[]]>([
      ['both can be used', { accounts: [...two] }, again],
      ['Emby is not connected', { accounts: [...two], settings: EMBY_GONE }, ['leave']],
      ['Jellyfin is not connected', { accounts: [...two], settings: JELLYFIN_GONE }, ['leave']],
      ['Emby protected', { accounts: [{ ...two[0], protected: true }, two[1]] }, ['leave']],
      ['Emby missing', { accounts: [{ ...two[0], missing_since: T1 }, two[1]] }, ['leave']],
      ['Jellyfin protected', { accounts: [two[0], { ...two[1], protected: true }] }, ['leave']],
      ['Jellyfin missing', { accounts: [two[0], { ...two[1], missing_since: T1 }] }, ['leave']],
      ['Jellyfin off', { accounts: [two[0], { ...two[1], ...off('owner') }] }, ['leave']],
    ])('%s', (_name, change, answers) => {
      for (const stopped of [copying({ refusal: stop }), endEmby()])
        expect(own('work_stopped', { ...change, work: [stopped] })?.answers).toEqual(answers);
    });

    it('is not offered for the template, which no reading has marked', () => {
      const template = { ...two[1], account_id: onJellyfin('j-template') };
      for (const stopped of [copying({ refusal: stop }), endEmby()])
        for (const settings of [{}, TEMPLATE_UNUSABLE]) {
          const change = { accounts: [two[0], template], work: [stopped], settings };
          expect(own('work_stopped', change)?.answers).toEqual(['leave']);
        }
    });

    it('is enough for one of two pairs', () => {
      const pairs = [PAIR, { emby: embyId(11), jellyfin: jellyfinId(21) }];
      const accounts = [
        ...two,
        emby({ id: embyId(11), slot: 2 as Slot, protected: true }),
        secondJellyfin(),
      ];
      const change = { people: [payer('brigantine')], accounts };
      const stopped = work('copy', { pairs }, { refusal: stop });
      expect(own('work_stopped', { ...change, work: [stopped] })?.answers).toEqual(again);
    });

    it('takes a move whose account is made and not finished, also if it is off', () => {
      const half = jellyfin({ set_up_at: null, copy_facts: null, ...off(null) });
      const change = { accounts: [emby(), half], work: [moving()] };
      expect(own('work_stopped', change)?.answers).toEqual(again);
      expect(own('work_stopped', change)?.facts.accounts).toEqual([accountFact(half)]);
    });
  });

  it.each<[string, Given]>([
    ['a make', { work: [making()] }],
    ['a move', { accounts: [emby()], work: [moving()] }],
  ])('is not tried again while nothing can be made: %s', (_name, change) => {
    const answers = (more: Given) => own('work_stopped', { ...change, ...more })?.answers;
    expect(answers({})).toEqual(again);
    expect(answers({ settings: JELLYFIN_GONE })).toEqual(['leave']);
    expect(answers({ people: [twoPlans()] })).toEqual(['leave']);
  });

  it('is not tried again when the account it made may not be named', () => {
    const answers = (state: object, ...of: Slot[]) =>
      own('work_stopped', {
        people: [payer('brigantine')],
        accounts: [jellyfin({ set_up_at: null, ...state })],
        work: [making(undefined, ...of)],
      })?.answers;
    expect(answers({})).toEqual(again);
    expect(answers({ missing_since: T1 })).toEqual(['leave']);
    expect(answers({ protected: true })).toEqual(['leave']);
    // The second slot has no account yet.
    expect(answers({ missing_since: T1 }, 1, 2)).toEqual(again);
  });

  it('does not turn on again for two plan roles', () => {
    const change = { people: [twoPlans()], accounts: [jellyfin(off('owner'))], work: [turnOn()] };
    expect(own('work_stopped', change)?.answers).toEqual(['leave']);
  });

  it('names the accounts that are not finished', () => {
    const both = { accounts: [embyId(10), jellyfinId(20)] };
    const named = (change: Given) => ids(own('work_stopped', change)?.facts.accounts);
    const turned = work('turn_off', { ...both, because: 'owner' }, { refusal: stop });
    expect(named({ accounts: [emby(off('owner')), jellyfin()], work: [turned] })).toEqual([20]);
    const on_again = work('turn_on', both, { refusal: stop });
    expect(named({ accounts: [emby(off('plan')), jellyfin()], work: [on_again] })).toEqual([10]);
    const half = jellyfin({ set_up_at: null });
    expect(named({ accounts: [half], work: [making()] })).toEqual([20]);
    expect(named({ work: [making()] })).toEqual([]);
    const sending = work(
      'send_login',
      { account: jellyfinId(20) },
      { state: 'checking', created_at: ago(40) },
    );
    expect(named({ accounts: [jellyfin()], work: [sending] })).toEqual([20]);
    for (const pair of [copying(), endEmby()])
      expect(named({ accounts: [emby(), unclean], work: [pair] })).toEqual([]);
  });

  it('has the code, the refused name and the pairs as facts', () => {
    expect(own('work_stopped', { work: [making({ refusal: nameTaken })] })?.facts).toEqual({
      work_id: 30,
      kind: 'make',
      refusal: nameTaken,
      accounts: [],
      to_make: [{ slot: 1, name: 'river' }],
      pairs: [],
      to_copy: [],
    });
    const invalid = refuse('name_not_valid', { slot: 2 });
    const second = { accounts: [emby()], people: [payer('brigantine')] };
    expect(
      own('work_stopped', { ...second, work: [making({ refusal: invalid }, 2)] })?.facts.to_make,
    ).toEqual([{ slot: 2, name: 'river_2' }]);
    const accounts = [emby(), unclean];
    const facts = own('work_stopped', { accounts, work: [copying()], steps: [done] })?.facts;
    expect(facts?.pairs).toEqual([
      {
        emby: accountFact(accounts[0]!),
        jellyfin: accountFact(unclean),
        copied_at: null,
        last: { end: 'copy_incomplete', at: ago(50), history_at: T0, counts: COUNTS },
      },
    ]);
    // The interface gets none of Emby's own IDs.
    expect(JSON.stringify(facts)).not.toContain('e-river');
    const checking = making({ state: 'checking', created_at: ago(40) });
    expect(own('work_stopped', { work: [checking] })?.facts.refusal).toEqual(
      refuse('result_unknown'),
    );
  });

  it('is left for that work alone', () => {
    const second = turnOff('owner', { id: 31 });
    const change = { people: [payer('brigantine')], accounts: [jellyfin()] };
    const stopped = [making(undefined, 2), second];
    const left = (...facts: string[]) =>
      asked('work_stopped', {
        ...change,
        work: stopped,
        answers: facts.map((fact) => leave('work_stopped', fact)),
      }).map((need) => need.facts.work_id);
    expect(left()).toEqual([30, 31]);
    expect(left('31')).toEqual([30]);
    expect(left('30', '31')).toEqual([]);
  });
});

describe('a stopped End Emby and the last day', () => {
  const FIRST = PAIR;
  const SECOND = { emby: embyId(11), jellyfin: jellyfinId(21) };
  const refused = refuse('media_refused', { server: 'emby' });
  const fromSecond = { ...copy().from, account_id: onEmby('e-river-2') };
  /** End Emby for both. The first went off at `T1`; Emby refused the second. */
  const stopped = work('end_emby', { pairs: [FIRST, SECOND] }, { refusal: refused });
  const second = secondJellyfin({
    copied_from: fromSecond,
    copied_at: T1,
    copy_facts: copy({ from: fromSecond }),
  } as Partial<AccountOn<'jellyfin'>>);
  /** The last copy into the first Jellyfin account. */
  const into = (last: Partial<StoredCopy>) =>
    jellyfin({
      copied_at: ago(20),
      copy_facts: copy({ at: ago(20), ...last }),
    } as Partial<AccountOn<'jellyfin'>>);
  const old = into({ history_at: T0 });
  const ended = emby(off('emby_ended'));
  const later = (kind: 'copy' | 'end_emby', change: object = { state: 'done' }) =>
    work(kind, { pairs: [FIRST] }, { id: 31, ...change });
  const change = (first: Given['accounts'], ...more: (typeof stopped)[]): Given => ({
    people: [payer('brigantine')],
    accounts: [...first!, secondEmby(), second],
    work: [stopped, ...more],
  });
  /** The Emby accounts that the question about the stopped End Emby names. */
  const named = (given_: Given) =>
    asked('work_stopped', given_)
      .filter((need) => need.facts.work_id === 30)
      .flatMap((need) => need.facts.pairs.map((pair) => pair.emby.id));
  /** The answers to it, and the Emby accounts that its answer `copy` copies. */
  const answered = (given_: Given) =>
    asked('work_stopped', given_)
      .filter((need) => need.facts.work_id === 30)
      .map(({ answers, facts }) => [answers, facts.to_copy.map((pair) => pair.emby.id)]);
  const turnOn = (progress: object) =>
    work('turn_on', { accounts: [FIRST.emby] }, { id: 31, ...progress });

  it.each<[string, Given, number[]]>([
    ['nothing came later', change([ended, jellyfin()]), [10, 11]],
    ['a later copy from a file made before', change([ended, old], later('copy')), [10, 11]],
    [
      'a later copy from a file as old as the turn-off',
      change([ended, into({ history_at: T1 })], later('copy')),
      [10, 11],
    ],
    [
      'a later copy from a file made after',
      change([ended, into({ history_at: T2 })], later('copy')),
      [11],
    ],
    ['the same without that work', change([ended, into({ history_at: T2 })]), [11]],
    [
      'a later copy that was not clean',
      change(
        [ended, into({ history_at: T2, end: 'copy_incomplete' })],
        later('copy', { refusal: refuse('stopped_by_owner', { copy: null }) }),
      ),
      [10, 11],
    ],
    [
      'a later copy from another Emby account',
      change([ended, into({ history_at: T2, from: fromSecond })], later('copy')),
      [10, 11],
    ],
    [
      'a later move from a file made before',
      change([ended, old], work('move', { pairs: [FIRST] }, { id: 31, state: 'done' })),
      [10, 11],
    ],
    [
      'a later End Emby that waits',
      change([ended, old], later('end_emby', { waits_for: 'next_emby_file' })),
      [11],
    ],
    [
      'a later End Emby that stopped, which asks for itself',
      change([ended, old], later('end_emby', { refusal: refused })),
      [11],
    ],
    [
      'a later End Emby for the other pair',
      change([ended, old], work('end_emby', { pairs: [SECOND] }, { id: 31, state: 'done' })),
      [10],
    ],
    [
      'a later End Emby that the owner stopped',
      change(
        [ended, old],
        later('end_emby', { refusal: refuse('stopped_by_owner', { copy: null }) }),
      ),
      [10, 11],
    ],
    [
      'a later End Emby that a still later one replaced',
      change(
        [ended, old],
        later('end_emby', { refusal: refuse('stopped_by_owner', { copy: null }) }),
        later('end_emby', { id: 32, waits_for: 'next_emby_file' }),
      ),
      [11],
    ],
    [
      'later work turned it on, and "try again" turned it off after that',
      change([ended, old], turnOn({ state: 'done' })),
      [10, 11],
    ],
    ['it was turned on by later work', change([emby(), old], turnOn({ state: 'done' })), [11]],
    ['later work is turning it on', change([ended, old], turnOn({ state: 'running' })), [11]],
    [
      'later work could not turn it on',
      change([ended, old], turnOn({ refusal: refused })),
      [10, 11],
    ],
    [
      'later work turned it on and stopped at another account',
      change([emby(), old], turnOn({ refusal: refused })),
      [11],
    ],
    [
      'a later turn-off names it',
      change(
        [ended, old],
        work('turn_off', { accounts: [FIRST.emby], because: 'owner' }, { id: 31, state: 'done' }),
      ),
      [10, 11],
    ],
    ['it is not theirs any more', change([old]), [11]],
    ['they may have no account any more', { ...change([ended, old]), people: [stranger()] }, []],
  ])('names a pair until its last day is in: %s', (_name, given_, expected) => {
    expect(named(given_)).toEqual(expected);
  });

  it('is gone when the last day of every pair is in', () => {
    const both = {
      ...change([ended, into({ history_at: T2 })]),
      accounts: [
        ended,
        into({ history_at: T2 }),
        secondEmby(off('emby_ended')),
        secondJellyfin({
          copied_from: fromSecond,
          copied_at: T2,
          copy_facts: copy({ from: fromSecond, history_at: T2 }),
        } as Partial<AccountOn<'jellyfin'>>),
      ],
    };
    expect(asked('work_stopped', both)).toEqual([]);
  });

  describe('for an Emby account that End Emby did not turn off', () => {
    const T3 = '2030-01-04T00:00:00.000Z';
    const between = '2030-01-02T12:00:00.000Z';
    const by = (off_by: 'owner' | 'plan' | null) => emby({ ...off(off_by), off_at: null });
    const passed = step('turn_off', 'done', { sent_at: null });
    const one = (emby_: ReturnType<typeof emby>, history_at: string, steps = [passed]): Given => ({
      accounts: [emby_, into({ history_at })],
      work: [work('end_emby', { pairs: [FIRST] }, { refusal: refused, turned_off_at: T1 })],
      steps,
    });
    it.each([null, 'owner', 'plan'] as const)('and that was off already: %s', (off_by) => {
      expect(named(one(by(off_by), T2))).toEqual([]);
      // The file of now can bring it, although the pair counts as copied.
      expect(named(one(by(off_by), T1))).toEqual([10]);
      expect(answered(one(by(off_by), T1))).toEqual([[['again', 'copy', 'leave'], [10]]]);
      const files = { history: { ...CURRENT.history, made_at: T1 } as typeof CURRENT.history };
      expect(answered({ ...one(by(off_by), T1), files })).toEqual([[['again', 'leave'], []]]);
    });
    it('stays while it is on, also when the work had passed it', () => {
      expect(named(one(emby(), T2))).toEqual([10]);
      expect(answered(one(emby(), T2))).toEqual([[['again', 'leave'], []]]);
    });
    it.each<[string, ReturnType<typeof step>[]]>([
      ['there is no step', []],
      ['Emby refused it', [step('turn_off', 'refused')]],
      ['the step waits', [step('turn_off', 'waiting')]],
      ['the work turned it off itself, and it was on again', [step('turn_off', 'done')]],
    ])('does not go by the time of the work when %s', (_name, steps) => {
      // Nobody knows when it went off, so no file can be trusted.
      expect(named(one(by(null), T3, steps))).toEqual([10]);
      expect(answered(one(by(null), T3, steps))).toEqual([[['again', 'leave'], []]]);
    });

    it('names one that went off again by the owner until a file made after that is copied', () => {
      // The work turned it off at `T1`. It was on again, and the owner turned it off at `T2`.
      const again_off = emby({ ...off('owner'), off_at: T2 });
      const sent = [step('turn_off', 'done')];
      expect(named(one(again_off, between, sent))).toEqual([10]);
      expect(answered(one(again_off, between, sent))).toEqual([[['again', 'copy', 'leave'], [10]]]);
      const files = { history: { ...CURRENT.history, made_at: between } as typeof CURRENT.history };
      expect(answered({ ...one(again_off, between, sent), files })).toEqual([
        [['again', 'leave'], []],
      ]);
      expect(named(one(again_off, T3, sent))).toEqual([]);
    });

    it.each([
      ['the owner cancelled', refuse('stopped_by_owner', { copy: null })],
      ['Emby refused', refused],
    ] as const)('names it again after a turn-on that %s', (_name, refusal) => {
      const given_ = one(by('owner'), T1);
      const more = { ...given_, work: [...given_.work!, turnOn({ refusal })] };
      expect(named(more)).toEqual([10]);
      const open_ = { ...given_, work: [...given_.work!, turnOn({ state: 'running' })] };
      expect(named(open_)).toEqual([]);
    });

    it('names one that was refused and went off later, by when it went off', () => {
      // The first went off at `T1`. Emby refused the second, and it went off at `T2`.
      const state = (
        off_at: string | null,
        turned_off_at: string,
        history_at: string,
        ...more: ReturnType<typeof step>[]
      ): Given => ({
        people: [payer('brigantine')],
        accounts: [
          ended,
          into({ history_at: T2 }),
          secondEmby({ ...off(off_at ? 'owner' : null), off_at }),
          secondJellyfin({
            copied_from: fromSecond,
            copied_at: T2,
            copy_facts: copy({ from: fromSecond, history_at }),
          } as Partial<AccountOn<'jellyfin'>>),
        ],
        work: [work('end_emby', { pairs: [FIRST, SECOND] }, { refusal: refused, turned_off_at })],
        steps: [
          step('turn_off', 'done'),
          step('turn_off', 'refused', { n: 2, facts: { item: 1 } }),
          ...more,
        ],
      });
      // The owner turned it off here, so its time is known.
      expect(named(state(T2, T1, between))).toEqual([11]);
      expect(answered(state(T2, T1, between))).toEqual([[['again', 'copy', 'leave'], [11]]]);
      expect(asked('work_stopped', state(T2, T1, T3))).toEqual([]);
      // Outside the app nobody knows, until "try again" finds it off already.
      expect(named(state(null, T1, T3))).toEqual([11]);
      expect(answered(state(null, T1, T3))).toEqual([[['again', 'leave'], []]]);
      const second_try = step('turn_off', 'done', {
        n: 2,
        attempt: 2,
        facts: { item: 1 },
        sent_at: null,
      });
      expect(named(state(null, T2, between, second_try))).toEqual([11]);
      expect(answered(state(null, T2, between, second_try))).toEqual([
        [['again', 'copy', 'leave'], [11]],
      ]);
      expect(asked('work_stopped', state(null, T2, T3, second_try))).toEqual([]);
    });
  });

  describe('is tried again only when that turns off nothing it does not name', () => {
    /** A turn-on that Emby refused. The account was turned on in Emby itself after that. */
    const turnedOn = turnOn({ refusal: refused });
    it('not when the other account was turned on outside this app', () => {
      // Emby refused both. The first was turned off by hand and on again.
      expect(answered(change([emby(), old], turnedOn))).toEqual([[['leave'], []]]);
      expect(named(change([emby(), old], turnedOn))).toEqual([11]);
    });
    it('not when a later End Emby has the other account, which is still on', () => {
      const other = later('end_emby', { refusal: refused });
      expect(answered(change([emby(), old], other))).toEqual([[['leave'], []]]);
      expect(answered(change([ended, old], other))).toEqual([[['again', 'leave'], []]]);
    });
    it('not when the other account is on and somebody else’s or nobody’s now', () => {
      const nobodys = { person_id: null, slot: null, linked_by: null } as const;
      const gone = (first: ReturnType<typeof emby>) => ({
        ...change([{ ...first, ...nobodys } as typeof first, old]),
        // One step is done, so the engine goes pair by pair. The second was turned on again since.
        steps: [step('turn_off', 'done', { n: 4, facts: { item: 1 } })],
      });
      expect(answered(gone(emby()))).toEqual([[['leave'], []]]);
      expect(answered(gone(ended))).toEqual([[['again', 'leave'], []]]);
      // Without one it checks every pair first, and stops at that account.
      expect(answered({ ...gone(ended), steps: [] })).toEqual([[['leave'], []]]);
    });
    it('but when the step of the work for the other account is done, which is not sent again', () => {
      const steps = (state: 'done' | 'refused') => [
        step('turn_off', state),
        step('turn_off', 'refused', { n: 2, facts: { item: 1 } }),
      ];
      const given_ = change([emby(), old], turnedOn);
      expect(named({ ...given_, steps: steps('done') })).toEqual([11]);
      expect(answered({ ...given_, steps: steps('done') })).toEqual([[['again', 'leave'], []]]);
      expect(answered({ ...given_, steps: steps('refused') })).toEqual([[['leave'], []]]);
      // The step of the pair it names says nothing about the other.
      const theirs = [step('turn_off', 'done', { n: 2, facts: { item: 1 } })];
      expect(answered({ ...given_, steps: theirs })).toEqual([[['leave'], []]]);
    });
    it.each(['copy', 'move'] as const)('which is no rule for a stopped %s', (kind) => {
      const given_ = change([emby(), old], later('copy'));
      const two = work(kind, { pairs: [FIRST, SECOND] }, { refusal: refused });
      const both_ = { ...given_, work: [two, later('copy')] };
      expect(named(both_)).toEqual([11]);
      expect(answered(both_)).toEqual([[['again', 'leave'], []]]);
    });
    it('and the copy stays an answer', () => {
      const given_ = {
        ...change([emby(), old], turnedOn),
        accounts: [emby(), old, secondEmby(off('emby_ended')), second],
      };
      expect(answered(given_)).toEqual([[['copy', 'leave'], [11]]]);
    });
    it('while both are named and on, it is', () => {
      expect(answered(change([emby(), old]))).toEqual([[['again', 'leave'], []]]);
    });
  });

  describe('is not tried again while a pair that is not theirs stops all of the work', () => {
    const nobodys = { person_id: null, slot: null, linked_by: null } as const;
    const AGAIN = [[['again', 'leave'], []]];
    const LEAVE = [[['leave'], []]];
    const isOff = emby({ ...off(null), off_at: ago(5) });
    /** The first pair is off, by somebody else. The second is on. */
    const both = change([isOff, old]);
    const without = (id: number, their: object = nobodys): Given => ({
      ...both,
      accounts: both.accounts!.map((account) =>
        account.id === id ? ({ ...account, ...their } as typeof account) : account,
      ),
    });
    const refusals = [
      step('turn_off', 'refused', { code: 'media_refused' }),
      step('turn_off', 'refused', { n: 4, facts: { item: 1 }, code: 'media_refused' }),
    ];
    it.each<[string, Given]>([
      ['the Emby account is unlinked', without(10)],
      ['the Jellyfin account is unlinked', without(20)],
      ['the Emby account is somebody else’s', without(10, { person_id: personId(2) })],
      ['the Jellyfin account is not in the records', change([isOff])],
    ])('End Emby: %s', (_name, given_) => {
      expect(answered({ ...both, steps: refusals })).toEqual(AGAIN);
      expect(named({ ...given_, steps: refusals })).toEqual([11]);
      expect(answered({ ...given_, steps: refusals })).toEqual(LEAVE);
      // Once a step is done the engine goes pair by pair.
      const done = [step('turn_off', 'done', { sent_at: null }), refusals[1]!];
      expect(answered({ ...given_, steps: done })).toEqual(AGAIN);
    });

    it('a copy that never began', () => {
      const copying = work('copy', { pairs: [FIRST, SECOND] }, { refusal: refused });
      const given_ = (their: Given, ...steps: Step[]) => ({ ...their, work: [copying], steps });
      const fresh = { ...both, accounts: [emby(), into({ at: T0 }), secondEmby(), second] };
      const unlinked = {
        ...fresh,
        accounts: [emby(nobodys as object), into({ at: T0 }), secondEmby(), second],
      };
      expect(answered(given_(fresh))).toEqual(AGAIN);
      expect(named(given_(unlinked))).toEqual([11]);
      expect(answered(given_(unlinked))).toEqual(LEAVE);
      const clean = step('copy', 'done', { facts: { item: 0, copy: copy() } });
      expect(answered(given_(unlinked, clean))).toEqual(AGAIN);
    });

    it('but a move is, whose new account is not there yet', () => {
      const pairs = [FIRST, { emby: SECOND.emby, jellyfin: { slot: 2 as Slot, typed_name: null } }];
      const moving = work('move', { pairs }, { refusal: refused });
      const accounts = [emby(), old, secondEmby()];
      const given_ = { ...both, accounts, work: [moving] };
      expect(answered(given_)).toEqual(AGAIN);
      expect(answered({ ...given_, accounts: [emby(), secondEmby()] })).toEqual(LEAVE);
    });
  });

  describe('is not tried again where the engine leaves alone what newer work has switched', () => {
    const [A, B] = ['e-river', 'e-river-2'].map((id) => ({
      server: 'emby',
      server_id: EMBY_SERVER,
      account_id: onEmby(id),
    }));
    /** A step of newer work. */
    const newer = (target: object | undefined, more: object = {}) =>
      step('turn_off', 'done', { work_id: 31, target, ...more });
    const ofA = step('turn_off', 'refused', { target: A, code: 'media_refused' });
    const ofB = step('turn_off', 'refused', {
      n: 4,
      facts: { item: 1 },
      target: B,
      code: 'media_refused',
    });
    const doneA = step('turn_off', 'done', { target: A });
    const turnOff = (progress: object = {}) =>
      work(
        'turn_off',
        { accounts: [FIRST.emby], because: 'owner' },
        { id: 31, state: 'done', ...progress },
      );
    const AGAIN = [[['again', 'leave'], []]];
    const LEAVE = [[['leave'], []]];

    describe('with one account, turned off by newer work and on again in Emby itself', () => {
      const alone = work('end_emby', { pairs: [FIRST] }, { refusal: refused });
      const one = (...steps: Given['steps'] & object): Given => ({
        people: [payer('brigantine')],
        accounts: [emby(), old],
        work: [alone, turnOff()],
        steps: [ofA, ...steps],
      });
      it('only leaves it', () => {
        expect(named(one(newer(A)))).toEqual([10]);
        expect(answered(one(newer(A)))).toEqual(LEAVE);
      });
      it('also when the newer step found it so already, turned it on, or was not the last try', () => {
        expect(answered(one(newer(A, { sent_at: null })))).toEqual(LEAVE);
        expect(answered(one(newer(A, { action: 'turn_on' })))).toEqual(LEAVE);
        const last = newer(A, { state: 'refused', attempt: 2 });
        expect(answered(one(newer(A), last))).toEqual(LEAVE);
      });
      it('also when the newer step has no clear result', () => {
        const unknown = { state: 'unknown', code: 'result_unknown' };
        expect(answered(one(newer(A, unknown)))).toEqual(LEAVE);
        expect(answered(one(newer(A, { state: 'not_done', code: 'changed' })))).toEqual(LEAVE);
      });
      it('but is tried again while it is still off, which the engine passes as off already', () => {
        const isOff = (off_at: string) => ({
          ...one(newer(A)),
          accounts: [emby({ ...off('owner'), off_at }), old],
        });
        expect(answered(isOff(ago(5)))).toEqual(AGAIN);
        expect(answered(isOff(T1))).toEqual([[['again', 'copy', 'leave'], [10]]]);
      });
      it('also when the newer work is an End Emby that the owner stopped', () => {
        const cancelled = later('end_emby', {
          refusal: refuse('stopped_by_owner', { copy: null }),
        });
        expect(answered({ ...one(newer(A)), work: [alone, cancelled] })).toEqual(LEAVE);
      });
      it('also when the work had not come to its own step', () => {
        expect(answered({ ...one(), steps: [newer(A)] })).toEqual(LEAVE);
        expect(answered({ ...one(), steps: [] })).toEqual(AGAIN);
      });
      it.each<[string, Step]>([
        ['was refused', newer(A, { state: 'refused' })],
        ['waits', newer(undefined, { state: 'waiting', target: null, sent_at: null })],
        ['did nothing', newer(A, { state: 'not_done', code: 'no_effect' })],
        ['is another kind of step', newer(A, { action: 'copy' })],
        ['is for another account', newer(B)],
        ['is for that ID on another server', newer({ ...A, server_id: 'other-server' })],
        ['is for the same IDs on the other kind of server', newer({ ...A, server: 'jellyfin' })],
        ['is its own, of an earlier try', newer(A, { work_id: 30, n: 7, facts: { item: 9 } })],
      ])('but is tried again when the newer step %s', (_, other) => {
        expect(answered(one(other))).toEqual(AGAIN);
      });
      it('but is tried again when the other work has a lower number', () => {
        const older = { ...one(newer(A, { work_id: 29 })), work: [turnOff({ id: 29 }), alone] };
        expect(answered(older)).toEqual(AGAIN);
      });
    });

    describe('with two accounts', () => {
      const two = (first: ReturnType<typeof emby>, ...steps: Step[]): Given => ({
        ...change([first, old], turnOff()),
        steps,
      });
      it('is tried again while newer work has switched only one of them', () => {
        expect(named(two(emby(), ofA, ofB, newer(A)))).toEqual([10, 11]);
        expect(answered(two(emby(), ofA, ofB, newer(A)))).toEqual(AGAIN);
        expect(answered(two(emby(), ofA, ofB, newer(B)))).toEqual(AGAIN);
        // The work had not come to the other one. Trying again does.
        expect(answered(two(emby(), ofA, newer(A)))).toEqual(AGAIN);
        expect(answered(two(emby(), ofA, ofB, newer(A), newer(B, { n: 2 })))).toEqual(LEAVE);
      });
      it('is tried again while one of them is off, though newer work has switched both', () => {
        const both = [ofA, ofB, newer(A), newer(B, { n: 2 })];
        const isOff = emby({ ...off('owner'), off_at: ago(5) });
        expect(named(two(isOff, ...both))).toEqual([10, 11]);
        expect(answered(two(isOff, ...both))).toEqual(AGAIN);
        expect(answered(two(emby(), ...both))).toEqual(LEAVE);
      });
      it('not when the step of the other one is done, though the question names both', () => {
        expect(named(two(ended, doneA, ofB, newer(B)))).toEqual([10, 11]);
        // The last day of the first can be fetched, and that stays an answer.
        expect(answered(two(ended, doneA, ofB, newer(B)))).toEqual([[['copy', 'leave'], [10]]]);
        expect(answered(two(ended, doneA, ofB))).toEqual([[['again', 'copy', 'leave'], [10]]]);
      });
      it('is tried again when what it does not name is on, and newer work has switched that', () => {
        const byWork = { ...two(emby(), ofA, ofB), work: [stopped, turnOn({ state: 'done' })] };
        const on = newer(A, { action: 'turn_on' });
        expect(named({ ...byWork, steps: [ofA, ofB, on] })).toEqual([11]);
        expect(answered({ ...byWork, steps: [ofA, ofB, on] })).toEqual(AGAIN);
        // Newer work that has switched only the one it names does not protect the other.
        expect(answered({ ...byWork, steps: [ofA, ofB, newer(B)] })).toEqual(LEAVE);
        expect(answered(byWork)).toEqual(LEAVE);
      });
    });

    it('while every step is done, that is no reason', () => {
      const doneB = step('turn_off', 'done', { n: 4, facts: { item: 1 }, target: B });
      const both = { ...change([ended, old], turnOff()), steps: [doneA, doneB, newer(A)] };
      expect(answered(both)).toEqual([[['again', 'copy', 'leave'], [10]]]);
    });

    it.each(['copy', 'move'] as const)('which is no rule for a stopped %s', (kind) => {
      const given_ = change([emby(), old], turnOff());
      const all = [work(kind, { pairs: [FIRST, SECOND] }, { refusal: refused }), turnOff()];
      const steps = [newer(A), newer(B, { n: 2 })];
      expect(answered({ ...given_, work: all, steps })).toEqual(AGAIN);
    });
  });

  it('offers the last day that can be fetched beside trying the refused account again', () => {
    const given_ = change([ended, old]);
    expect(answered(given_)).toEqual([[['again', 'copy', 'leave'], [10]]]);
    expect(named(given_)).toEqual([10, 11]);
  });

  describe('is answered with a copy when the last day can be fetched', () => {
    /** Both went off, the first at `T1` and the second at `T2`. The first copy was not clean. */
    const incomplete = refuse('copy_incomplete', {
      pair: FIRST,
      copy: { end: 'copy_incomplete', at: ago(50), history_at: T2, counts: COUNTS },
    });
    const both = work(
      'end_emby',
      { pairs: [FIRST, SECOND] },
      { refusal: incomplete, turned_off_at: T2 },
    );
    const secondOff = (state: 'done' | 'refused' | 'unknown') =>
      step('turn_off', state, { n: 2, facts: { item: 1 } });
    const turnedOff = [step('turn_off', 'done'), secondOff('done')];
    const began = step('copy', 'done', {
      n: 3,
      facts: { item: 0, copy: copy({ end: 'copy_incomplete' }) },
    });
    const secondEnded = secondEmby({ ...off('emby_ended'), off_at: T2 });
    const file = (made_at: string) => ({
      history: { ...CURRENT.history, made_at } as typeof CURRENT.history,
    });
    // Since then the first was copied clean from a file that holds its last day.
    const base: Given = {
      people: [payer('brigantine')],
      accounts: [ended, into({ history_at: T2 }), secondEnded, second],
      work: [both],
      steps: [...turnedOff, began],
    };
    const withSecond = (emby_: typeof secondEnded, jellyfin_ = second): Given => ({
      accounts: [ended, into({ history_at: T2 }), emby_, jellyfin_],
    });
    const passedSecond: Given = {
      ...withSecond(secondEmby({ ...off(null), off_at: null })),
      steps: [
        step('turn_off', 'done'),
        { ...secondOff('done'), sent_at: null } as typeof began,
        began,
      ],
    };

    it.each<[string, Given, string[]]>([
      ['the file holds it', {}, ['copy', 'leave']],
      ['the file is older than the turn-off', { files: file(T1) }, ['leave']],
      ['the file is as old as the turn-off', { files: file(T2) }, ['leave']],
      ['no current Emby file', { files: { history: OLD_FILE } }, ['leave']],
      ['no current Jellyfin file', { files: { items: OLD_FILE } }, ['leave']],
      ['the Emby account was off already', passedSecond, ['copy', 'leave']],
      [
        'it was off already, and the file is as old as the work',
        { ...passedSecond, files: file(T2) },
        ['leave'],
      ],
      [
        'it went off outside the app, and the work never found it off',
        { ...passedSecond, steps: [step('turn_off', 'done'), secondOff('refused'), began] },
        ['leave'],
      ],
      ['Emby is on', withSecond(secondEmby()), ['leave']],
      ['the Emby account is protected', withSecond({ ...secondEnded, protected: true }), ['leave']],
      [
        'the Jellyfin account is missing',
        withSecond(secondEnded, { ...second, missing_since: T1 }),
        ['leave'],
      ],
      [
        'the Jellyfin account is off',
        withSecond(secondEnded, { ...second, ...off('owner') } as typeof second),
        ['leave'],
      ],
      [
        'other work is open',
        { work: [both, work('turn_off', { accounts: [], because: 'owner' }, { id: 31 })] },
        ['leave'],
      ],
      [
        'a last copy waits',
        { work: [both, later('end_emby', { waits_for: 'next_emby_file' })] },
        ['leave'],
      ],
      [
        'two last copies wait',
        {
          work: [
            both,
            later('end_emby', { waits_for: 'next_emby_file' }),
            later('end_emby', { id: 32, waits_for: 'next_emby_file' }),
          ],
        },
        ['leave'],
      ],
      ['no copy began', { steps: turnedOff }, ['again', 'copy', 'leave']],
      [
        'no copy began, and a request has no result',
        { steps: [step('turn_off', 'done'), secondOff('unknown')] },
        ['check', 'copy', 'leave'],
      ],
    ])('%s', (_name, more, answers) => {
      const found = asked('work_stopped', { ...base, ...more });
      expect(found.map((need) => need.answers)).toEqual([answers]);
      expect(found[0]?.facts.pairs.map((pair) => pair.emby.id)).toEqual([11]);
      const copies = answers.includes('copy') ? found[0]?.facts.pairs : [];
      expect(found[0]?.facts.to_copy).toEqual(copies);
    });

    it('names in `to_copy` only the pair whose last day the file holds', () => {
      const change_ = {
        ...base,
        accounts: [ended, old, secondEnded, second],
        files: file('2030-01-02T12:00:00.000Z'),
      };
      expect(named(change_)).toEqual([10, 11]);
      expect(answered(change_)).toEqual([[['copy', 'leave'], [10]]]);
      // Without a file that holds either, there is nothing to copy.
      expect(answered({ ...change_, files: file(T1) })).toEqual([[['leave'], []]]);
    });

    it.each(['copy', 'move'] as const)('names in `to_copy` only what a %s can copy', (kind) => {
      const unclean = { copied_from: null, copied_at: null };
      const [first, other] = [
        into({ end: 'copy_incomplete' }),
        secondJellyfin({
          copy_facts: copy({ from: fromSecond, end: 'copy_incomplete' }),
        } as object),
      ];
      const change_ = (state: object): Given => ({
        people: [payer('brigantine')],
        accounts: [emby(), { ...first, ...unclean, ...state } as typeof first, secondEmby(), other],
        work: [work(kind, { pairs: [FIRST, SECOND] }, { refusal: incomplete })],
        steps: [{ ...began, n: 1 } as typeof began],
      });
      expect(answered(change_({}))).toEqual([
        [
          ['copy', 'leave'],
          [10, 11],
        ],
      ]);
      expect(answered(change_(off('owner')))).toEqual([[['copy', 'leave'], [11]]]);
      expect(named(change_(off('owner')))).toEqual([10, 11]);
    });

    it('is not so for a copy or a move of a pair that counts as copied', () => {
      for (const kind of ['copy', 'move'] as const) {
        const stoppedToo = work(kind, { pairs: [SECOND] }, { refusal: incomplete });
        const steps = [{ ...began, n: 1 } as typeof began];
        const found = asked('work_stopped', { ...base, work: [stoppedToo], steps });
        expect(found.map((need) => need.answers)).toEqual([['leave']]);
      }
    });
  });

  it('is never forgotten because of a copy from an older file, through the real records', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'jellyport-last-day-'));
    const records = await openRecords({ data_dir: folder, observe_only: false });
    try {
      const connection = {
        state: 'connected',
        url: 'http://127.0.0.1:9',
        key: 'invented-key' as Secret,
      } as const;
      const who = records.change((write) => {
        write.saveSetting('emby', { ...connection, server_id: EMBY_SERVER });
        write.saveSetting('jellyfin', {
          ...connection,
          server_id: JELLYFIN_SERVER,
          key_name: null,
          public_url: null,
          template_id: null,
        });
        write.saveSetting('plans', PLANS);
        const { id, keep, created_at, request_id, ...read } = person();
        return write.readPerson({ ...read, discord_id: 'member-river' as DiscordId });
      });
      const account = (server: 'emby' | 'jellyfin', slot: Slot) =>
        records.change((write) => {
          const id = write.readAccount({
            server,
            server_id: server === 'emby' ? EMBY_SERVER : JELLYFIN_SERVER,
            account_id: `${server}-${slot}`,
            name: `river_${slot}`,
            protected: false,
            last_seen_at: T0,
            missing_since: null,
            is_on: true,
          } as AccountRead);
          write.linkAccount(id, who, slot);
          return id;
        });
      const pairOf = (slot: Slot) => ({
        emby: account('emby', slot) as AccountId<'emby'>,
        jellyfin: account('jellyfin', slot) as AccountId<'jellyfin'>,
      });
      const [a, b] = [pairOf(1), pairOf(2)];
      const copyInto = (slot: Slot, history_at: string) =>
        records.change((write) =>
          write.saveCopy(
            (slot === 1 ? a : b).jellyfin,
            copy({
              from: { server_id: EMBY_SERVER, account_id: onEmby(`emby-${slot}`) },
              history_at,
            }),
          ),
        );
      const create = (request_id: string, kind: 'copy' | 'end_emby', pairs: (typeof a)[]) =>
        records.change((write) => {
          const made = write.createWork({
            person_id: who,
            kind,
            asked: { pairs },
            by: 'owner',
            request_id,
          } as NewWork);
          if (made.how !== 'created') throw new Error(made.how);
          return made.work.id;
        });
      const now = (made_at: string) => {
        const history = { ...CURRENT.history, made_at } as typeof CURRENT.history;
        const input: PeopleInput = [
          records.view(),
          NO_MATCHES,
          { ...CURRENT, history },
          backups(),
          NOW,
        ];
        const { by_hand, notices } = offers(records.person(who)!, ...input);
        const more = by_hand.find((one) => one.code === 'copy_once_more');
        return {
          named: questions(...input).flatMap((need) =>
            need.code === 'work_stopped' ? need.facts.pairs.map((pair) => pair.emby.id) : [],
          ),
          once_more: (more?.facts as { pairs: { emby: { id: number } }[] } | undefined)?.pairs.map(
            (pair) => pair.emby.id,
          ),
          waiting: notices
            .filter((notice) => notice.code === 'last_copy_waiting')
            .map((notice) => ids(notice.accounts)),
        };
      };
      const every_seen = [seenOfPerson(records.view(), records.person(who)!)];
      const changed = () => {
        const seen = seenOfPerson(records.view(), records.person(who)!);
        expect(every_seen).not.toContain(seen);
        every_seen.push(seen);
      };

      copyInto(1, T0);
      copyInto(2, T0);
      const both = create('one', 'end_emby', [a, b]);
      records.change((write) => {
        write.setAccountOn(a.emby, { is_on: false, off_by: 'emby_ended', off_at: T1 });
        write.endWork(both, { state: 'stopped', refusal: refused });
      });
      changed();
      expect(now(T0)).toEqual({ named: [a.emby, b.emby], once_more: undefined, waiting: [] });
      expect(now(T2).once_more).toEqual([a.emby]);

      // A copy for A from the file of the night before it went off, however it came about.
      const older = create('two', 'copy', [a]);
      records.change((write) => write.endWork(older, { state: 'done', code: null }));
      expect(now(T0).named).toEqual([a.emby, b.emby]);

      // Two last copies wait: each with its own work, and both are shown.
      const waits = { state: 'waiting', waits_for: 'next_emby_file' } as const;
      const waiting = [create('three', 'end_emby', [a])];
      records.change((write) =>
        write.moveWork(waiting[0]!, { ...waits, code: null, finished_at: null }),
      );
      changed();
      expect(now(T2)).toEqual({
        named: [b.emby],
        once_more: undefined,
        waiting: [[a.emby, a.jellyfin]],
      });
      waiting.push(create('four', 'end_emby', [b]));
      records.change((write) => {
        write.setAccountOn(b.emby, { is_on: false, off_by: 'emby_ended', off_at: T1 });
        write.moveWork(waiting[1]!, { ...waits, code: null, finished_at: null });
      });
      changed();
      const shown = now(T2);
      expect(shown.named).toEqual([]);
      expect(shown.waiting.map((all) => new Set(all))).toEqual([
        new Set([a.emby, a.jellyfin, b.emby, b.jellyfin]),
      ]);

      // The file of the next night: both last days are in, and nothing is asked.
      copyInto(1, T2);
      copyInto(2, T2);
      records.change((write) => {
        for (const id of waiting) write.endWork(id, { state: 'done', code: null });
      });
      changed();
      expect(now(T2)).toEqual({ named: [], once_more: [a.emby, b.emby], waiting: [] });
    } finally {
      records.close();
      rmSync(folder, { recursive: true, force: true });
    }
  });
});

describe('backup_stuck', () => {
  const uncertain = { attempt: { id: 'backup-1', started_at: ago(90), uncertain: true } };
  const old = ago(2 * DAY + 1);

  it.each<[string, Given, [string, string | null, string[]][]]>([
    ['both files are current', {}, []],
    [
      'a Jellyfin backup without a known result',
      { backups: backups({ jellyfin: uncertain }) },
      [['jellyfin', 'backup-1', ['release']]],
    ],
    [
      'a Jellyfin backup that is still being made',
      { backups: backups({ jellyfin: { attempt: { ...uncertain.attempt, uncertain: false } } }) },
      [],
    ],
    [
      'the last Jellyfin backup is 48 hours old',
      { backups: backups({ jellyfin: { last_good_at: ago(2 * DAY) } }) },
      [],
    ],
    [
      'the last Jellyfin backup is older',
      { backups: backups({ jellyfin: { last_good_at: old, code: 'media_offline' } }) },
      [['jellyfin', null, ['run']]],
    ],
    [
      'the last Emby file is older',
      { backups: backups({ emby_history: { last_good_at: old, code: 'file_unreadable' } }) },
      [['emby_history', null, ['run']]],
    ],
    [
      'both are older',
      {
        backups: backups({ jellyfin: { last_good_at: old }, emby_history: { last_good_at: old } }),
      },
      [
        ['jellyfin', null, ['run']],
        ['emby_history', null, ['run']],
      ],
    ],
    [
      'the file is being made now',
      { backups: backups({ emby_history: { last_good_at: old, running: true } }) },
      [],
    ],
    ['there was never a file', { backups: backups({ emby_history: { last_good_at: null } }) }, []],
    [
      'Emby is not connected any more',
      {
        backups: backups({ emby_history: { last_good_at: old } }),
        settings: EMBY_GONE,
      },
      [],
    ],
  ])('%s', (_name, change, expected) => {
    const found = asked('backup_stuck', { people: [], ...change });
    expect(found.map(({ facts, answers }) => [facts.file, facts.attempt, answers])).toEqual(
      expected,
    );
    for (const need of found) {
      expect(need.about).toEqual({ kind: 'app' });
      expect(need.facts.last_good_at).toBe(change.backups![need.facts.file].last_good_at);
    }
  });

  it('is on nobody’s page', () => {
    const change = { accounts: [emby()], backups: backups({ jellyfin: uncertain }) };
    expect(ownCodes(change)).toEqual([]);
  });
});

describe('every question', () => {
  const change: Given = {
    people: [
      payer('sloop'),
      ...[2, 3, 4, 5].map((id) => payer('sloop', { id: personId(id) })),
      lapsed(60, { id: personId(6) }),
    ],
    accounts: [
      jellyfin(),
      jellyfin({ id: jellyfinId(22), person_id: personId(2), ...off('plan') }),
      jellyfin({ id: jellyfinId(23), person_id: personId(3), ...off(null) }),
      jellyfin({ id: jellyfinId(26), person_id: personId(6) }),
    ],
    logins: [kept()],
    work: [
      work(
        'turn_off',
        { accounts: [jellyfinId(20)], because: 'owner' },
        { refusal: refuse('unexpected') },
      ),
      work('make', slots(1), {
        id: 31,
        person_id: personId(5),
        state: 'held',
        by: 'automatic',
        occasion: seenAgo(5),
      }),
    ],
    backups: backups({ emby_history: { last_good_at: ago(3 * DAY) } }),
  };

  it('comes in the order of the design, with answers of its own only', () => {
    const needs = all(change);
    expect(needs.map((need) => need.code)).toEqual([
      'login_undelivered',
      'qualifies_again',
      'paid_but_off',
      'lost_plan',
      'many_new',
      'accounts_owed',
      'work_stopped',
      'backup_stuck',
    ]);
    for (const { code, answers } of needs)
      expect(
        answers.filter((one) => !(QUESTION_ANSWERS[code] as readonly string[]).includes(one)),
      ).toEqual([]);
  });

  it('is the same for the same facts', () => {
    expect(all(change)).toEqual(all(change));
  });

  it.each<[string, Given]>([
    [
      'a file that is current again',
      { backups: backups({ emby_history: { last_good_at: ago(3 * DAY) } }) },
    ],
    [
      'a check that took too long',
      { accounts: [jellyfin()], work: [work('copy', { pairs: [PAIR] }, { state: 'checking' })] },
    ],
  ])('can appear through time alone: %s', (_name, facts) => {
    const base = { accounts: [emby()], ...facts };
    expect(all({ ...base, now: ago(DAY + 60) })).toEqual([]);
    expect(all(base)).toHaveLength(1);
  });

  it.each<[string, Given]>([
    [
      'on without a plan, never seen to qualify',
      { people: [stranger()], accounts: [emby(), jellyfin()] },
    ],
    [
      'free access without a plan',
      { people: [lapsed(60, { keep: 'free' })], accounts: [jellyfin()] },
    ],
    [
      'not in Discord',
      {
        people: [stranger({ discord_id: null, in_server: false, keep: 'free' })],
        accounts: [emby()],
      },
    ],
  ])('is not asked about somebody %s', (_name, facts) => {
    expect(all(facts)).toEqual([]);
  });
});

describe('the fact of "leave it"', () => {
  it('is what the answer is stored with', () => {
    const fact = (who: Person, question: Parameters<typeof leaveFact>[1]) =>
      leaveFact(on(given({ people: [who], accounts: [jellyfin()] })), question);
    const changed = { qualifies_changed_at: seenAgo(9), plan_changed_at: seenAgo(4) };
    expect(fact(payer('sloop', changed), 'qualifies_again')).toBe(ago(4));
    expect(fact(payer('sloop'), 'paid_but_off')).toBe('sloop');
    expect(fact(payer('brigantine'), 'accounts_owed')).toBe('2');
    expect(fact(lapsed(60), 'lost_plan')).toBe(ago(60));
    expect(fact(payer('sloop'), 'lost_plan')).toBeNull();
  });

  it('can be asked by automation, which holds back for it', () => {
    const left = (allowed: string) =>
      isLeft(on(given({ answers: [leave('accounts_owed', allowed)] })), 'accounts_owed');
    expect([left('1'), left('2')]).toEqual([true, false]);
  });
});

describe('leftFor', () => {
  const stopped = (id: number) =>
    work(
      'turn_off',
      { accounts: [jellyfinId(20)], because: 'owner' },
      { id, refusal: refuse('unexpected') },
    );
  const ask = (change: Given, question: LeavableQuestion, work_id: number | null = null, id = 1) =>
    leftFor(given(change), {
      person_id: personId(id),
      question,
      work_id: work_id as WorkId | null,
    });

  it.each<[LeavableQuestion, string, Given, string, number | null]>([
    [
      'qualifies_again',
      'the occasion',
      {
        people: [payer('sloop', { qualifies_changed_at: seenAgo(9) })],
        accounts: [jellyfin(off('plan'))],
      },
      ago(9),
      null,
    ],
    ['qualifies_again', 'the plan', { accounts: [jellyfin(off('plan'))] }, 'sloop', null],
    ['paid_but_off', 'the plan', { accounts: [jellyfin(off(null))] }, 'sloop', null],
    ['lost_plan', 'the occasion', { people: [lapsed(60)], accounts: [jellyfin()] }, ago(60), null],
    [
      'lost_plan',
      'the baseline',
      {
        people: [lapsed(0, { qualifies_changed_at: null, plan_changed_at: null })],
        accounts: [jellyfin()],
      },
      ago(30 * DAY),
      null,
    ],
    ['accounts_owed', 'the number allowed', { people: [payer('brigantine')] }, '2', null],
    [
      'accounts_owed',
      'the number allowed, while the make is held',
      {
        work: [work('make', slots(1), { state: 'held', by: 'automatic', occasion: seenAgo(5) })],
      },
      '1',
      null,
    ],
    ['work_stopped', 'the work', { accounts: [jellyfin()], work: [stopped(31)] }, '31', 31],
  ])('gives for %s %s, and saved as the answer it ends the question', (...row) => {
    const [question, , change, text, work_id] = row;
    expect(ask(change, question, work_id)).toBe(text);
    expect(ownCodes(change)).toContain(question);
    const left = { ...change, answers: [leave(question, text)] };
    expect(ownCodes(left)).not.toContain(question);
    expect(asked(question, left)).toEqual([]);
    expect(asked('many_new', left)).toEqual([]);
    // It is not asked now, so it cannot be left a second time.
    expect(ask(left, question, work_id)).toBeNull();
  });

  it.each<[LeavableQuestion, string, Given, (number | null)?, number?]>([
    ['qualifies_again', 'everything is on', { accounts: [jellyfin()] }],
    ['paid_but_off', '`qualifies_again` is asked instead', { accounts: [jellyfin(off('plan'))] }],
    // Both have a fact to compare with, and are not asked.
    ['lost_plan', 'the loss is not confirmed', { people: [lapsed(5)], accounts: [jellyfin()] }],
    ['accounts_owed', 'nobody is short of an account', { accounts: [jellyfin()] }],
    ['work_stopped', 'nothing stopped', { accounts: [jellyfin()] }, 31],
    ['work_stopped', 'other work stopped', { accounts: [jellyfin()], work: [stopped(31)] }, 32],
    ['work_stopped', 'no work is named', { accounts: [jellyfin()], work: [stopped(31)] }],
    ['accounts_owed', 'the person is not known', {}, null, 9],
  ])('gives nothing for %s: %s', (question, _name, change, work_id = null, id = 1) => {
    expect(ask(change, question, work_id, id)).toBeNull();
  });
});

describe('who is named when access starts and ends', () => {
  const both = (state: object) => [emby(state), jellyfin(state)];
  it.each<[string, object, Given['settings'], number[], number[]]>([
    ['connected', {}, {}, [10, 20], [10, 20]],
    ['Emby is not connected', {}, EMBY_GONE, [20], [10, 20]],
    ['protected', { protected: true }, {}, [], []],
    ['missing', { missing_since: T1 }, {}, [], []],
    ['one is the template', { account_id: onJellyfin('j-template') }, {}, [10], [10]],
    [
      'one is the template, which cannot be used',
      { account_id: onJellyfin('j-template') },
      TEMPLATE_UNUSABLE,
      [10],
      [10],
    ],
  ])('%s', (_name, state, settings, turned_on, turned_off) => {
    const all = given({ settings })[0].settings;
    expect(ids(toTurnOn(both({ ...state, ...off('plan') }), all))).toEqual(turned_on);
    expect(ids(toTurnOff(both(state), all))).toEqual(turned_off);
    // What is on is not turned on. What was off is turned off all the same.
    expect(toTurnOn(both(state), all)).toEqual([]);
    expect(ids(toTurnOff(both({ ...state, ...off('plan') }), all))).toEqual(turned_off);
  });
});

describe('facts without an answer', () => {
  const roles = [role('verified'), role('tos')];
  it.each<[string, Given, string[], number[]?]>([
    ['nothing to say', { accounts: [emby(), jellyfin()] }, []],
    [
      'a required role is missing',
      { people: [person({ roles: [role('sloop')], qualifies: false })] },
      ['required_role_missing'],
    ],
    ['no plan role', { people: [person({ roles, qualifies: false })] }, []],
    [
      'two plan roles',
      { people: [person({ roles: [...roles, role('sloop'), role('galleon')] })] },
      ['two_plan_roles'],
    ],
    ['left Discord', { people: [lapsed(5, { in_server: false })] }, ['left_discord']],
    ['never in Discord', { people: [stranger({ discord_id: null, in_server: false })] }, []],
    ['being checked', { work: [work('make', slots(1), { state: 'checking' })] }, ['work_checking']],
    [
      'the last copy waits',
      {
        accounts: [emby(off('emby_ended')), jellyfin(), secondJellyfin()],
        work: [work('end_emby', { pairs: [PAIR] }, { waits_for: 'next_emby_file' })],
      },
      ['last_copy_waiting'],
      [10, 20],
    ],
    [
      'two last copies wait',
      {
        accounts: [
          emby(off('emby_ended')),
          jellyfin(),
          secondEmby(off('emby_ended')),
          secondJellyfin(),
        ],
        work: [
          work('end_emby', { pairs: [PAIR] }, { waits_for: 'next_emby_file' }),
          work(
            'end_emby',
            { pairs: [{ emby: embyId(11), jellyfin: jellyfinId(21) }] },
            { id: 31, waits_for: 'next_emby_file' },
          ),
        ],
      },
      ['last_copy_waiting'],
      [10, 20, 11, 21],
    ],
    [
      'an account is missing',
      { accounts: [emby({ missing_since: T1 }), jellyfin()] },
      ['account_missing'],
      [10],
    ],
    [
      'off and missing',
      { accounts: [emby({ ...off(null), missing_since: T1 })] },
      ['account_missing'],
      [10],
    ],
    [
      'somebody else turned it off',
      { accounts: [emby(off(null)), jellyfin(off('owner'))] },
      ['account_off_elsewhere'],
      [10],
    ],
    [
      'an administrator',
      { accounts: [emby({ protected: true }), jellyfin()] },
      ['protected_no_move'],
      [10],
    ],
    [
      'the template, off and not marked',
      {
        accounts: [emby(), jellyfin({ ...off('owner'), account_id: onJellyfin('j-template') })],
        settings: TEMPLATE_UNUSABLE,
      },
      ['protected_no_move'],
      [20],
    ],
  ])('%s', (_name, change, codes, accounts = []) => {
    const notices = noticesOf(on(given(change)));
    expect(notices.map((notice) => notice.code)).toEqual(codes);
    expect(notices.flatMap((notice) => ids(notice.accounts))).toEqual(accounts);
  });

  it('names both plans', () => {
    const who = person({ roles: [...roles, role('sloop'), role('galleon')] });
    expect(noticesOf(on(given({ people: [who] })))[0]?.plans).toEqual(['Sloop', 'Galleon']);
  });
});
