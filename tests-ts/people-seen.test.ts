import { describe, expect, it } from 'vitest';
import type {
  AccountOn,
  FileId,
  KeptLogin,
  LeftAnswer,
  Person,
  Reading,
  RecordsView,
  SettingValues,
  Step,
  Work,
} from '../server/contracts.js';
import type {
  AccountFact,
  BackupStatus,
  DiscordId,
  Guess,
  MatchesAnswer,
  Need,
  Secret,
  ServerId,
  WorkId,
} from '../server/http/answers.js';
import { accountFact } from '../server/people/facts.js';
import {
  seenOfMatches,
  seenOfPerson,
  seenOfSetting,
  seenOfState,
  type SeenSetting,
} from '../server/people/seen.js';
import { refuse } from '../server/refuse.js';
import {
  copy,
  COUNTS,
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
  records,
  role,
  T0,
  T1,
  T2,
} from './fixtures/people-records.js';

const workId = (id: number) => id as WorkId;

/** For each field of a record: another value, and whether an action relies on it. */
type Fields<T> = { [K in keyof Required<T>]: readonly [other: unknown, relied: boolean] };
const rows = <T>(fields: Fields<T>) =>
  Object.entries<readonly [unknown, boolean]>(fields).map(
    ([name, [other, relied]]) => [relied ? 'changes' : 'stays', name, other, relied] as const,
  );

