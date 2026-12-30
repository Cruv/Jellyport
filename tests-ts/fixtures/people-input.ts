/** What the questions and the three lists are calculated from, invented, for their tests. */
import type {
  AccountOn,
  FileReady,
  Occasion,
  PeopleInput,
  Person,
  Reading,
  RecordsView,
  Step,
  Work,
  WorkAsked,
} from '../../server/contracts.js';
import type {
  AccountFact,
  BackupStatus,
  DiscordId,
  Guess,
  LeavableQuestion,
  MatchesAnswer,
  OffBy,
  PlanId,
  Refusal,
  Slot,
  StepAction,
  Time,
  WorkId,
  WorkKind,
} from '../../server/http/answers.js';
import type { WorkCode } from '../../server/http/codes.js';
import { leftFor, questions } from '../../server/people/questions.js';
import {
  emby,
  embyId,
  jellyfin,
  jellyfinId,
  onEmby,
  onJellyfin,
  person,
  personId,
  plan,
  PLANS,
  READY,
  records,
  role,
  T1,
} from './people-records.js';

export const NOW = '2030-01-10T12:00:00.000Z';
/** So many minutes before `NOW`. */
export const ago = (minutes: number): Time =>
  new Date(Date.parse(NOW) - minutes * 60_000).toISOString();
export const DAY = 24 * 60;
/** A change of plan or of qualifying, seen so many minutes before `NOW`. */
export const seenAgo = (minutes: number) => ago(minutes) as Occasion;

const paid = (name: string) => [role('verified'), role('tos'), role(name)];
/** Somebody who pays for this plan now. */
export const payer = (name: string, change: Partial<Person> = {}): Person =>
  person({ plan: plan(name), roles: paid(name), ...change });
/** Somebody whose Brigantine ended so many minutes ago. */
export const lapsed = (minutes: number, change: Partial<Person> = {}): Person =>
  person({
    plan: null,
    plan_was: plan('brigantine'),
    roles: [role('verified'), role('tos')],
    qualifies: false,
    qualifies_changed_at: seenAgo(minutes),
    plan_changed_at: seenAgo(minutes),
    ...change,
  });
/** A Sloop payer who has the Galleon role too now. What was saved before stays. */
export const twoPlans = (change: Partial<Person> = {}): Person =>
  payer('sloop', { roles: [...person().roles, role('galleon')], ...change });
/**
 * Somebody whose plan got smaller so many minutes ago, seen with the numbers of `PLANS`. They had the
 * accounts of these tests then: 11 and 21 in slot 2, 12 and 22 in slot 3.
 */
export const smaller = (from: string, to: string, minutes: number, change: Partial<Person> = {}) =>
  payer(to, {
    plan_was: plan(from) as PlanId,
    plan_smaller: true,
    plan_smaller_accounts: [
      ...(PLANS.plans.find(({ id }) => id === to)!.slots < 2 ? [embyId(11), jellyfinId(21)] : []),
      ...[embyId(12), jellyfinId(22)],
    ],
    plan_changed_at: seenAgo(minutes),
    ...change,
  });
/** Somebody never seen to qualify. */
export const stranger = (change: Partial<Person> = {}): Person =>
  person({ plan: null, roles: [], qualifies: false, ever_qualified: false, ...change });

/** An account that is off, and by whom. Null is somebody else. */
export const off = (off_by: OffBy | null) => ({ is_on: false, off_by, off_at: T1 }) as const;
/** The Emby account 11 of person 1, on, in slot 2. */
export const secondEmby = (change: Partial<AccountOn<'emby'>> = {}) =>
  emby({
    id: embyId(11),
    account_id: onEmby('e-river-2'),
    name: 'river_2',
    slot: 2,
    ...change,
  } as Partial<AccountOn<'emby'>>);
