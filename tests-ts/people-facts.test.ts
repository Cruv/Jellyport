import { describe, expect, it } from 'vitest';
import type { Account, AccountOn, FileReady, KeptLogin, Person } from '../server/contracts.js';
import {
  LOGIN_STATES,
  type CopyEnd,
  type DiscordId,
  type PlanSettings,
  type ServerId,
} from '../server/http/answers.js';
import {
  accountFact,
  endEmbyReady,
  holdsLastDay,
  isProtected,
  lastDayIsIn,
  mayBeMessaged,
  notCoveredBy,
  pairCopied,
  slotsCovered,
  smallerPlan,
  whoQualifies,
} from '../server/people/facts.js';
import { refuse } from '../server/refuse.js';
import {
  copy,
  emby,
  embyId,
  FROM_RIVER,
  jellyfin,
  jellyfinId,
  onEmby,
  onJellyfin,
  PAID,
  person,
  personId,
  plan,
  PLANS,
  READY,
  records,
  role,
  T0,
  T1,
  T2,
} from './fixtures/people-records.js';

describe('who qualifies', () => {
  const [verified, tos] = [role('verified'), role('tos')];
  const no = (name: string | null, missing: DiscordId[], in_server = true) => ({
    state: 'no',
    plan: name === null ? null : plan(name),
    in_server,
    missing_role_ids: missing,
  });
  const yes = (name: string) => ({ state: 'yes', plan: plan(name) });
  const both = (...names: string[]) => ({ state: 'not_known', plans: names.map(plan) });

  it.each<[string, DiscordId[], object]>([
    ['every required role and Sloop', [verified, tos, role('sloop')], yes('sloop')],
    ['every required role and Brigantine', [verified, tos, role('brigantine')], yes('brigantine')],
    ['every required role and Galleon', [role('galleon'), tos, verified], yes('galleon')],
    ['a role that means nothing here', [verified, tos, role('sloop'), role('x')], yes('sloop')],
    ['the plan role named twice', [verified, tos, role('sloop'), role('sloop')], yes('sloop')],
    ['the first required role missing', [tos, role('sloop')], no('sloop', [verified])],
    ['the second required role missing', [verified, role('sloop')], no('sloop', [tos])],
    ['both required roles missing', [role('sloop')], no('sloop', [verified, tos])],
    ['no plan role', [verified, tos], no(null, [])],
    ['no role at all', [], no(null, [verified, tos])],
    ['two plan roles', [verified, tos, role('sloop'), role('galleon')], both('sloop', 'galleon')],
    [
      'three plan roles',
      [verified, tos, role('galleon'), role('sloop'), role('brigantine')],
      both('sloop', 'brigantine', 'galleon'),
    ],
    [
      'two plan roles, a required one missing',
      [role('sloop'), role('galleon')],
      both('sloop', 'galleon'),
    ],
  ])('%s', (_case, roles, expected) => {
    expect(whoQualifies({ in_server: true, roles }, PLANS)).toEqual(expected);
  });

  it.each<[string, DiscordId[]]>([
    ['the roles of a payer', PAID],
    ['two plan roles', [...PAID, role('sloop')]],
    ['no roles', []],
  ])('is "no" for somebody who left, whose record holds %s', (_case, roles) => {
    expect(whoQualifies({ in_server: false, roles }, PLANS)).toEqual(
      no(null, [verified, tos], false),
    );
  });

  it('asks for the plan role alone when no role is required', () => {
    const settings: PlanSettings = { ...PLANS, required_role_ids: [] };
    expect(whoQualifies({ in_server: true, roles: [role('sloop')] }, settings)).toEqual(
      yes('sloop'),
    );
    expect(whoQualifies({ in_server: true, roles: [] }, settings)).toEqual(no(null, []));
  });

  it('does not choose between two plans that were given one role', () => {
    const [sloop, brigantine] = PLANS.plans;
    const settings = { ...PLANS, plans: [sloop!, { ...brigantine!, role_id: sloop!.role_id }] };
    const roles = [verified, tos, role('sloop')];
    expect(whoQualifies({ in_server: true, roles }, settings)).toEqual(both('sloop', 'brigantine'));
  });
});