describe('`seen` of a person', () => {
  const work = {
    id: workId(30),
    request_id: 'request-1',
    person_id: personId(1),
    kind: 'move',
    facts: {
      asked: { pairs: [] },
      files: null,
      next_file: null,
      waiting_since: null,
      stopped: null,
    },
    created_at: T0,
    by: 'owner',
    occasion: null,
    state: 'stopped',
    waits_for: null,
    code: 'result_unknown',
    finished_at: T1,
  } as unknown as Work;
  const step = {
    work_id: workId(30),
    n: 1,
    attempt: 1,
    action: 'copy',
    facts: { item: 0, copy: null },
    state: 'unknown',
    target: { from: 'x' },
    code: 'result_unknown',
    sent_at: T0,
    settled_at: null,
  } as unknown as Step;
  const login: KeptLogin = { account_id: jellyfinId(20), state: 'unknown', changed_at: T0 };
  const left: LeftAnswer = {
    person_id: personId(1),
    question: 'accounts_owed',
    fact: '2',
    at: T0,
  };
  const discord: Reading = {
    service: 'discord',
    scope: 'scope-1',
    started_at: T0,
    finished_at: T0,
    baseline_at: T0,
    first_at: T0,
    code: null,
  };
  const template = jellyfin({
    id: jellyfinId(29),
    account_id: onJellyfin('j-template'),
    name: 'template',
    protected: true,
    person_id: null,
    slot: null,
    linked_by: null,
  });
  const other = person({ id: personId(2), name: 'brook', plan_was: plan('sloop') });
  const me = person({ plan_was: plan('galleon') });
  const base = records({
    people: [me, other],
    accounts: [emby(), jellyfin(), template],
    work: [work],
    steps: [step],
    logins: [login],
    answers: [left],
    readings: { discord, emby: null, jellyfin: null },
  });
  const seen = (view: RecordsView, who: Person = view.people[0]!) => seenOfPerson(view, who);
  const before = seen(base);
  const check = (view: RecordsView, relied: boolean, who?: Person) =>
    (relied ? expect(seen(view, who)).not : expect(seen(view, who))).toBe(before);

  it('is a hash and holds no name or ID', () => {
    expect(before).toMatch(/^[0-9a-f]{64}$/);
  });

  it.each(
    rows<Person>({
      id: [personId(3), true],
      discord_id: ['member-9', true],
      name: ['rivers', true],
      nickname: ['Riv', false],
      display_name: ['River', false],
      joined_at: [T2, false],
      name_changed_at: [T2, false],
      in_server: [false, true],
      roles: [[...PAID, role('sloop')], true],
      keep: ['free', true],
      plan: [plan('sloop'), true],
      plan_was: [plan('sloop'), true],
      plan_smaller: [true, true],
      plan_smaller_accounts: [[jellyfinId(21)], true],
      plan_changed_at: [T2, true],
      qualifies: [false, true],
      qualifies_changed_at: [T2, true],
      ever_qualified: [false, true],
      created_at: [T2, false],
      request_id: ['request-9', false],
    }),
  )('%s with the person: %s', (_verb, name, value, relied) => {
    check(base, relied, { ...me, [name]: value } as Person);
  });

  it.each<[string, DiscordId[], boolean]>([
    ['a role that means nothing here comes', [...PAID, role('x')], false],
    ['the roles come in another order', [...PAID].reverse(), false],
    ['a required role goes', PAID.slice(1), true],
    ['the plan role changes', [...PAID.slice(0, 2), role('sloop')], true],
    ['every role goes', [], true],
  ])('follows what the roles say: %s', (_case, roles, relied) => {
    check(base, relied, { ...me, roles });
  });

  // Each covered by itself: nothing else that `seen` covers changes in these cases.
  const free = { ...me, keep: 'free' as const, roles: [] };
  it.each<[string, Person, Person]>([
    ['leaves without a role', free, { ...free, in_server: false }],
    [
      'has another plan with the same number',
      { ...me, plan: plan('sloop') },
      { ...me, plan: plan('dinghy') },
    ],
    [
      'had another plan with the same number',
      { ...me, plan_was: plan('sloop') },
      { ...me, plan_was: plan('dinghy') },
    ],
  ])('changes by one fact alone: somebody %s', (_case, first, second) => {
    expect(seen(base, second)).not.toBe(seen(base, first));
  });

  it('changes by one fact alone: another template that can be used as well', () => {
    const second = { ...template, id: jellyfinId(28), account_id: onJellyfin('j-template-2') };
    const view = { ...base, accounts: [...base.accounts, second] };
    const jellyfinSettings = {
      connected: true,
      template_id: second.account_id,
      chosen_template_id: second.account_id,
    };
    check(view, false);
    check({ ...view, settings: { ...base.settings, jellyfin: jellyfinSettings } }, true);
  });

  it('changes by one fact alone: another template that cannot be used either', () => {
    const chosen = (id: string) => {
      const template = { connected: true, template_id: null, chosen_template_id: onJellyfin(id) };
      return seen({ ...base, settings: { ...base.settings, jellyfin: template } });
    };
    expect(chosen('j-2')).not.toBe(chosen('j-3'));
  });

  const accountRows = rows<AccountOn<'jellyfin'>>({
    id: [jellyfinId(21), true],
    server: ['emby', true],
    server_id: ['jellyfin-new', true],
    account_id: [onJellyfin('j-new'), true],
    name: ['river_2', true],
    person_id: [personId(2), true],
    slot: [2, true],
    linked_by: ['owner', false],
    set_up_at: [null, true],
    is_on: [false, true],
    off_by: ['plan', true],
    // Which files hold the last day goes by it.
    off_at: [T2, true],
    protected: [true, true],
    last_seen_at: [T2, false],
    missing_since: [T2, true],
    copied_from: [{ ...FROM_RIVER, account_id: onEmby('e-x') }, true],
    copied_at: [T2, true],
    copy_facts: [copy({ end: 'copy_incomplete' }), true],
  });
  it.each(accountRows)('%s with their account: %s', (_verb, name, value, relied) => {
    const changed = { ...jellyfin(), [name]: value } as AccountOn<'jellyfin'>;
    check({ ...base, accounts: [emby(), changed, template] }, relied);
  });
  const theirRows = accountRows.filter(([, name]) => name !== 'person_id');
  it.each(theirRows.map(([, name, value]) => [name, value] as const))(
    'stays with the account of somebody else: %s',
    (name, value) => {
      const theirs = jellyfin({ id: jellyfinId(25), person_id: personId(2) });
      const changed = { ...theirs, [name]: value } as AccountOn<'jellyfin'>;
      check({ ...base, accounts: [...base.accounts, theirs] }, false);
      check({ ...base, accounts: [...base.accounts, changed] }, false);
    },
  );

  it('stays while an account is set up, gone or away for another length of time', () => {
    const gone = (missing_since: string, set_up_at: string) =>
      seen({ ...base, accounts: [emby(), jellyfin({ missing_since, set_up_at })] });
    expect(gone(T1, T0)).toBe(gone(T2, T1));
  });

  it.each<[string, Partial<ReturnType<typeof copy>>]>([
    ['the end', { end: 'changed' }],
    ['the time', { at: T2 }],
    ['the date of the file', { history_at: T1 }],
    ['one count', { counts: { ...COUNTS, not_found: 4 } }],
    ['the Emby account', { from: { ...FROM_RIVER, account_id: onEmby('e-x') } }],
  ])('changes with %s of the last copy', (_case, change) => {
    const changed = jellyfin({ copy_facts: copy(change) });
    check({ ...base, accounts: [emby(), changed, template] }, true);
  });

  it.each(
    rows<Work>({
      id: [workId(31), true],
      request_id: ['request-9', false],
      person_id: [personId(2), true],
      // Fixed by the ID.
      kind: ['copy', false],
      facts: [{ ...work.facts, stopped: refuse('name_not_valid', { slot: 2 }) }, true],
      created_at: [T2, false],
      by: ['automatic', false],
      occasion: [T2, false],
      state: ['running', true],
      waits_for: ['emby', true],
      // Always the code in `facts.stopped`.
      code: ['changed', false],
      finished_at: [T2, false],
    }),
  )('%s with their work: %s', (_verb, name, value, relied) => {
    check({ ...base, work: [{ ...work, [name]: value } as unknown as Work] }, relied);
  });

  it('changes with each fact that says whether the last day after End Emby is in', () => {
    const now = (off_at: string, history_at: string, ...waiting: number[]) =>
      seen({
        ...base,
        accounts: [
          emby({ is_on: false, off_by: 'emby_ended', off_at }),
          jellyfin({ copy_facts: copy({ history_at }) }),
        ],
        work: waiting.map(
          (id) =>
            ({
              ...work,
              id: workId(id),
              kind: 'end_emby',
              state: 'waiting',
              waits_for: 'next_emby_file',
              code: null,
            }) as unknown as Work,
        ),
      });
    const all = [
      now(T1, T0),
      // Turned on and ended again.
      now(T2, T0),
      now(T1, T2),
      now(T1, T0, 31),
      // A second last copy beside the first.
      now(T1, T0, 31, 32),
    ];
    expect(new Set(all).size).toBe(all.length);
  });

  it('follows the facts of a stop, and not what work only keeps for itself', () => {
    const withFacts = (facts: object) =>
      seen({ ...base, work: [{ ...work, facts: { ...work.facts, ...facts } } as Work] });
    const name = (slot: 1 | 2) => withFacts({ stopped: refuse('name_not_valid', { slot }) });
    expect(name(1)).not.toBe(name(2));
    const files = { history: 'file-1' as FileId, items: 'file-2' as FileId };
    expect(withFacts({ waiting_since: T1, files })).toBe(before);
  });

  it('covers new work, and leaves finished work out', () => {
    const more = { ...work, id: workId(31) };
    check({ ...base, work: [work, { ...more, state: 'waiting' } as unknown as Work] }, true);
    check({ ...base, work: [work, { ...more, state: 'held' } as unknown as Work] }, true);
    check({ ...base, work: [work, { ...more, state: 'done' } as unknown as Work] }, false);
  });

  it.each(
    rows<Step>({
      work_id: [workId(31), true],
      n: [2, true],
      attempt: [2, true],
      // Fixed by the work and `n`.
      action: ['send_login', false],
      facts: [{ item: 1, copy: null }, false],
      state: ['done', true],
      target: [{ from: 'y' }, false],
      code: ['media_offline', true],
      sent_at: [T2, false],
      settled_at: [T2, false],
    }),
  )('%s with a step of their work: %s', (_verb, name, value, relied) => {
    check({ ...base, steps: [{ ...step, [name]: value } as unknown as Step] }, relied);
  });

  it.each(
    rows<KeptLogin>({
      account_id: [jellyfinId(29), true],
      state: ['sending', true],
      // Sent again with the same result.
      changed_at: [T2, true],
    }),
  )('%s with a kept login: %s', (_verb, name, value, relied) => {
    check({ ...base, logins: [{ ...login, [name]: value }] }, relied);
  });

  it.each(
    rows<LeftAnswer>({
      person_id: [personId(2), true],
      question: ['lost_plan', true],
      fact: ['3', true],
      at: [T2, false],
    }),
  )('%s with "leave it": %s', (_verb, name, value, relied) => {
    check({ ...base, answers: [{ ...left, [name]: value }] }, relied);
  });

  it.each(
    rows<Reading>({
      service: ['discord', false],
      scope: ['scope-2', false],
      started_at: [T2, false],
      finished_at: [T2, false],
      baseline_at: [T2, true],
      first_at: [T2, false],
      code: ['discord_offline', false],
    }),
  )('%s with the Discord reading: %s', (_verb, name, value, relied) => {
    const changed = { ...discord, [name]: value } as Reading;
    check({ ...base, readings: { discord: changed, emby: discord, jellyfin: discord } }, relied);
  });

  const { settings } = base;
  const slots = (id: string, count: 1 | 2 | 3) => ({
    plans: {
      ...PLANS,
      plans: PLANS.plans.map((p) => (p.id === id ? { ...p, slots: count } : p)),
    },
  });
  it.each<[string, Partial<RecordsView['settings']>, boolean]>([
    ['the number of their plan', slots('brigantine', 3), true],
    // Whether it was a decrease is `plan_smaller`.
    ['the number of the plan they had', slots('galleon', 1), false],
    ['the number of another plan', slots('sloop', 2), false],
    [
      'a required role they do not have',
      {
        plans: { ...PLANS, required_role_ids: [...PLANS.required_role_ids, role('new')] },
      },
      true,
    ],
    ['one required role less', { plans: { ...PLANS, required_role_ids: [role('tos')] } }, false],
    ['Jellyfin disconnected', { jellyfin: { ...settings.jellyfin, connected: false } }, true],
    [
      'no template',
      { jellyfin: { ...settings.jellyfin, template_id: null, chosen_template_id: null } },
      true,
    ],
    [
      'another template',
      {
        jellyfin: {
          connected: true,
          template_id: onJellyfin('j-2'),
          chosen_template_id: onJellyfin('j-2'),
        },
      },
      true,
    ],
    ['Emby disconnected', { emby: { connected: false } }, true],
    ['Discord off', { discord: { ...settings.discord, on: false } }, true],
    ['another Discord server', { discord: { on: true, server_id: 'guild-2' as DiscordId } }, true],
    ['no Discord server', { discord: { on: true, server_id: null } }, true],
    [
      'a switch',
      {
        switches: { ...settings.switches, make: { on_since: T1, ever_on: true } },
      },
      false,
    ],
  ])('follows the settings an action relies on: %s', (_case, change, relied) => {
    check({ ...base, settings: { ...settings, ...change } }, relied);
  });

  it.each<[string, Partial<AccountOn<'jellyfin'>>, boolean]>([
    ['is off', { is_on: false, off_by: null, off_at: null }, true],
    ['is missing', { missing_since: T1 }, true],
    ['has another name', { name: 'pattern' }, false],
  ])('covers whether the template can be used: it %s', (_case, change, relied) => {
    const changed = { ...template, ...change } as AccountOn<'jellyfin'>;
    // As the records show it: without `template_id` while it is off or missing.
    const usable = changed.is_on && changed.missing_since === null;
    const jellyfinSettings = {
      ...settings.jellyfin,
      template_id: usable ? settings.jellyfin.template_id : null,
    };
    const view = { ...base, settings: { ...settings, jellyfin: jellyfinSettings } };
    check({ ...view, accounts: [emby(), jellyfin(), changed] }, relied);
  });

  it('stays when the same records arrive in another order', () => {
    const second = emby({ id: embyId(11), account_id: onEmby('e-2'), slot: 2 });
    const view = {
      ...base,
      accounts: [...base.accounts, second],
      work: [work, { ...work, id: workId(31) }],
      steps: [step, { ...step, n: 2 }],
      logins: [login, { ...login, account_id: jellyfinId(29) }],
      answers: [left, { ...left, question: 'lost_plan' as const }],
    };
    const turned = {
      ...view,
      people: [me, other],
      accounts: [...view.accounts].reverse(),
      work: [...view.work].reverse(),
      steps: [...view.steps].reverse(),
      logins: [...view.logins].reverse(),
      answers: [...view.answers].reverse(),
    };
    expect(seen(turned)).toBe(seen(view));
  });

  it('stays when the keys of a stored object come in another order', () => {
    const facts = copy();
    const turned = Object.fromEntries(Object.entries(facts).reverse()) as unknown as typeof facts;
    check({ ...base, accounts: [emby(), jellyfin({ copy_facts: turned }), template] }, false);
  });

  it('stays with another person, their work, logins, answers and "not theirs"', () => {
    const theirs = { ...work, id: workId(40), person_id: personId(2) };
    check(
      {
        ...base,
        people: [me, { ...other, name: 'creek', keep: 'free' }],
        work: [work, theirs],
        steps: [step, { ...step, work_id: workId(40) }],
        logins: [login, { ...login, account_id: jellyfinId(25) }],
        answers: [left, { ...left, person_id: personId(2) }],
        not_theirs: [{ account_id: embyId(12), person_id: personId(1) }],
      },
      false,
    );
  });
});

