import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { MediaAPI } from '../server/media.js';
import type { PathMapping } from '../server/matching.js';
import { LINKED_BY, SAVED_STATE_NAMES } from '../server/contracts.js';
import type {
  Account,
  AccountList,
  AccountOutcome,
  CreatedWork,
  Delivery,
  Discord,
  Encrypted,
  KeptLogin,
  LeftAnswer,
  Login,
  LoginSettled,
  MakeDiscord,
  MakeOutcome,
  MediaGate,
  NameFree,
  NewHistoryLine,
  NewWork,
  NightlyInputs,
  NotTheirs,
  Occasion,
  OpenRecords,
  Outcome,
  Person,
  PlannedSwitch,
  PlannedTemplate,
  Reading,
  Records,
  RecordsChange,
  SettingValues,
  Step,
  StepKey,
  StepOf,
  StepRef,
  Target,
  Transfer,
  TransferClient,
  TransferRequest,
  TransferResult,
  Work,
  WorkAsked,
  WorkEnd,
} from '../server/contracts.js';
import { refuse } from '../server/refuse.js';
import {
  ACTION_ROUTES,
  KEEP,
  LOGIN_STATES,
  MEDIA_SERVERS,
  OFF_BY,
  QUESTION_ANSWERS,
  ROUTES,
  SEEN_ROUTES,
  SERVICES,
  SETTING_NAMES,
  STEP_ACTIONS,
  STEP_STATES,
  SWITCH_CHANGED_BECAUSE,
  TURN_OFF_BECAUSE,
  WAITS_FOR,
  WHY_OFF,
  WORK_KINDS,
  WORK_STATES,
} from '../server/http/answers.js';
import type {
  AccountFact,
  AccountId,
  CodeFacts,
  CopyEnd,
  CopyFacts,
  DiscordId,
  FolderPair,
  HistoryFacts,
  HistoryLine,
  LoginShown,
  Pair,
  PlainText,
  Refusal,
  Route,
  RouteAnswers,
  RouteBodies,
  RouteQueries,
  Secret,
  SeenRoute,
  ServerId,
  ServiceStatus,
  SettingsAnswer,
  SetupAnswer,
  StepAction,
  Time,
} from '../server/http/answers.js';
import {
  ANSWER_CODES,
  BY_HAND_CODES,
  CODE_GROUPS,
  FILE_REASON_CODES,
  GUESS_CODES,
  HISTORY_CODES,
  JELLYFIN_REASON_CODES,
  LOST_PLAN_CODES,
  NEXT_CODES,
  NOTICE_CODES,
  QUESTION_CODES,
  ROUTE_CODES,
  SHARED_CODES,
  START_FAILURE_CODES,
  WORK_CODES,
  type HistoryCode,
  type RefusalCode,
  type RouteCode,
} from '../server/http/codes.js';

const ALL_CODES: readonly string[] = Object.values(CODE_GROUPS).flat();
const sorted = (values: Iterable<string>) => [...new Set(values)].sort();
const REPOSITORY = fileURLToPath(new URL('..', import.meta.url));

/** The design is not on the branch: it lies in the checkout that this worktree belongs to. */
function findDesign(): string | null {
  for (let folder = resolve(REPOSITORY); ; folder = dirname(folder)) {
    const path = join(folder, 'docs/rewrite/design/04-architecture.md');
    if (existsSync(path)) return path;
    if (folder === dirname(folder)) return null;
  }
}
const DESIGN = process.env.JELLYPORT_DESIGN_DOC || findDesign();

type KeysOf<T> = T extends unknown ? keyof T : never;
type ValueOf<T, K> = T extends unknown ? (K extends keyof T ? T[K] : never) : never;
type Without<T, K extends PropertyKey> =
  T extends Record<K, unknown> ? never : 'missing in a state';
/** Every column of a row type, and whether it may be null. Each state must have every column. */
type Columns<T> = {
  [K in KeysOf<T>]: [Without<T, K>] extends [never]
    ? null extends ValueOf<T, K>
      ? 'or null'
      : 'always'
    : 'missing in a state';
};
/** `true` if a `Secret` is anywhere inside. */
type HoldsSecret<T> = T extends Secret
  ? true
  : T extends string | number | boolean | null | undefined
    ? never
    : T extends readonly (infer E)[]
      ? HoldsSecret<E>
      : { [K in keyof T]-?: HoldsSecret<T[K]> }[keyof T];

/** For its type only: `typeof change.settleStep<'copy'>` is `settleStep` with its action named. */
declare const change: RecordsChange;

/**
 * The columns of each table. The types refuse a missing, extra or wrong entry, and the design check
 * below compares the same list with decision C. `settings` and `saved_state` hold one encrypted
 * value for each name, so they have no row type.
 */