/** The Jellyfin account 21 of person 1, on, in slot 2, never copied into. */
export const secondJellyfin = (change: Partial<AccountOn<'jellyfin'>> = {}) =>
  jellyfin({
    id: jellyfinId(21),
    account_id: onJellyfin('j-river-2'),
    name: 'river_2',
    slot: 2,
    copied_from: null,
    copied_at: null,
    copy_facts: null,
    ...change,
  } as Partial<AccountOn<'jellyfin'>>);

/** The last complete reading of Discord, begun a minute before `NOW`. */
export const discordRead = (change: Partial<Reading> = {}): RecordsView['readings'] => ({
  discord: {
    service: 'discord',
    scope: 'scope-1',
    started_at: ago(1),
    finished_at: ago(1),
    baseline_at: ago(30 * DAY),
    first_at: ago(30 * DAY),
    code: null,
    ...change,
  },
  emby: null,
  jellyfin: null,
});

type Progress = Partial<Pick<Work, 'state' | 'waits_for' | 'by' | 'occasion' | 'created_at'>> & {
  readonly id?: number;
  readonly person_id?: Person['id'];
  /** Stopped with this. */
  readonly refusal?: Refusal<WorkCode>;
  /** Passed over with this. */
  readonly passed?: WorkCode;
  /** Of End Emby: from when on a file counts as the next one. */
  readonly turned_off_at?: Time;
};
/** Work of person 1, by the owner and made an hour ago, that waits unless something else is said. */
export const work = <K extends WorkKind>(kind: K, asked: WorkAsked[K], change: Progress = {}) => {
  const { id = 30, refusal, passed, turned_off_at, ...rest } = change;
  const next_file = turned_off_at === undefined ? null : { turned_off_at, known: [] };
  const state = rest.state ?? (refusal ? 'stopped' : passed ? 'done' : 'waiting');
  return {
    id: id as WorkId,
    request_id: `request-${id}`,
    person_id: personId(1),
    kind,
    facts: { asked, files: null, next_file, waiting_since: null, stopped: refusal ?? null },
    created_at: ago(60),
    by: 'owner',
    occasion: null,
    waits_for: null,
    code: refusal?.code ?? passed ?? null,
    finished_at: state === 'stopped' || state === 'done' ? ago(50) : null,
    ...rest,
    state,
  } as unknown as Work;
};

/** A step of work 30, sent 55 minutes ago unless something else is said. */
export const step = (action: StepAction, state: Step['state'], change: object = {}) =>
  ({
    work_id: 30,
    n: 1,
    attempt: 1,
    action,
    facts: { item: 0 },
    state,
    target: null,
    code: null,
    sent_at: state === 'waiting' ? null : ago(55),
    settled_at: null,
    ...change,
  }) as unknown as Step;

export const guess = (account: AccountFact, change: Partial<Guess> = {}): Guess => ({
  account,
  person_id: personId(1),
  slot: 1 as Slot,
  reasons: ['nickname_alike'],
  newcomer_since: null,
  ...change,
});

/** Nothing is unanswered. The shape that task 2.3 gives. */
type Unanswered = Pick<MatchesAnswer, 'same_name' | 'guesses' | 'fits_several' | 'rest'>;
export const NO_MATCHES: Unanswered = { same_name: [], guesses: [], fits_several: [], rest: [] };

/** The Emby file of last night, made after every account of `off` went off. */
export const CURRENT: PeopleInput[2] = {
  history: { ...READY, made_at: ago(9 * 60) } as FileReady,
  known_history: [],
  items: READY,
};
export const OLD_FILE: FileReady = {
  ready: false,
  reason: 'file_too_old',
  last_good_at: ago(3 * DAY),
};