describe('`seen` of the matching list', () => {
  const free = (id: number, name: string) =>
    accountFact(
      emby({
        id: embyId(id),
        account_id: onEmby(`e-${id}`),
        name,
        person_id: null,
        slot: null,
        linked_by: null,
      }),
    );
  const same = { account: free(11, 'river'), person_id: personId(1), slot: 1 } as const;
  const guess: Guess = {
    account: free(12, 'Brook'),
    person_id: personId(2),
    slot: 1,
    reasons: ['username_alike', 'nickname_alike'],
    newcomer_since: null,
  };
  const list: Omit<MatchesAnswer, 'seen'> = {
    same_name: [same],
    guesses: [guess],
    fits_several: [{ account: free(18, 'moor'), people: [personId(1), personId(2)] }],
    rest: [free(13, 'dell'), free(14, 'fen')],
    can_be_picked: [{ account: free(15, 'lake'), person_id: personId(3) }],
    protected_no_move: [free(16, 'root')],
  };
  const people = [
    { id: personId(1), name: 'river' },
    { id: personId(2), name: 'brook' },
    { id: personId(3), name: 'lake' },
    { id: personId(4), name: 'marsh' },
  ];
  const renamed = (id: number) => people.map((p) => (p.id === id ? { ...p, name: 'new' } : p));
  const before = seenOfMatches(list, people);

  it.each<[string, Partial<typeof list>, boolean]>([
    ['the slot of a same-name pair', { same_name: [{ ...same, slot: 2 }] }, true],
    ['the person of a same-name pair', { same_name: [{ ...same, person_id: personId(4) }] }, true],
    [
      'a same-name pair becomes a guess',
      { same_name: [], guesses: [guess, { ...same, reasons: [], newcomer_since: T1 }] },
      true,
    ],
    ['the person of a guess', { guesses: [{ ...guess, person_id: personId(4) }] }, true],
    ['the slot of a guess', { guesses: [{ ...guess, slot: 2 }] }, true],
    ['a reason of a guess', { guesses: [{ ...guess, reasons: ['username_alike'] }] }, true],
    [
      'the reasons in another order',
      { guesses: [{ ...guess, reasons: [...guess.reasons].reverse() }] },
      false,
    ],
    ['the date of a newcomer', { guesses: [{ ...guess, newcomer_since: T1 }] }, true],
    ['an account that fits several people is answered', { fits_several: [] }, true],
    [
      'whom such an account fits',
      { fits_several: [{ ...list.fits_several[0]!, people: [personId(1), personId(3)] }] },
      true,
    ],
    [
      'the people it fits in another order',
      { fits_several: [{ ...list.fits_several[0]!, people: [personId(2), personId(1)] }] },
      false,
    ],
    ['an account more in the rest', { rest: [...list.rest, free(17, 'glen')] }, true],
    ['an account less in the rest', { rest: list.rest.slice(1) }, true],
    ['the rest in another order', { rest: [...list.rest].reverse() }, false],
    [
      'who has an account that can be picked',
      { can_be_picked: [{ ...list.can_be_picked[0]!, person_id: null }] },
      true,
    ],
    ['an account that can be picked is gone', { can_be_picked: [] }, true],
    ['the accounts that cannot be moved', { protected_no_move: [] }, false],
  ])('%s', (_case, change, relied) => {
    const after = seenOfMatches({ ...list, ...change }, people);
    (relied ? expect(after).not : expect(after)).toBe(before);
  });

  it('changes when an account that can be picked moves between two people of the list', () => {
    const [picked] = list.can_be_picked;
    const of = (id: 1 | 2) =>
      seenOfMatches({ ...list, can_be_picked: [{ ...picked!, person_id: personId(id) }] }, people);
    expect(of(1)).not.toBe(of(2));
  });

  const fields = rows<AccountFact>({
    id: [embyId(19), true],
    server: ['jellyfin', true],
    name: ['other', true],
    slot: [3, true],
    is_on: [false, true],
    off: ['somebody_else', true],
    off_since: [T1, false],
    protected: [true, true],
    missing_since: [T1, true],
    set_up: [false, true],
  });
  it.each(fields)('%s with an account in any of the four lists: %s', (_, name, value, relied) => {
    const change = (account: AccountFact) => ({ ...account, [name]: value }) as AccountFact;
    const changed: Partial<typeof list>[] = [
      { same_name: [{ ...same, account: change(same.account) }] },
      { guesses: [{ ...guess, account: change(guess.account) }] },
      { rest: [change(list.rest[0]!), list.rest[1]!] },
      {
        can_be_picked: [
          { ...list.can_be_picked[0]!, account: change(list.can_be_picked[0]!.account) },
        ],
      },
    ];
    for (const part of changed) {
      const after = seenOfMatches({ ...list, ...part }, people);
      (relied ? expect(after).not : expect(after)).toBe(before);
    }
  });

  it.each([
    ['of a same-name pair', 1, true],
    ['of a guess', 2, true],
    ['who has an account that can be picked', 3, true],
    ['who is not in the list', 4, false],
  ] as const)('follows the name of a person %s', (_case, id, relied) => {
    const after = seenOfMatches(list, renamed(id));
    (relied ? expect(after).not : expect(after)).toBe(before);
  });

  it('stays when somebody joins and when the people come in another order', () => {
    const more = [{ id: personId(5), name: 'delta' }, ...people].reverse();
    expect(seenOfMatches(list, more)).toBe(before);
  });
});