const COLUMNS: {
  settings: Columns<{ name: string; encrypted: Encrypted<unknown> }>;
  people: Columns<Person>;
  accounts: Columns<Account>;
  not_theirs: Columns<NotTheirs>;
  answers: Columns<LeftAnswer>;
  readings: Columns<Reading>;
  work: Columns<Work>;
  steps: Columns<Step & { encrypted: Encrypted<Login> | null }>;
  logins: Columns<KeptLogin & { encrypted: Encrypted<Login> }>;
  history: Columns<HistoryLine>;
  saved_state: Columns<{ name: string; encrypted: Encrypted<unknown> }>;
} = {
  settings: { name: 'always', encrypted: 'always' },
  people: {
    id: 'always',
    discord_id: 'or null',
    name: 'always',
    nickname: 'or null',
    display_name: 'or null',
    joined_at: 'or null',
    name_changed_at: 'or null',
    in_server: 'always',
    roles: 'always',
    keep: 'always',
    plan: 'or null',
    plan_was: 'or null',
    plan_smaller: 'always',
    plan_smaller_accounts: 'or null',
    plan_changed_at: 'or null',
    qualifies: 'always',
    qualifies_changed_at: 'or null',
    ever_qualified: 'always',
    created_at: 'always',
    request_id: 'or null',
  },
  accounts: {
    id: 'always',
    server: 'always',
    server_id: 'always',
    account_id: 'always',
    name: 'always',
    person_id: 'or null',
    slot: 'or null',
    linked_by: 'or null',
    set_up_at: 'or null',
    is_on: 'always',
    off_by: 'or null',
    off_at: 'or null',
    protected: 'always',
    last_seen_at: 'always',
    missing_since: 'or null',
    copied_from: 'or null',
    copied_at: 'or null',
    copy_facts: 'or null',
  },
  not_theirs: { account_id: 'always', person_id: 'always' },
  answers: { person_id: 'always', question: 'always', fact: 'always', at: 'always' },
  readings: {
    service: 'always',
    scope: 'or null',
    started_at: 'or null',
    finished_at: 'or null',
    baseline_at: 'or null',
    first_at: 'or null',
    code: 'or null',
  },
  work: {
    id: 'always',
    request_id: 'always',
    person_id: 'always',
    kind: 'always',
    by: 'always',
    occasion: 'or null',
    state: 'always',
    waits_for: 'or null',
    code: 'or null',
    facts: 'always',
    created_at: 'always',
    finished_at: 'or null',
  },
  steps: {
    work_id: 'always',
    n: 'always',
    attempt: 'always',
    action: 'always',
    target: 'or null',
    state: 'always',
    code: 'or null',
    facts: 'always',
    encrypted: 'or null',
    sent_at: 'or null',
    settled_at: 'or null',
  },
  logins: { account_id: 'always', encrypted: 'always', state: 'always', changed_at: 'always' },
  history: { id: 'always', at: 'always', person_id: 'or null', code: 'always', facts: 'always' },
  saved_state: { name: 'always', encrypted: 'always' },
};

/** What stands after the `?` of a route. */
const QUERIES: { [R in keyof RouteQueries]: Record<keyof RouteQueries[R], true> } = {
  'GET /api/state': { seen: true },
  'GET /api/history': { before: true, person: true, find: true },
};

describe('codes', () => {
  it('has no code in two groups or twice in one', () => {
    expect(ALL_CODES.filter((code, index) => ALL_CODES.indexOf(code) !== index)).toEqual([]);
  });

  it('spells every code in lower case with underscores', () => {
    expect(ALL_CODES.filter((code) => !/^[a-z]+(_[a-z]+)*$/.test(code))).toEqual([]);
  });

  it('gives every question its possible answers, and every answer a question', () => {
    expect(sorted(Object.keys(QUESTION_ANSWERS))).toEqual(sorted(QUESTION_CODES));
    for (const answers of Object.values(QUESTION_ANSWERS)) {
      expect(answers.length).toBeGreaterThan(0);
      expect(new Set(answers).size).toBe(answers.length);
    }
    const used = Object.values(QUESTION_ANSWERS).flat() as string[];
    expect(ANSWER_CODES.filter((code) => !used.includes(code))).toEqual([]);
  });

  it('names an existing route for every next and by_hand code', () => {
    expect(sorted(Object.keys(ACTION_ROUTES))).toEqual(sorted([...NEXT_CODES, ...BY_HAND_CODES]));
    const routes: readonly string[] = ROUTES;
    expect(Object.values(ACTION_ROUTES).filter((route) => !routes.includes(route))).toEqual([]);
    expect(new Set(ROUTES).size).toBe(ROUTES.length);
  });
});