describe('the slots a plan covers', () => {
  type Used = readonly (readonly ['emby' | 'jellyfin', 1 | 2 | 3, ('off' | 'missing')?])[];
  const linked = (used: Used) =>
    used.map(([server, slot, state], index) => {
      const change = {
        slot,
        ...(state === 'off' ? { is_on: false as const, off_by: null, off_at: null } : {}),
        missing_since: state === 'missing' ? T1 : null,
      };
      return server === 'emby'
        ? emby({ id: embyId(100 + index), ...change } as Partial<AccountOn<'emby'>>)
        : jellyfin({ id: jellyfinId(100 + index), ...change } as Partial<AccountOn<'jellyfin'>>);
    });
  const on = (name: string): Partial<Person> => ({ plan: plan(name), qualifies: true });
  const NONE: Partial<Person> = { plan: null, qualifies: false };
  const FREE: Partial<Person> = { ...NONE, keep: 'free' };

  const E = (slot: 1 | 2 | 3) => ['emby', slot] as const;
  const J = (slot: 1 | 2 | 3) => ['jellyfin', slot] as const;
  type Row = [
    who: string,
    person: Partial<Person>,
    accounts: Used,
    slots: [
      allowed: number,
      in_use: number[],
      covered: number[],
      not_covered: number[],
      empty: number[],
      room: number[],
    ],
  ];
  it.each<Row>([
    ['Sloop, nothing yet', on('sloop'), [], [1, [], [], [], [1, 2, 3], [1]]],
    ['Sloop, slot 1', on('sloop'), [E(1)], [1, [1], [1], [], [2, 3], []]],
    ['one slot on both servers', on('sloop'), [E(1), J(1)], [1, [1], [1], [], [2, 3], []]],
    ['two slots, one a server', on('sloop'), [J(2), E(1)], [1, [1, 2], [1], [2], [3], []]],
    ['shrank, only slot 2 in use', on('sloop'), [E(2)], [1, [2], [2], [], [1, 3], []]],
    ['shrank, 2 and 3 in use', on('sloop'), [E(3), E(2)], [1, [2, 3], [2], [3], [1], []]],
    ['shrank, all in use', on('sloop'), [E(1), E(2), E(3)], [1, [1, 2, 3], [1], [2, 3], [], []]],
    ['Brigantine, nothing yet', on('brigantine'), [], [2, [], [], [], [1, 2, 3], [1, 2]]],
    ['Brigantine, only slot 2', on('brigantine'), [E(2)], [2, [2], [2], [], [1, 3], [1]]],
    [
      'accounts that are off or missing count',
      on('brigantine'),
      [['emby', 1, 'off'], ['emby', 2, 'missing'], E(3)],
      [2, [1, 2, 3], [1, 2], [3], [], []],
    ],
    ['Galleon, one of three', on('galleon'), [J(1)], [3, [1], [1], [], [2, 3], [2, 3]]],
    ['no plan, nothing', NONE, [], [0, [], [], [], [1, 2, 3], []]],
    ['no plan, one account', NONE, [E(1)], [0, [1], [], [1], [2, 3], []]],
    ['no plan, two accounts', NONE, [E(1), J(2)], [0, [1, 2], [], [1, 2], [3], []]],
    [
      'a plan role without every required role',
      { plan: plan('galleon'), qualifies: false },
      [E(1)],
      [0, [1], [], [1], [2, 3], []],
    ],
    ['a plan that Setup no longer has', on('schooner'), [E(1)], [0, [1], [], [1], [2, 3], []]],
    ['free, nothing yet', FREE, [], [3, [], [], [], [1, 2, 3], [1, 2, 3]]],
    ['free, no plan', FREE, [E(1), E(2), E(3)], [3, [1, 2, 3], [1, 2, 3], [], [], []]],
    [
      'free, and a smaller plan',
      { ...on('sloop'), keep: 'free' },
      [E(1), E(3)],
      [3, [1, 3], [1, 3], [], [2], [2]],
    ],
  ])('%s', (_case, who, used, [allowed, in_use, covered, not_covered, empty, room]) => {
    expect(slotsCovered(person(who), linked(used), PLANS)).toEqual({
      allowed,
      in_use,
      covered,
      not_covered,
      empty,
      room,
    });
  });

  // Every row has the accounts 100 and 101 in slot 1, 102 in slot 2 and 103 in slot 3.
  const changed = (was: string, now: string, plan_smaller: boolean): Partial<Person> => ({
    ...on(now),
    plan_was: plan(was),
    plan_smaller,
    // What the reading that saw it recorded, with the numbers of `PLANS`.
    plan_smaller_accounts: !plan_smaller
      ? null
      : now === 'sloop'
        ? [embyId(102), jellyfinId(103)]
        : [jellyfinId(103)],
  });
  const numbers = (
    sloop: 1 | 2 | 3,
    galleon: 1 | 2 | 3,
    brigantine: 1 | 2 | 3 = 2,
  ): PlanSettings => ({
    ...PLANS,
    plans: PLANS.plans.map((p) => {
      if (p.id === 'sloop') return { ...p, slots: sloop };
      if (p.id === 'brigantine') return { ...p, slots: brigantine };
      return p.id === 'galleon' ? { ...p, slots: galleon } : p;
    }),
  });
  const DOWN = changed('galleon', 'sloop', true);
  const UP = changed('sloop', 'galleon', false);
  const TO_TWO = changed('galleon', 'brigantine', true);
  it.each<[string, Partial<Person>, PlanSettings, false | number[]]>([
    ['a decrease', DOWN, PLANS, [102, 103]],
    ['a decrease to two', TO_TWO, PLANS, [103]],
    [
      'a decrease to two, that plan lowered to one in Setup afterwards',
      TO_TWO,
      numbers(1, 3, 1),
      [103],
    ],
    ['a decrease to two, that plan raised to three afterwards', TO_TWO, numbers(1, 3, 3), []],
    [
      'a decrease to two, and Setup no longer has the plan',
      TO_TWO,
      { ...PLANS, plans: PLANS.plans.filter(({ id }) => id !== 'brigantine') },
      [103],
    ],
    ['a decrease that left nothing uncovered', { ...DOWN, plan_smaller_accounts: [] }, PLANS, []],
    ['a decrease without its list', { ...DOWN, plan_smaller_accounts: null }, PLANS, []],
    ['an upgrade', UP, PLANS, false],
    ['an old upgrade, the numbers swapped in Setup afterwards', UP, numbers(3, 1), false],
    ['an old upgrade, the new plan made smaller afterwards', UP, numbers(2, 1), false],
    ['a decrease, both numbers made equal afterwards', DOWN, numbers(1, 1), [102, 103]],
    ['a decrease, the present plan raised to two afterwards', DOWN, numbers(2, 3), [103]],
    ['a decrease, the numbers swapped afterwards', DOWN, numbers(3, 1), []],
    [
      'a decrease, and Setup no longer has the plan before',
      changed('schooner', 'sloop', true),
      PLANS,
      [102, 103],
    ],
    ['a decrease, and free access', { ...DOWN, keep: 'free' }, PLANS, false],
    ['a decrease, and a required role is gone', { ...DOWN, qualifies: false }, PLANS, false],
    ['a decrease, and then no plan', { ...DOWN, ...NONE }, PLANS, false],
  ])('is a smaller plan or not: %s', (_case, who, settings, expected) => {
    const { smaller, accounts } = smallerPlan(
      person(who),
      linked([E(1), J(1), E(2), J(3)]),
      settings,
    );
    expect([smaller, accounts.map(({ id }) => id)]).toEqual([expected !== false, expected || []]);
  });

  it.each<[string, string, Used, number[]]>([
    ['only slot 2 in use', 'sloop', [E(2)], []],
    ['slots 2 and 3 in use', 'sloop', [E(2), J(3)], [101]],
    ['both servers in a slot', 'sloop', [E(1), J(1), E(2), J(2)], [102, 103]],
    [
      'off, or missing',
      'sloop',
      [E(1), ['emby', 2, 'off'], ['jellyfin', 3, 'missing']],
      [101, 102],
    ],
    ['a plan for two', 'brigantine', [E(1), J(2), E(3)], [102]],
    ['no account', 'sloop', [], []],
    ['no plan', 'none', [E(1)], [100]],
  ])('a plan leaves the accounts uncovered above its number: %s', (_case, name, used, expected) => {
    const theirs = linked(used);
    const others = [
      emby({ person_id: personId(2), slot: 3 }),
      emby({ person_id: null, slot: null, linked_by: null }),
    ];
    const id = name === 'none' ? null : plan(name);
    const found = notCoveredBy(id, personId(1), [...theirs, ...others], PLANS);
    expect(found.map((account) => account.id)).toEqual(expected);
  });

  describe('what a decrease left uncovered, later', () => {
    const [first, second, third] = [
      emby({ id: embyId(100), slot: 1 }),
      emby({ id: embyId(102), slot: 2 }),
      jellyfin({ id: jellyfinId(103), slot: 3 }),
    ];
    const uncovered = (accounts: readonly Account[], who = DOWN, settings = PLANS) =>
      smallerPlan(person(who), accounts, settings).accounts.map(({ id }) => id);

    it('is not added to by a lowered number, with only two slots in use', () => {
      const used = linked([E(1), J(1), E(2), J(2)]);
      const who = { ...TO_TWO, plan_smaller_accounts: [] };
      expect(uncovered(used, who, numbers(1, 3, 1))).toEqual([]);
      // What the plan covers today is another question, and its answer is today's.
      expect(slotsCovered(person(who), used, numbers(1, 3, 1)).not_covered).toEqual([2]);
    });

    it('is not added to by an account that came later, also in the slot of one of them', () => {
      expect(uncovered([first, second, third])).toEqual([102, 103]);
      const beside = jellyfin({ id: jellyfinId(110), slot: 2 });
      const above = emby({ id: embyId(111), slot: 3 });
      expect(uncovered([first, second, beside, above, third])).toEqual([102, 103]);
    });

    it('is less by an account that is nobody’s now, or somebody else’s', () => {
      const nobodys = { ...second, person_id: null, slot: null, linked_by: null } as Account;
      expect(uncovered([first, nobodys, third])).toEqual([103]);
      // Theirs has slot 3 too, so that only the owner of the account can leave it out.
      const others = { ...second, person_id: personId(2), slot: 3 } as Account;
      expect(uncovered([first, others, third])).toEqual([103]);
    });
  });

  it('counts no account of somebody else or of nobody', () => {
    const others = [
      emby({ person_id: personId(2), slot: 1 }),
      emby({ person_id: null, slot: null, linked_by: null }),
    ];
    expect(slotsCovered(person(), others, PLANS)).toMatchObject({ in_use: [], empty: [1, 2, 3] });
  });
});