export const backups = (
  change: { jellyfin?: object; emby_history?: object; helper?: boolean } = {},
): BackupStatus => {
  const nightly = {
    at: { hour: 3, minute: 0 },
    next_run_at: null,
    running: false,
    last_good_at: ago(12 * 60),
    code: null,
  };
  return {
    helper: change.helper ?? true,
    folder: true,
    jellyfin: {
      ...nightly,
      last_made_at: ago(12 * 60),
      last_read_at: ago(12 * 60),
      attempt: null,
      cleans_up: true,
      left_over: 0,
      ...change.jellyfin,
    },
    emby_history: { ...nightly, ...change.emby_history },
    own_copy: null,
  };
};

const frozen = <T>(value: T): T => {
  if (value !== null && typeof value === 'object') {
    Object.values(value).forEach(frozen);
    Object.freeze(value);
  }
  return value;
};

export interface Given extends Partial<Omit<RecordsView, 'settings'>> {
  readonly settings?: Partial<RecordsView['settings']>;
  readonly matches?: Partial<Unanswered>;
  readonly files?: Partial<PeopleInput[2]>;
  readonly backups?: BackupStatus;
  readonly now?: Time;
}

/** Every input that `given` made since it was last asked, for a check over all rows of the tables. */
const made: PeopleInput[] = [];
export const everyGiven = () => made.splice(0);

/** A Sloop payer without accounts, and nothing else going on. Frozen, so nobody can change it. */
export const given = (change: Given = {}): PeopleInput => {
  const { settings, matches, files, backups: status, now, ...rest } = change;
  const base = records({
    people: [payer('sloop')],
    accounts: [],
    readings: discordRead(),
    ...rest,
  });
  const input = frozen([
    { ...base, settings: { ...base.settings, ...settings } },
    { ...NO_MATCHES, ...matches },
    { ...CURRENT, ...files },
    status ?? backups(),
    now ?? NOW,
  ] as const);
  made.push(input);
  return input;
};

/** The template as the view of the settings gives it (H). */
export const NO_TEMPLATE = {
  jellyfin: { connected: true, template_id: null, chosen_template_id: null },
} as const;
export const TEMPLATE_UNUSABLE = {
  jellyfin: { connected: true, template_id: null, chosen_template_id: onJellyfin('j-template') },
} as const;
/** Jellyfin was disconnected, and the template is still known. */
export const JELLYFIN_GONE = {
  jellyfin: {
    connected: false,
    template_id: onJellyfin('j-template'),
    chosen_template_id: onJellyfin('j-template'),
  },
} as const;
/** Emby was disconnected. Its accounts keep what the last reading said. */
export const EMBY_GONE = { emby: { connected: false } } as const;
/** Discord was switched off, and its server is still known. */
export const DISCORD_OFF = { discord: { on: false, server_id: 'guild' as DiscordId } } as const;
export const NO_DISCORD_SERVER = { discord: { on: true, server_id: null } } as const;

/**
 * The questions with a "leave it" for which `leftFor` gives nothing: an answer that is offered and
 * would be refused. Always empty.
 */
export const cannotBeLeft = (input: PeopleInput): string[] =>
  questions(...input).flatMap((need) => {
    if (!(need.answers as readonly string[]).includes('leave') || need.about.kind === 'app')
      return [];
    const question = need.code === 'many_new' ? 'accounts_owed' : need.code;
    const people = need.about.kind === 'people' ? need.about.people : [need.about.person_id];
    const work_id = need.code === 'work_stopped' ? need.facts.work_id : null;
    return people
      .filter(
        (person_id) =>
          leftFor(input, { person_id, question: question as LeavableQuestion, work_id }) === null,
      )
      .map((person_id) => `${need.code} of person ${person_id}`);
  });

/** The two switches, each off or on since so many minutes. */
export const switches = (
  on: { make?: number; turn_off?: number } = {},
): RecordsView['settings']['switches'] => {
  const since = (minutes: number | undefined) =>
    minutes === undefined
      ? { on_since: null, ever_on: false }
      : { on_since: ago(minutes), ever_on: true };
  return { make: since(on.make), turn_off: since(on.turn_off) };
};