/** Checked by the typecheck; at run time these only show that the lists are as in the design. */
describe('shapes', () => {
  it('has the state lists of the design, equal to the types of the columns', () => {
    expect(WORK_STATES).toEqual(['held', 'waiting', 'running', 'checking', 'done', 'stopped']);
    expect(STEP_STATES).toEqual(['waiting', 'sent', 'done', 'refused', 'unknown', 'not_done']);
    expect(LOGIN_STATES).toEqual(['held', 'sending', 'refused', 'unknown']);
    expect(OFF_BY).toEqual(['owner', 'plan', 'emby_ended']);
    expect(LINKED_BY).toEqual(['owner', 'made']);
    expect(KEEP).toEqual(['plan', 'free']);
    expect(SAVED_STATE_NAMES).toEqual(['emby_history', 'jellyfin_backup']);

    expectTypeOf<(typeof WORK_STATES)[number]>().toEqualTypeOf<Work['state']>();
    expectTypeOf<(typeof WORK_KINDS)[number]>().toEqualTypeOf<keyof WorkAsked>();
    expectTypeOf<(typeof WAITS_FOR)[number]>().toEqualTypeOf<NonNullable<Work['waits_for']>>();
    expectTypeOf<(typeof STEP_ACTIONS)[number]>().toEqualTypeOf<StepRef['action']>();
    expectTypeOf<(typeof STEP_STATES)[number]>().toEqualTypeOf<
      StepOf<'copy'>['state'] | 'waiting'
    >();
    expectTypeOf<(typeof OFF_BY)[number]>().toEqualTypeOf<NonNullable<Account['off_by']>>();
    expectTypeOf<(typeof LINKED_BY)[number]>().toEqualTypeOf<NonNullable<Account['linked_by']>>();
    expectTypeOf<(typeof SETTING_NAMES)[number]>().toEqualTypeOf<keyof SettingValues>();
    expectTypeOf<(typeof SERVICES)[number]>().toEqualTypeOf<'discord' | 'emby' | 'jellyfin'>();
  });

  it('covers every code, history line and route', () => {
    expectTypeOf<keyof HistoryFacts>().toEqualTypeOf<HistoryCode>();
    expectTypeOf<Exclude<keyof CodeFacts, RefusalCode>>().toBeNever();
    expectTypeOf<keyof RouteAnswers>().toEqualTypeOf<Route>();
    expectTypeOf<Exclude<keyof RouteBodies, Route>>().toBeNever();
  });

  it('carries `seen` exactly on the listed routes', () => {
    type Keys<T> = T extends unknown ? keyof T : never;
    type WithSeen = {
      [R in keyof RouteBodies]: 'seen' extends Keys<RouteBodies[R]> ? R : never;
    }[keyof RouteBodies];
    // A group has one `seen` for each person in its list.
    expectTypeOf<WithSeen | 'POST /api/group'>().toEqualTypeOf<SeenRoute>();
    expectTypeOf<RouteBodies['POST /api/group']['people'][number]>().toHaveProperty('seen');
    expectTypeOf<RouteBodies[Exclude<SeenRoute, 'POST /api/group'>]>().toExtend<{
      readonly seen: PlainText;
    }>();
    expect(new Set(SEEN_ROUTES).size).toBe(SEEN_ROUTES.length);
    // Everything under an ID that is there, the matching list or the settings, except the lookup.
    expect(sorted(SEEN_ROUTES)).toEqual(
      sorted(
        ROUTES.filter(
          (route) =>
            !route.startsWith('GET ') &&
            /:id|\/matches\/|\/settings\/|\/group$/.test(route) &&
            route !== 'POST /api/settings/discord/look',
        ),
      ),
    );
  });

  it('says why a result is not what was sent', () => {
    type CodeOf<O, S> = Extract<O, { state: S }> extends { refusal: { code: infer C } } ? C : never;
    expectTypeOf<CodeOf<AccountOutcome, 'not_done'>>().toEqualTypeOf<'no_effect' | 'changed'>();
    expectTypeOf<CodeOf<MakeOutcome, 'not_done'>>().toEqualTypeOf<'no_effect' | 'name_appeared'>();
    expectTypeOf<CodeOf<Delivery, 'refused'>>().toEqualTypeOf<'message_refused'>();
    expectTypeOf<Extract<Delivery, { state: 'not_done' }>['refusal']>().toBeNever();
  });

  it('lets transfer hand its narrow client to the carried write loop without a cast', () => {
    // The first parameters of `migrateItemState` and `prepareMigrationCapabilities`.
    expectTypeOf<TransferClient>().toExtend<
      Pick<MediaAPI, 'updateUserData' | 'migrationCapabilities'>
    >();
    expectTypeOf<TransferClient>().toExtend<Pick<MediaAPI, 'migrationCapabilities'>>();
    // The whole client stays out of reach.
    expectTypeOf<TransferClient>().not.toExtend<Pick<MediaAPI, 'users'>>();
    // The interface's own folder pair is the one that matching takes, and the reverse.
    expectTypeOf<FolderPair>().toExtend<PathMapping>();
    expectTypeOf<PathMapping>().toExtend<FolderPair>();
  });

  it('has the lists of reasons that are not codes, for the words', () => {
    expect(WHY_OFF).toEqual([...OFF_BY, 'somebody_else']);
    expectTypeOf<(typeof WHY_OFF)[number]>().toEqualTypeOf<NonNullable<AccountFact['off']>>();
    expect(TURN_OFF_BECAUSE).toEqual(['owner', 'plan', 'free_ended']);
    expectTypeOf<(typeof TURN_OFF_BECAUSE)[number]>().toEqualTypeOf<
      WorkAsked['turn_off']['because']
    >();
    expect(SWITCH_CHANGED_BECAUSE).toEqual([
      'owner',
      'discord_changed',
      'emby_disconnected',
      'jellyfin_disconnected',
    ]);
    expectTypeOf<(typeof SWITCH_CHANGED_BECAUSE)[number]>().toEqualTypeOf<
      HistoryFacts['switch_changed']['because']
    >();
  });

  it('never settles an unknown result as "not sent"', () => {
    type StateOf<P> =
      P extends Promise<infer O>
        ? O extends { outcome: { state: infer S } } | { state: infer S }
          ? S
          : never
        : never;
    type Of<K extends keyof MediaGate> = StateOf<ReturnType<MediaGate[K]>>;
    type Settling = 'done' | 'not_done' | 'unknown';
    expectTypeOf<Of<'settleMake'>>().toEqualTypeOf<Settling>();
    expectTypeOf<Of<'settleTemplate'>>().toEqualTypeOf<Settling>();
    expectTypeOf<Of<'settleSwitch'>>().toEqualTypeOf<Settling>();
    type Copied = Awaited<ReturnType<Transfer['settle']>>;
    expectTypeOf<Extract<Copied, { ok: true }>['value']['state']>().toEqualTypeOf<'ended'>();
    // The history or client of another account: refused, and that is no answer about the copy.
    expectTypeOf<Extract<Copied, { ok: false }>['refusal']>().toEqualTypeOf<Refusal<'changed'>>();
    expectTypeOf<Of<'makeAccount'>>().toEqualTypeOf<Settling | 'refused' | 'not_sent'>();
    type SettledAs<A extends StepAction> = Parameters<typeof change.settleStep<A>>[1] extends {
      state: infer S;
    }
      ? S
      : never;
    expectTypeOf<SettledAs<'copy'>>().toEqualTypeOf<Settling | 'refused'>();
    // Only an account can already be on or off as wanted. Anything else was sent, or is not done.
    expectTypeOf<SettledAs<'make_account'>>().toEqualTypeOf<Settling | 'refused'>();
    expectTypeOf<SettledAs<'turn_on'>>().toEqualTypeOf<Settling | 'refused' | 'already'>();
    expectTypeOf<SettledAs<'turn_off'>>().toEqualTypeOf<Settling | 'refused' | 'already'>();
  });

  it('lets a maker say what it knows, and only that', () => {
    // The gate knows the slot of a make from the step, and no pair of our IDs.
    expectTypeOf<StepRef<'make_account'>['target']>().toHaveProperty('slot');
    expectTypeOf<null>().toExtend<CodeFacts['marks_not_safe']['pair']>();
    expectTypeOf<null>().toExtend<CodeFacts['jellyfin_not_ready']['pair']>();
    // A move asks it before the first step, so without one.
    type Safe = Awaited<ReturnType<MediaGate['marksSafe']>>;
    expectTypeOf<Parameters<MediaGate['marksSafe']>>().toEqualTypeOf<[]>();
    expectTypeOf<'marks_not_safe'>().toExtend<Extract<Safe, { ok: false }>['refusal']['code']>();
    // A copy step names both sides, so transfer can compare them with what it was given.
    expectTypeOf<TransferRequest['step']['target']['from']>().toEqualTypeOf<Target<'emby'>>();
    expectTypeOf<TransferRequest['step']['target']['to']>().toEqualTypeOf<Target<'jellyfin'>>();
    expectTypeOf<CopyEnd>().toEqualTypeOf<
      | 'clean'
      | 'copy_incomplete'
      | 'nothing_copied'
      | 'marks_not_safe'
      | 'library_changed'
      | 'stopped_by_owner'
      | 'result_unknown'
      | 'changed'
    >();
    // Automation takes the occasion from the record, without a cast.
    expectTypeOf<Person['qualifies_changed_at']>().toEqualTypeOf<Occasion | null>();
    expectTypeOf<Person['plan_changed_at']>().toEqualTypeOf<Occasion | null>();
  });

  it('gives a refused message a state that no later pass sends', () => {
    type NeverSent<A extends 'send_login' | 'send_emby_off' | 'turn_off'> = Extract<
      StepOf<A>,
      { state: 'not_done'; sent_at: null }
    >;
    expectTypeOf<'not_a_member'>().toExtend<NeverSent<'send_login'>['code']>();
    expectTypeOf<'not_a_member'>().toExtend<NeverSent<'send_emby_off'>['code']>();
    expectTypeOf<NeverSent<'turn_off'>>().toBeNever();
    // The history can say so too, with every such code.
    type Told = Extract<HistoryFacts['login_not_sent'], { state: 'not_done' }>;
    expectTypeOf<Told['code']>().toEqualTypeOf<NeverSent<'send_login'>['code']>();
  });

  it('takes the person and slot of a made account from its step, and names no other', () => {
    expectTypeOf<Parameters<RecordsChange['adoptMadeAccount']>>().toEqualTypeOf<
      [step: StepKey, made: Target<'jellyfin'>]
    >();
  });

  it('lets creating work be refused in an observe-only start, without any work', () => {
    type Refused = Extract<CreatedWork, { how: 'observe_only' }>;
    expectTypeOf<Refused>().toEqualTypeOf<{ readonly how: 'observe_only' }>();
    expectTypeOf<Refused['how']>().toExtend<RouteCode>();
  });

  it('does not let a write out without its proof', () => {
    const wrong = (
      key: StepKey,
      gate: MediaGate,
      discord: Discord,
      jellyfin: Target<'jellyfin'>,
      emby: Target<'emby'>,
      off: StepRef<'turn_off'>,
      copy: StepRef<'copy'>,
      send: StepRef<'send_login'>,
      free: NameFree,
      planned: PlannedSwitch,
      login: Login,
      make: StepRef<'make_account'>,
      template: StepRef<'apply_template'>,
      layout: PlannedTemplate,
      told: StepRef<'send_emby_off'>,
    ) => {
      const { name, server_id, read_at, known } = free;
      // The way it is meant: the committed step itself, also where one of two actions will do.
      void gate.switchAccount(off, planned);
      // @ts-expect-error Nobody can make a committed step but `markSent`.
      const step: StepRef<'turn_off'> = { ...key, action: 'turn_off', target: jellyfin };
      // @ts-expect-error A free name needs the reading that proves it.
      const proofless: NameFree = { name, server_id, read_at, known };
      const uncommitted = { ...key, action: 'turn_off', target: jellyfin } as const;
      // @ts-expect-error A write needs a committed step.
      void gate.switchAccount(uncommitted, planned);
      // @ts-expect-error A write goes to the target of its step; no other can be named.
      void gate.switchAccount(off, emby, planned);
      // @ts-expect-error The same for a copy.
      void gate.openTransfer(copy, jellyfin, false);
      // @ts-expect-error The same for a message.
      void discord.sendLogin(send, send.target, login, null);
      // @ts-expect-error The same for the other message.
      void discord.sendEmbyOff(told, told.target, null);
      // @ts-expect-error The same for a template.
      void gate.applyTemplate(template, jellyfin, layout);
      // @ts-expect-error A copy of a committed step with another target was never committed.
      void gate.switchAccount({ ...off, target: emby }, planned);
      // @ts-expect-error Nor one with another attempt, the likely slip in "Try again".
      void gate.switchAccount({ ...off, attempt: off.attempt + 1 }, planned);
      // @ts-expect-error Nor one with the key of another step.
      void gate.switchAccount({ ...off, ...key }, planned);
      // @ts-expect-error Another name was not read as free.
      void gate.makeAccount(make, { ...free, name: login.name }, login);
      return [step, proofless];
    };
    expect(wrong).toBeTypeOf('function');
  });

  it('does not let a write be lost, repeated or made by automation', () => {
    const wrong = (
      records: Records,
      change: RecordsChange,
      key: StepKey,
      unknown: Extract<StepOf<'turn_off'>, { state: 'unknown' }>,
      out: AccountOutcome,
      copied: TransferResult,
      settled: Awaited<ReturnType<Transfer['settle']>>,
      off: StepRef<'turn_off'>,
      copying: StepRef<'copy'>,
      made: Target<'jellyfin'>,
      not_sent: Extract<AccountOutcome, { state: 'not_sent' }>,
      send: StepRef<'send_login'>,
      occasion: Occasion,
      jellyfin: AccountId<'jellyfin'>,
      emby: AccountId<'emby'>,
      person: Person,
      at: Time,
    ) => {
      // @ts-expect-error After the first `await` it would write outside the transaction.
      void records.change(async (all) => all.setKeep(person.id, 'free'));
      // @ts-expect-error A result is never "not sent": that would allow a second send.
      change.settleStep<'turn_off'>(key, not_sent);
      // @ts-expect-error A stored step has no committed reference, so it cannot be put back.
      change.putBack(unknown, not_sent);
      // @ts-expect-error Without the answer that says so, nothing is known to be unsent.
      change.putBack(off);
      if (out.state === 'not_sent') change.putBack(off, out);
      // @ts-expect-error A lost answer may have done its work: a second send would repeat it.
      if (out.state === 'unknown') change.putBack(off, out);
      // @ts-expect-error A step that is done stays done.
      if (out.state === 'done') change.putBack(off, out);
      if (copied.state === 'nothing_sent') change.putBack(copying, copied);
      // @ts-expect-error A copy that wrote something is settled, not repeated.
      if (copied.state === 'ended') change.putBack(copying, copied);
      // @ts-expect-error A refused settling proves nothing about what the copy sent.
      if (!settled.ok) change.putBack(copying, settled);
      change.settleStep<'turn_off'>(key, { state: 'already', target: made });
      // @ts-expect-error A template that was not sent is not done.
      change.settleStep<'apply_template'>(key, { state: 'already', target: made });
      // @ts-expect-error Nor is a step whose action nobody named.
      change.settleStep(key, { state: 'already', target: made });
      // @ts-expect-error A sent message is not a delivered one: Discord's answer is missing.
      change.deleteLogin(jellyfin, { how: 'delivered', step: send });
      const base = { person_id: person.id, by: 'automatic', occasion, held: false } as const;
      const pairs = [{ emby, jellyfin }];
      const make: NewWork = { ...base, kind: 'make', asked: { accounts: [] } };
      // @ts-expect-error Ending Emby is never automatic.
      const end: NewWork = { ...base, kind: 'end_emby', asked: { pairs } };
      // @ts-expect-error Copying is never automatic.
      const copy: NewWork = { ...base, kind: 'copy', asked: { pairs } };
      // @ts-expect-error Turning on is never automatic.
      const on: NewWork = { ...base, kind: 'turn_on', asked: { accounts: [jellyfin] } };
      // @ts-expect-error A plain time is not an occasion.
      const moment: Occasion = at;
      return [make, end, copy, on, moment];
    };
    expect(wrong).toBeTypeOf('function');
  });

  it('does not let a secret or a foreign ID slip in', () => {
    const wrong = (
      change: RecordsChange,
      key: StepKey,
      login: Login,
      emby: SettingValues['emby'],
      token: SettingValues['discord'],
      answer: SettingsAnswer,
      stored: NonNullable<Extract<Account, { server: 'jellyfin' }>['copy_facts']>,
      person: Person,
      server: ServerId<'emby'>,
      jellyfin: SettingValues['jellyfin'],
      session: SetupAnswer['session'],
      sealed: Encrypted<Login>,
    ) => {
      // @ts-expect-error A login passed on whole would store its password.
      change.addHistory({ person_id: person.id, code: 'person_added', facts: login });
      const facts = { item: 0, absent_at: null, ...login };
      // @ts-expect-error The same in the facts of a step.
      change.addStep(key, 'make_account', facts);
      // @ts-expect-error Spreading the saved connection would answer its key.
      const connection: SettingsAnswer['emby'] = { ...answer.emby, ...emby };
      // @ts-expect-error The same for the bot token.
      const discord: SettingsAnswer['discord'] = { ...answer.discord, ...token };
      // @ts-expect-error The same for Jellyfin.
      const saved: SettingsAnswer['jellyfin'] = { ...answer.jellyfin, ...jellyfin };
      // @ts-expect-error The setup answer goes out before anybody has signed in.
      const setup: SetupAnswer = { ...jellyfin, session, templates: [] };
      const row = { item: 0, absent_at: null, encrypted: sealed };
      // @ts-expect-error A stored row passed on whole would take its encrypted column along.
      change.addStep(key, 'make_account', row);
      // @ts-expect-error The Emby server's own IDs stay out of the interface.
      const shown: CopyFacts = stored;
      // @ts-expect-error A name is not a Discord ID.
      const by_name: DiscordId = person.name;
      // @ts-expect-error Nor is the ID of a media server.
      const by_server: DiscordId = server;
      return [connection, discord, saved, setup, shown, by_name, by_server];
    };
    expect(wrong).toBeTypeOf('function');
  });

  it('has a secret in one answer only, and in no column of JSON', () => {
    type Shown = 'POST /api/people/:id/login/show';
    expectTypeOf<HoldsSecret<RouteAnswers[Shown]>>().toEqualTypeOf<true>();
    expectTypeOf<HoldsSecret<RouteAnswers[Exclude<Route, Shown>]>>().toBeNever();
    expectTypeOf<HoldsSecret<CodeFacts[keyof CodeFacts]>>().toBeNever();
    expectTypeOf<HoldsSecret<HistoryFacts[HistoryCode]>>().toBeNever();
    expectTypeOf<HoldsSecret<(Work | Step)['facts']>>().toBeNever();
    expectTypeOf<HoldsSecret<Step['target']>>().toBeNever();
  });

  it('compares a copy with its recorded step, also when it is only settled', () => {
    const wrong = (transfer: Transfer, request: TransferRequest) => {
      const { history, items, folders, stop, client } = request;
      // @ts-expect-error Without the recorded pair, another account's history would pass as clean.
      void transfer.settle({ history, items, folders, stop, client });
      void transfer.settle({ history, items, folders, stop, client, target: request.step.target });
    };
    expect(wrong).toBeTypeOf('function');
  });

  it('does not let an observe-only start be forgotten', () => {
    const wrong = (
      open: OpenRecords,
      make: MakeDiscord,
      inputs: Omit<NightlyInputs<'emby', null>, 'observe_only'>,
    ) => {
      // @ts-expect-error The records have to be told: creating work refuses then.
      void open({ data_dir: '/nowhere' });
      // @ts-expect-error Discord has to be told: it clears the old command by itself.
      void make({});
      // @ts-expect-error The backup classes have to be told: they work by the clock.
      const nightly: NightlyInputs<'emby', null> = inputs;
      return nightly;
    };
    expect(wrong).toBeTypeOf('function');
  });

  it('does not let wrong states be written', () => {
    const wrong = (
      secret: Secret,
      login: Login,
      emby: AccountId<'emby'>,
      jellyfin: AccountId<'jellyfin'>,
      records: RecordsChange,
      gate: MediaGate,
      step: StepRef<'make_account'>,
      request: TransferRequest,
    ) => {
      const plain: PlainText = 'text';
      // @ts-expect-error A secret is not plain text.
      const stored: PlainText = secret;
      const line: NewHistoryLine = {
        person_id: null,
        code: 'person_added',
        // @ts-expect-error A password has no place in a history line.
        facts: { name: login.password },
      };
      // @ts-expect-error The two sides of a copy cannot be swapped.
      const swapped: Pair = { emby: jellyfin, jellyfin: emby };
      // @ts-expect-error A copy names both accounts.
      const half: Pair = { emby };
      // @ts-expect-error Showing a login is no reason to delete it.
      const shown: LoginSettled = { how: 'shown' };
      // @ts-expect-error A login that was shown is still kept.
      const gone: LoginShown['still_kept'] = false;
      // @ts-expect-error An account that is on has no reason for being off.
      records.setAccountOn(jellyfin, { is_on: true, off_by: 'plan', off_at: null });
      // @ts-expect-error Making an account needs the proof that the name is free.
      void gate.makeAccount(step, { name: plain }, login);
      // @ts-expect-error A turn-off cannot use the committed step of a make.
      void gate.switchAccount(step, { before: plain, after: plain });
      // @ts-expect-error A copy may only set marks, never clear them.
      void request.client.updateUserData('', '', { Played: false });
      // @ts-expect-error Automation makes held work, the owner never does.
      const held: Pick<Work & { by: 'owner' }, 'state'> = { state: 'held' };
      const ended: WorkEnd = { state: 'done', code: 'changed' };
      const wayOut: RouteBodies['POST /api/people/:id/turn-off'] = {
        ...({} as RouteBodies['POST /api/people/:id/turn-off']),
        // @ts-expect-error The server works out who turned it off; the browser does not say it.
        because: 'owner',
      };
      const asking: RouteBodies['POST /api/people/:id/turn-off'] = {
        ...({} as RouteBodies['POST /api/people/:id/turn-off']),
        // @ts-expect-error Nor does it name the question it answers.
        question: 'lost_plan',
      };
      type NotSetUp = Extract<ServiceStatus, { connected: false }>;
      // @ts-expect-error A service that is not set up cannot have failed to answer.
      const status: NotSetUp['refusal'] = { code: 'unexpected', facts: {} };
      const switched: AccountOutcome = {
        state: 'not_done',
        // @ts-expect-error A switch that ended as `changed` says what the on/off field is now.
        refusal: { code: 'changed', facts: { seen: null, account: null, is_on: null } },
      };
      const facts = { seen: null, account: null, is_on: false };
      const by_hand: AccountOutcome = { state: 'not_done', refusal: { code: 'changed', facts } };
      // @ts-expect-error `refuse` does not fit here, because elsewhere `is_on` may be null.
      const built: AccountOutcome = { state: 'not_done', refusal: refuse('changed', facts) };
      const list = {} as AccountList<'emby'>;
      // @ts-expect-error A list that is not whole has no accounts to conclude from.
      void list.accounts;
      const result = {} as Extract<TransferResult, { state: 'ended'; end: 'clean' }>;
      // @ts-expect-error Work that is refused has a code.
      const refused: Outcome = { state: 'refused' };
      return [
        stored,
        line,
        swapped,
        half,
        shown,
        gone,
        held,
        ended,
        wayOut,
        asking,
        status,
        switched,
        by_hand,
        built,
        result,
        refused,
      ];
    };
    expect(wrong).toBeTypeOf('function');
  });
});