describe('whether an account is protected', () => {
  const template = (id: string | null) => ({
    jellyfin: {
      connected: true,
      template_id: null,
      chosen_template_id: id === null ? null : onJellyfin(id),
    },
  });
  it.each<[string, Account, string | null, boolean]>([
    ['neither marked nor the template', jellyfin(), 'j-template', false],
    ['no template is chosen', jellyfin(), null, false],
    ['marked by the last reading', jellyfin({ protected: true }), null, true],
    ['marked, on Emby', emby({ protected: true }), null, true],
    ['the template, not usable and not marked', jellyfin(), 'j-river', true],
    ['the template, its ID written otherwise', jellyfin(), 'JRIVER', true],
    ['an Emby account with the ID of the template', emby(), 'e-river', false],
  ])('%s', (_case, account, chosen, expected) => {
    expect(isProtected(account, template(chosen))).toBe(expected);
  });
});

describe('who may be messaged', () => {
  const ON = { on: true, server_id: 'guild' as DiscordId };
  const TWO = [...PAID, role('sloop')];

  it.each<[string, Partial<Person>, { on: boolean; server_id: DiscordId | null }, string | true]>([
    ['pays', {}, ON, true],
    ['free, no role', { keep: 'free', roles: [] }, ON, true],
    ['free, two plan roles', { keep: 'free', roles: TWO }, ON, true],
    ['two plan roles', { roles: TWO }, ON, 'no_access'],
    ['a required role is missing', { roles: [role('tos'), role('sloop')] }, ON, 'no_access'],
    ['no plan role', { roles: [role('verified'), role('tos')] }, ON, 'no_access'],
    ['left', { in_server: false }, ON, 'left_discord'],
    ['free, and left', { in_server: false, keep: 'free' }, ON, 'left_discord'],
    ['not in Discord', { discord_id: null, in_server: false, keep: 'free' }, ON, 'not_in_discord'],
    ['Discord is off', {}, { ...ON, on: false }, 'discord_off'],
    [
      'Discord is off, and they had left',
      { in_server: false },
      { ...ON, on: false },
      'discord_off',
    ],
    ['no Discord server is chosen', {}, { on: true, server_id: null }, 'discord_off'],
  ])('%s', (_case, who, discord, expected) => {
    expect(mayBeMessaged(person(who), PLANS, discord)).toEqual(
      expected === true ? { may: true, discord_id: 'member-1' } : { may: false, why: expected },
    );
  });
});