describe('`seen` of a row of settings', () => {
  const secret = (value: string) => value as Secret;
  const values: Pick<SettingValues, SeenSetting> = {
    jellyfin: {
      state: 'connected',
      url: 'http://jellyfin.test',
      key: secret('invented-key-1'),
      server_id: 'jellyfin-server' as ServerId<'jellyfin'>,
      key_name: 'Jellyport',
      public_url: null,
      template_id: null,
    },
    emby: {
      state: 'connected',
      url: 'http://emby.test',
      key: secret('invented-key-2'),
      server_id: 'emby-server' as ServerId<'emby'>,
    },
    discord: {
      on: true,
      token: secret('invented-token'),
      application_id: 'app' as DiscordId,
      server_id: 'guild' as DiscordId,
    },
    plans: PLANS,
    switches: {
      make: { on_since: null, ever_on: false },
      turn_off: { on_since: null, ever_on: false },
    },
    backups: {
      jellyfin: { hour: 3, minute: 0 },
      emby_history: { hour: 5, minute: 0 },
      keep: 7,
    },
  };
  const names = Object.keys(values) as SeenSetting[];
  const seen = (name: SeenSetting, value: object = values[name]) =>
    seenOfSetting(name, value as SettingValues[SeenSetting]);

  it.each(
    names.flatMap((name) => Object.keys(values[name]).map((field) => [name, field] as const)),
  )('%s changes with its %s, a saved key included', (name, field) => {
    expect(seen(name, { ...values[name], [field]: 'another value' })).not.toBe(seen(name));
  });

  it.each(names)('%s stays when the same values are saved again', (name) => {
    const turned = Object.fromEntries(Object.entries(structuredClone(values[name])).reverse());
    expect(seen(name, turned)).toBe(seen(name));
  });

  it('is of one row: the same values in another row have another one', () => {
    expect(seen('jellyfin', values.emby)).not.toBe(seen('emby'));
    expect(new Set(names.map((name) => seen(name))).size).toBe(names.length);
  });
});