describe('refuse', () => {
  it('puts a code and its facts together as a route answers them', () => {
    const busy: Refusal<RouteCode> = refuse('busy', { work_id: null });
    expect(JSON.parse(JSON.stringify(busy))).toEqual({ code: 'busy', facts: { work_id: null } });
    expect(refuse('demo')).toEqual({ code: 'demo', facts: {} });
    expectTypeOf(refuse('demo')).toEqualTypeOf<Refusal<'demo'>>();
    expectTypeOf(refuse('not_connected', { service: 'emby' })).toEqualTypeOf<
      Refusal<'not_connected'>
    >();
  });

  it('takes only the facts that belong to the code', () => {
    const wrong = (either: 'busy' | 'too_many_tries', login: Login) => [
      // @ts-expect-error These facts belong to another code.
      refuse('busy', { retry_after_seconds: 1 }),
      // @ts-expect-error A code with facts needs them.
      refuse('busy'),
      // @ts-expect-error A code without facts takes none.
      refuse('demo', { work_id: null }),
      // @ts-expect-error One fact is missing.
      refuse('name_taken', { slot: 1, name: 'x' }),
      // @ts-expect-error With two possible codes the facts could be those of the other.
      refuse(either, { work_id: null }),
      // @ts-expect-error A login passed on whole would answer its password.
      refuse('name_appeared', { ...login, slot: 1 }),
      // @ts-expect-error Not a code.
      refuse('no_such_code'),
    ];
    expect(wrong).toBeTypeOf('function');
    // @ts-expect-error Only recorded work can have this code, so no route answers it.
    const never_answered: Refusal<RouteCode> = refuse('result_unknown');
    expect(never_answered.code).toBe('result_unknown');
  });
});