/** Every way a copy can end that is not clean. A new one does not compile until it is here. */
const NOT_CLEAN = Object.keys({
  copy_incomplete: 0,
  nothing_copied: 0,
  marks_not_safe: 0,
  library_changed: 0,
  stopped_by_owner: 0,
  result_unknown: 0,
  changed: 0,
} satisfies Record<Exclude<CopyEnd, 'clean'>, 0>) as Exclude<CopyEnd, 'clean'>[];

const NO_COPY = { copied_from: null, copied_at: null } as const;

describe('whether a pair counts as copied', () => {
  const pair = { emby: 10, jellyfin: 20 };
  const otherAccount = { ...FROM_RIVER, account_id: onEmby('e-other') };
  const otherServer = { ...FROM_RIVER, server_id: 'emby-old' as ServerId<'emby'> };

  it('counts after a clean copy, also into an account in another slot', () => {
    const last = copy();
    expect(pairCopied(emby(), jellyfin({ slot: 3 }))).toEqual({
      pair,
      counts: true,
      copied_at: T1,
      last,
    });
  });

  it('counts after a clean copy of an empty history', () => {
    const counts = { copied: 0, already_there: 0, unclear: 0, not_found: 0, not_written: 0 };
    expect(pairCopied(emby(), jellyfin({ copy_facts: copy({ counts }) })).counts).toBe(true);
  });

  it.each(NOT_CLEAN)('does not count when its only copy ended as %s', (end) => {
    const last = copy({ end });
    expect(pairCopied(emby(), jellyfin({ ...NO_COPY, copy_facts: last }))).toEqual({
      pair,
      counts: false,
      copied_at: null,
      last,
    });
  });

  it.each(NOT_CLEAN)('no longer counts when a later copy ended as %s', (end) => {
    const last = copy({ end, at: '2030-01-03T00:00:00.000Z' });
    expect(pairCopied(emby(), jellyfin({ copy_facts: last }))).toEqual({
      pair,
      counts: false,
      copied_at: T1,
      last,
    });
  });

  it.each<[string, Partial<AccountOn<'jellyfin'>>, string | null]>([
    ['there was no copy', { ...NO_COPY, copy_facts: null }, null],
    [
      'the clean copy came from another account',
      { copied_from: otherAccount, copied_at: T1, copy_facts: copy({ from: otherAccount }) },
      null,
    ],
    [
      'the clean copy came from an account with this ID on another server',
      { copied_from: otherServer, copied_at: T1, copy_facts: copy({ from: otherServer }) },
      null,
    ],
    [
      'a copy from another account was tried later',
      { copy_facts: copy({ from: otherAccount, end: 'copy_incomplete' }) },
      T1,
    ],
  ])('does not count when %s', (_case, change, copied_at) => {
    expect(pairCopied(emby(), jellyfin(change))).toEqual({
      pair,
      counts: false,
      copied_at,
      last: null,
    });
  });

  it('does not count when the record of the clean copy does not name it', () => {
    expect(pairCopied(emby(), jellyfin(NO_COPY as never)).counts).toBe(false);
  });
});