describe('`seen` of the state', () => {
  const state = {
    people: [],
    needs: [],
    work: [],
    services: {
      discord: { connected: true, last_read_at: T0, refusal: null },
      emby: { connected: true, last_read_at: T0, refusal: null },
      jellyfin: { connected: true, last_read_at: T0, refusal: null },
    },
    backups: { helper: true, folder: true } as BackupStatus,
  } satisfies Parameters<typeof seenOfState>[0];
  const before = seenOfState(state);

  it.each<[string, object]>([
    ['a person', { people: [{ id: 1 }] }],
    ['a question', { needs: [{ code: 'whose_account' }] }],
    ['work', { work: [{ id: 1 }] }],
    ['a service', { services: { ...state.services, emby: { connected: false } } }],
    ['the backups', { backups: { helper: false, folder: true } }],
  ])('changes with %s', (_case, change) => {
    expect(seenOfState({ ...state, ...change })).not.toBe(before);
  });

  it('changes with what free access would turn on in `lost_plan`', () => {
    const lost = (free_turns_on: readonly AccountFact[]): Need => ({
      code: 'lost_plan',
      about: { kind: 'person', person_id: personId(1) },
      facts: { why: 'late', accounts: [], free_turns_on, plan_was: null, plan: null },
      answers: ['give_free', 'turn_off', 'leave'],
    });
    const seen = [[], [accountFact(jellyfin())]].map((list) =>
      seenOfState({ ...state, needs: [lost(list)] }),
    );
    expect(seen[0]).not.toBe(seen[1]);
  });

  it('stays when nothing it answers changed, also when given its own earlier answer', () => {
    const answer = { unchanged: false, seen: before, ...structuredClone(state) };
    expect(seenOfState(answer)).toBe(before);
  });
});