/** Every module that a source file names, by `import`, `export ... from`, `import()` or `require`. */
const imports = (source: string) =>
  [
    ...source.matchAll(/\bfrom\s*['"]([^'"]+)['"]|\b(?:import|require)\s*\(?\s*['"]([^'"]+)['"]/g),
  ].map((match) => match[1] ?? match[2]!);

describe('the interface', () => {
  // The old interface imports the old server. Task 0.2a deletes both, `server/service.ts` with them.
  const old = existsSync(join(REPOSITORY, 'server/service.ts'));
  it.skipIf(old)('imports nothing from the server but the answers and the codes', () => {
    const folder = join(REPOSITORY, 'frontend/src');
    const files = readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter((file) =>
      /\.[cm]?[jt]sx?$/.test(file),
    );
    expect(files.length).toBeGreaterThan(0);
    const found = files.flatMap((file) =>
      imports(readFileSync(join(folder, file), 'utf8'))
        .filter((name) => name.startsWith('.'))
        .map((name) => relative(REPOSITORY, resolve(folder, dirname(file), name)))
        .filter((path) => /^server(\/|$)/.test(path))
        .filter((path) => !/^server\/http\/(answers|codes)(\.[jt]s)?$/.test(path))
        .map((path) => `${file}: ${path}`),
    );
    expect(found).toEqual([]);
  });
});

describe('files that import only each other', () => {
  it.each([
    ['http/codes.ts', []],
    ['http/answers.ts', ['./codes.js']],
    ['refuse.ts', ['./http/answers.js', './http/codes.js']],
  ])('%s imports nothing else', (file, allowed) => {
    const source = readFileSync(new URL(`../server/${file}`, import.meta.url), 'utf8');
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/(?!\/).*$/gm, '');
    expect(sorted(imports(code))).toEqual(allowed);
    expect(code).not.toMatch(/\/\/\/\s*<reference|\brequire\s*\(/);
  });
});

/** Names in the situations table that are fields, states or rows, not codes. */
const NOT_CODES = [
  'auth_state',
  'configured',
  'discord_enabled',
  'emby',
  'first_start',
  'pending',
  'settings',
  'unverified_emby',
];

const backticked = (text: string) => [...text.matchAll(/`([^`]+)`/g)].map((match) => match[1]!);

it('is compared with the design document', () => {
  if (DESIGN) return;
  const message =
    'NOT CHECKED AGAINST THE DESIGN: docs/rewrite/design/04-architecture.md is not in this checkout ' +
    'or above it. Set JELLYPORT_DESIGN_DOC to its path. Do not change the shared files without it.';
  // The document is not on the branch, so the checks of a pull request can only say it.
  if (process.env.CI) console.warn(`\n${'='.repeat(80)}\n${message}\n${'='.repeat(80)}\n`);
  else expect.fail(message);
});

describe.skipIf(!DESIGN)('the design document', () => {
  const design = DESIGN ? readFileSync(DESIGN, 'utf8') : '';
  /** The cells of each row of the one table whose header begins like this. */
  const table = (header: string) => {
    const lines = design.split('\n');
    const starts = lines.flatMap((line, index) => (line.startsWith(header) ? [index] : []));
    expect(starts, header).toHaveLength(1);
    const rows: string[][] = [];
    for (let index = starts[0]! + 2; lines[index]?.startsWith('|'); index += 1) {
      rows.push(lines[index]!.split(/(?<!\\)\|/).slice(1, -1));
    }
    expect(rows.length, header).toBeGreaterThan(0);
    return rows;
  };
  const outsideBrackets = (text: string) => backticked(text.replace(/\([^)]*\)/g, ''));
  /** The names after a text that is there once, up to the full stop, without those in brackets. */
  const listAfter = (start: string) => {
    const parts = design.split(start);
    expect(parts, start).toHaveLength(2);
    return parts[1]!.slice(0, parts[1]!.search(/\.\s/));
  };
  /** One column or more, `or null`, and the values in brackets if there is nothing else in them. */
  const columns = (cell: string) => {
    const parts = [''];
    let depth = 0;
    for (const [index, char] of [...cell].entries()) {
      if (char === '(') depth += 1;
      if (char === ')') depth -= 1;
      if (depth === 0 && /^\.(\s|$)/.test(cell.slice(index, index + 2))) break;
      if (depth === 0 && char === ',') parts.push('');
      else parts[parts.length - 1] += char;
    }
    return parts.map((part) => {
      const inside = /\((.*)\)/.exec(part)?.[1] ?? '';
      return {
        names: outsideBrackets(part),
        or_null: /\bor null\b/.test(part),
        values: /^(`[a-z_]+`|, | or |null)+$/.test(inside) ? backticked(inside) : [],
      };
    });
  };
  const firstCells = (header: string) => table(header).flatMap((row) => backticked(row[0]!));

  it.each([
    ['| Question | Exists while |', QUESTION_CODES],
    ['| `next` | Offered while |', NEXT_CODES],
    ['| `by_hand` | Offered while |', BY_HAND_CODES],
  ] as const)('has exactly the codes of the table %s', (header, codes) => {
    const found = firstCells(header);
    expect(new Set(found).size).toBe(found.length);
    expect(sorted(found)).toEqual(sorted(codes));
  });

  it('has the tables and columns of decision C, with their allowed values', () => {
    const rows = table('| Table | Columns |');
    expect(sorted(rows.flatMap((row) => backticked(row[0]!)))).toEqual(
      sorted(Object.keys(COLUMNS)),
    );
    const values: Record<string, string[]> = {};
    for (const row of rows) {
      const name = backticked(row[0]!)[0]! as keyof typeof COLUMNS;
      const mine: Record<string, string> = COLUMNS[name];
      const found = columns(row[1]!);
      expect(sorted(found.flatMap((column) => column.names)), name).toEqual(
        sorted(Object.keys(mine)),
      );
      for (const column of found) {
        for (const one of column.names) {
          if (column.or_null) expect(mine[one], `${name}.${one}`).toBe('or null');
          if (column.values.length) values[`${name}.${one}`] = sorted(column.values);
        }
      }
    }
    expect(values).toEqual({
      'people.keep': sorted(KEEP),
      'accounts.server': sorted(MEDIA_SERVERS),
      'accounts.linked_by': sorted(LINKED_BY),
      'accounts.off_by': sorted(OFF_BY),
      'readings.service': sorted(SERVICES),
      'work.by': ['automatic', 'owner'],
      'logins.state': sorted(LOGIN_STATES),
      'saved_state.name': sorted(SAVED_STATE_NAMES),
    });
    const settings = rows.find((row) => row[0]!.includes('`settings`'))![1]!;
    expect(sorted(outsideBrackets(settings.split('One row each for ')[1] ?? ''))).toEqual(
      sorted(SETTING_NAMES),
    );
  });

  it('has the states, kinds and actions of decision D', () => {
    expect(outsideBrackets(listAfter('- `work.state`: '))).toEqual(WORK_STATES);
    expect(outsideBrackets(listAfter('- `steps.state`: '))).toEqual(STEP_STATES);
    expect(outsideBrackets(listAfter('- `work.kind`: '))).toEqual(WORK_KINDS);
    expect(outsideBrackets(listAfter('- `steps.action`: '))).toEqual(STEP_ACTIONS);
    // The services stand in brackets.
    expect(sorted(backticked(listAfter('- `work.waits_for`: ')))).toEqual(sorted(WAITS_FOR));
    expect(sorted(firstCells('| Work | Checked before it starts |'))).toEqual(sorted(WORK_KINDS));
  });

  it('has the answers to each question of decision F', () => {
    const found = table('| Question | Exists while |').map((row) => [
      backticked(row[0]!)[0]!,
      outsideBrackets(row[2]!),
    ]);
    expect(Object.fromEntries(found)).toEqual(QUESTION_ANSWERS);
  });

  it('has the reasons of `lost_plan`, the notices and the reasons of a guess', () => {
    expect(outsideBrackets(listAfter('- `lost_plan` reasons: '))).toEqual(LOST_PLAN_CODES);
    expect(sorted(outsideBrackets(listAfter('- Notices without an answer: ')))).toEqual(
      sorted([...NOTICE_CODES, 'account_missing']),
    );
    expect(sorted(outsideBrackets(listAfter('- Guess reasons: ')))).toEqual(
      sorted([...GUESS_CODES, 'newcomer']),
    );
  });

  it('has every fact that the settings route names', () => {
    const row = table('| Route |').find((cells) => cells[0]!.includes('`GET /api/settings`'))!;
    const names = backticked(row[2]!).filter((name) => /^[a-z]+(_[a-z]+)+$/.test(name));
    expect(names.length).toBeGreaterThan(0);
    expect(names.filter((name) => !ALL_CODES.includes(name))).toEqual([]);
  });

  it('has every code of the situations table', () => {
    const found = table('| Situation | Result |')
      .flatMap((row) => backticked(row.join('|')))
      .filter((name) => /^[a-z]+(_[a-z]+)*$/.test(name));
    expect(sorted(found.filter((name) => !ALL_CODES.includes(name)))).toEqual(NOT_CODES);
    expect(found).toEqual(
      expect.arrayContaining(['old_connections_unreadable', 'emby_was_cleared', 'no_template']),
    );
  });

  it('has exactly the refusals and results of decision E', () => {
    expect(sorted(firstCells('| Refusal or result | Case |'))).toEqual(
      sorted([...ROUTE_CODES, ...WORK_CODES, ...SHARED_CODES]),
    );
  });

  it('has exactly the start failures of decision C', () => {
    const after = design.indexOf('**Why the app refuses to start.**');
    expect(after).toBeGreaterThan(0);
    expect(design.indexOf('\n| Code | Case |\n')).toBeGreaterThan(after);
    expect(sorted(firstCells('| Code | Case |'))).toEqual(sorted(START_FAILURE_CODES));
  });

  it('has exactly the history lines of decision C', () => {
    const found = table('| Records | Written by |').flatMap((row) => backticked(row[2]!));
    expect(sorted(found)).toEqual(sorted(HISTORY_CODES));
  });

  it('has the reasons of decision D', () => {
    const reasons = (start: string) => {
      const lines = design.split('\n').filter((line) => line.startsWith(start));
      expect(lines, start).toHaveLength(1);
      return backticked(lines[0]!.slice(start.length));
    };
    expect(sorted(reasons('- `jellyfin_not_ready`:'))).toEqual(
      sorted([
        ...JELLYFIN_REASON_CODES,
        'login_undelivered',
        'nothing_copied',
        'not_set_up',
        'account_missing',
      ]),
    );
    expect(sorted(reasons('- `history_not_ready` and `items_not_ready`:'))).toEqual(
      sorted([...FILE_REASON_CODES, 'wrong_server']),
    );
  });

  it('has no code that the design does not spell', () => {
    const names = new Set(backticked(design));
    expect(ALL_CODES.filter((code) => !names.has(code))).toEqual([]);
  });

  it('has exactly the routes of decision E, with their `seen` and the actions that use them', () => {
    const routes: string[] = [];
    const withSeen: string[] = [];
    const heads = design
      .split('\n')
      .find((line) => line.startsWith('| Route |'))!
      .split('|')
      .slice(1, -1)
      .map((cell) => cell.trim());
    const seenColumn = heads.indexOf('`seen`');
    const useColumn = heads.indexOf('Used by');
    expect(Math.min(seenColumn, useColumn)).toBeGreaterThan(0);
    const uses = new Map<string, string[]>();
    const queries: Record<string, string[]> = {};
    for (const row of table('| Route |')) {
      const inRow: string[] = [];
      for (const name of backticked(row[0]!)) {
        const previous = inRow.at(-1);
        const query = [...name.matchAll(/[?&]([a-z_]+)=/g)].map((match) => match[1]!);
        if (query.length) queries[name.replace(/\?.*$/, '')] = sorted(query);
        // "`POST /a/b`, `/c`" stands for "POST /a/b" and "POST /a/c".
        const route = name.startsWith('/')
          ? previous!.slice(0, previous!.lastIndexOf('/')) + name
          : name.replace(/\?.*$/, '');
        inRow.push(route);
      }
      routes.push(...inRow);
      if (row[seenColumn]!.trim().startsWith('yes')) withSeen.push(...inRow);
      for (const code of backticked(row[useColumn]!))
        uses.set(code, [...(uses.get(code) ?? []), ...inRow]);
    }
    expect(new Set(routes).size).toBe(routes.length);
    expect(sorted(routes)).toEqual(sorted(ROUTES));
    expect(sorted(withSeen)).toEqual(sorted(SEEN_ROUTES));
    expect(queries).toEqual(
      Object.fromEntries(
        Object.entries(QUERIES).map(([route, names]) => [route, sorted(Object.keys(names))]),
      ),
    );
    for (const [code, route] of Object.entries(ACTION_ROUTES)) {
      if (code !== 'stop_work') expect(uses.get(code), code).toContain(route);
    }
    expect(uses.get('stop_work')).toEqual([ACTION_ROUTES.stop_work]);
  });
});