describe('whether the last day of a pair is in', () => {
  /** Emby ended at `T1`. */
  const ended = { is_on: false, off_by: 'emby_ended', off_at: T1 } as const;
  const later = copy({ at: T2, history_at: T2 });
  const isIn = (
    last: Partial<typeof later> | null,
    change: object = {},
    passed_at: string | null = null,
  ) =>
    lastDayIsIn(
      emby({ ...ended, ...change } as Partial<AccountOn<'emby'>>),
      jellyfin({ copied_at: T2, copy_facts: last && { ...later, ...last } } as Partial<
        AccountOn<'jellyfin'>
      >),
      passed_at,
    );

  it('is in after a clean copy from a file made after the account went off', () => {
    expect(isIn({})).toBe(true);
    expect(isIn({ history_at: '2030-01-02T00:00:00.001Z' })).toBe(true);
  });

  it.each<[string, Partial<typeof later> | null]>([
    ['there was no copy', null],
    ['the file was made before it went off', { history_at: T0 }],
    ['the file is as old as the turn-off', { history_at: T1 }],
    ['the copy came from another account', { from: { ...FROM_RIVER, account_id: onEmby('e-x') } }],
    [
      'the copy came from an account with this ID on another server',
      { from: { ...FROM_RIVER, server_id: 'emby-old' as ServerId<'emby'> } },
    ],
  ])('is not in when %s', (_case, last) => {
    expect(isIn(last)).toBe(false);
  });

  it.each(NOT_CLEAN)('is not in when the last copy ended as %s', (end) => {
    expect(isIn({ end })).toBe(false);
  });

  describe.each([null, 'owner', 'plan'])(
    'of an account that is off by something else: %s',
    (off_by) => {
      const T3 = '2030-01-04T00:00:00.000Z';
      const at = (history_at: string, off_at: string | null, passed_at: string | null) =>
        isIn({ history_at }, { off_by, off_at }, passed_at);

      it('goes by when it went off, if that is known', () => {
        expect([T0, T1, T2].map((file) => at(file, T1, null))).toEqual([false, false, true]);
      });
      it('goes by when the work found it off, if only that is known', () => {
        expect([T0, T1, T2].map((file) => at(file, null, T1))).toEqual([false, false, true]);
      });
      it('goes by the later of the two', () => {
        expect([T1, T2, T3].map((file) => at(file, T1, T2))).toEqual([false, false, true]);
        expect([T1, T2, T3].map((file) => at(file, T2, T1))).toEqual([false, false, true]);
      });
      it('is never in when neither is known', () => {
        expect(at(T3, null, null)).toBe(false);
      });
      it('is not in after a copy that was not clean or came from another account', () => {
        const already = { off_by, off_at: null };
        expect(isIn({ end: 'copy_incomplete' }, already, T1)).toBe(false);
        expect(isIn({ from: { ...FROM_RIVER, account_id: onEmby('e-x') } }, already, T1)).toBe(
          false,
        );
      });
    },
  );

  it('goes by `off_at` alone for an account that End Emby turned off', () => {
    expect(isIn({ history_at: T1 }, {}, T0)).toBe(false);
    expect(isIn({}, {}, '2030-01-04T00:00:00.000Z')).toBe(true);
    expect(isIn({}, { off_at: null }, T1)).toBe(false);
  });

  it('has none for an account that is on', () => {
    const on = { is_on: true, off_by: null, off_at: null } as const;
    expect(isIn({}, on, T1)).toBe(false);
    expect(holdsLastDay(on, T2, null)).toBe(false);
  });
});

describe('whether Emby can end for a pair', () => {
  const FILES = { history: READY, items: READY };
  const pair = { emby: 10, jellyfin: 20 };
  const check = (
    onEmbySide: Partial<AccountOn<'emby'>> = {},
    onJellyfinSide: Partial<AccountOn<'jellyfin'>> = {},
    logins: readonly KeptLogin[] = [],
    files: { history: FileReady; items: FileReady } = FILES,
  ) => endEmbyReady(emby(onEmbySide), jellyfin(onJellyfinSide), logins, files, records().settings);
  const login = (id: number, state: KeptLogin['state']): KeptLogin => ({
    account_id: jellyfinId(id),
    state,
    changed_at: T0,
  });
  const OFF = { is_on: false, off_by: null, off_at: null } as const;

  it('is ready when everything holds', () => {
    expect(check()).toEqual({ ready: true });
  });

  it('is refused for the template, also before a reading has marked it', () => {
    const account_id = onJellyfin('j-template');
    expect(check({}, { account_id })).toEqual({
      ready: false,
      refusal: refuse('protected_account', { account: accountFact(jellyfin({ account_id })) }),
    });
  });

  it('is ready while a login of another account is kept', () => {
    expect(check({}, {}, [login(21, 'held')])).toEqual({ ready: true });
  });

  it.each<[string, Partial<AccountOn<'jellyfin'>>]>([
    ['jellyfin_off', OFF],
    ['not_set_up', { set_up_at: null }],
    ['not_copied', { ...NO_COPY, copy_facts: null }],
    ['not_copied', { copy_facts: copy({ from: { ...FROM_RIVER, account_id: onEmby('e-x') } }) }],
    ...NOT_CLEAN.map((end): [string, Partial<AccountOn<'jellyfin'>>] => [
      end === 'nothing_copied' ? 'nothing_copied' : 'not_copied',
      { copy_facts: copy({ end }) },
    ]),
    // Several at once: the first of the order above.
    ['jellyfin_off', { ...OFF, set_up_at: null }],
    ['not_set_up', { set_up_at: null, copy_facts: copy({ end: 'nothing_copied' }) }],
  ])('is refused with %s (%j)', (reason, change) => {
    expect(check({}, change)).toEqual({
      ready: false,
      refusal: { code: 'jellyfin_not_ready', facts: { pair, reason } },
    });
  });

  it.each(LOGIN_STATES)('is refused while a login is kept as %s', (state) => {
    expect(check({}, {}, [login(20, state)])).toEqual({
      ready: false,
      refusal: { code: 'jellyfin_not_ready', facts: { pair, reason: 'login_undelivered' } },
    });
  });

  const nobody = { person_id: null, slot: null, linked_by: null } as const;
  it.each([
    ['the Emby account is linked to nobody', nobody, {}, 10],
    ['the Jellyfin account is linked to nobody', {}, nobody, 20],
    ['both are linked to nobody', nobody, nobody, 10],
    ['they are linked to two people', {}, { person_id: personId(2) }, null],
    ['one is also protected and missing', { protected: true, missing_since: T1 }, nobody, 20],
  ] as const)('is refused with `not_linked` when %s', (_case, first, second, id) => {
    expect(check(first, second)).toEqual({
      ready: false,
      refusal: {
        code: 'not_linked',
        facts: { account: id === null ? null : expect.objectContaining({ id }) },
      },
    });
  });

  it.each([
    ['Emby', { missing_since: T1 }, {}, 10],
    ['Jellyfin', {}, { missing_since: T1 }, 20],
    ['Jellyfin (also off and not set up)', {}, { ...OFF, missing_since: T1, set_up_at: null }, 20],
  ] as const)(
    'is refused with `account_missing` for the %s account',
    (_case, first, second, id) => {
      expect(check(first, second)).toEqual({
        ready: false,
        refusal: {
          code: 'account_missing',
          facts: { account: expect.objectContaining({ id, missing_since: T1 }) },
        },
      });
    },
  );

  it('leaves to the caller whether the Emby account is on', () => {
    expect(check(OFF)).toEqual({ ready: true });
  });

  it.each([
    ['emby', { protected: true }, {}, 10],
    ['jellyfin', {}, { protected: true }, 20],
    ['jellyfin', {}, { protected: true, missing_since: T1 }, 20],
  ] as const)('is refused for a protected %s account', (server, first, second, id) => {
    expect(check(first, second)).toEqual({
      ready: false,
      refusal: {
        code: 'protected_account',
        facts: { account: expect.objectContaining({ id, server, protected: true }) },
      },
    });
  });

  it.each([
    'helper_missing',
    'folder_missing',
    'no_file',
    'file_too_old',
    'file_unreadable',
    'wrong_server',
  ] as const)('is refused with the reason %s of either file', (reason) => {
    const bad: FileReady = { ready: false, reason, last_good_at: T0 };
    const facts = { reason, made_at: T0 };
    expect(check({}, {}, [], { history: bad, items: READY })).toEqual({
      ready: false,
      refusal: { code: 'history_not_ready', facts },
    });
    expect(check({}, {}, [], { history: READY, items: bad })).toEqual({
      ready: false,
      refusal: { code: 'items_not_ready', facts },
    });
  });

  it('compares the server of the Emby account too', () => {
    expect(check({ server_id: 'emby-new' as ServerId<'emby'> })).toMatchObject({
      refusal: { facts: { reason: 'not_copied' } },
    });
  });
});

describe('an account as an answer names it', () => {
  it.each([
    [{ is_on: true, off_by: null, off_at: null }, null],
    [{ is_on: false, off_by: 'owner', off_at: T0 }, 'owner'],
    [{ is_on: false, off_by: 'plan', off_at: T0 }, 'plan'],
    [{ is_on: false, off_by: 'emby_ended', off_at: T0 }, 'emby_ended'],
    [{ is_on: false, off_by: null, off_at: null }, 'somebody_else'],
  ] as const)('%j is off because of %s', (state, off) => {
    expect(accountFact(emby(state))).toEqual({
      id: 10,
      server: 'emby',
      name: 'river',
      slot: 1,
      is_on: state.is_on,
      off,
      off_since: state.off_at,
      protected: false,
      missing_since: null,
      set_up: true,
    });
  });

  it('knows since when it is off only if this app turned it off', () => {
    const since = (state: object) => accountFact(emby(state)).off_since;
    expect(since({ is_on: false, off_by: 'plan', off_at: T1 })).toBe(T1);
    // Whatever time the record holds, it is not that of somebody else, nor of an account that is on.
    expect(since({ is_on: false, off_by: null, off_at: T1 })).toBeNull();
    expect(since({ is_on: true, off_by: 'plan', off_at: T1 })).toBeNull();
  });

  it('says that a made account is not set up yet, and leaves the server IDs out', () => {
    const fact = accountFact(jellyfin({ set_up_at: null }));
    expect(fact.set_up).toBe(false);
    expect(JSON.stringify(fact)).not.toMatch(/j-river|jellyfin-server/);
  });
});
