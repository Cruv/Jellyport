/**
 * The nine questions that wait for the owner, and the facts on a person that have no answer
 * (decision F of docs/rewrite/design/04-architecture.md).
 *
 * Pure functions: records, matches, files, backups and the time in; codes and facts out. Nothing is
 * remembered except the owner's "leave it". Nothing here permits anything: all of it describes the
 * last reading, and an answer is refused or accepted by the work that carries it out.
 */
import type {
  Account,
  AccountOn,
  LeftAnswer,
  LeftHolds,
  PeopleInput,
  Person,
  Questions,
  RecordsView,
  Step,
  Work,
} from '../contracts.js';
import type {
  AccountId,
  AnswerOf,
  Guess,
  LeavableQuestion,
  MatchesAnswer,
  Need,
  NewAccount,
  Notice,
  PairFact,
  PersonId,
  PlainText,
  PlanId,
  Slot,
  SlotsCovered,
  SlotToMake,
  Switch,
  Time,
  WorkId,
} from '../http/answers.js';
import { QUESTION_CODES, type NameCode, type WorkCode } from '../http/codes.js';
import { refuse } from '../refuse.js';
import {
  accountFact,
  holdsLastDay,
  isProtected,
  lastDayIsIn,
  mayBeMessaged,
  pairCopied,
  slotsCovered,
  smallerPlan,
  whoQualifies,
} from './facts.js';

const MINUTE = 60_000;
/** Two readings this far apart must both show a loss (F, "Turn off"). */
const CONFIRMED_AFTER = 15 * MINUTE;
/** How long a switch acts by itself on a change after it was seen (7, "3.1 and 3.2 reviews"). */
const ACTS_WITHIN = 24 * 60 * MINUTE;
const CHECKING_TOO_LONG = 30 * MINUTE;
const FILE_TOO_OLD = 48 * 60 * MINUTE;
const NAME_CODES: readonly WorkCode[] = [
  'name_taken',
  'name_appeared',
  'name_is_member',
  'name_not_valid',
] satisfies readonly NameCode[];

const between = (from: Time, to: Time) => Date.parse(to) - Date.parse(from);

// --- one person as the questions and the lists see them --------------------------------------

/** The records of everybody, sorted by person once, so that a long history costs one pass. */
export interface World {
  readonly records: RecordsView;
  readonly matches: PeopleInput[1];
  readonly files: PeopleInput[2];
  readonly backups: PeopleInput[3];
  readonly now: Time;
  readonly accounts: ReadonlyMap<PersonId | null, readonly Account[]>;
  readonly work: ReadonlyMap<PersonId, readonly Work[]>;
  readonly steps: ReadonlyMap<WorkId, readonly Step[]>;
  readonly answers: ReadonlyMap<PersonId, readonly LeftAnswer[]>;
  /** Accounts in "Whose account?" without an answer. */
  readonly unanswered: number;
}

/** What several questions and lists ask about one person. */
export interface Situation {
  readonly world: World;
  readonly person: Person;
  readonly accounts: readonly Account[];
  readonly work: readonly Work[];
  /** Their open work (H). While there is any, new work is refused as `busy`. */
  readonly open: Work | null;
  /** Every End Emby that waits for the next Emby file: there can be two. None is open work. */
  readonly last_copies: readonly Work[];
  /** What they may use: by their plan, or three with free access. */
  readonly slots: SlotsCovered;
  /** What the plan alone allows, also for somebody with free access. */
  readonly by_plan: SlotsCovered;
  /** Qualifies or has free access. */
  readonly entitled: boolean;
}

function grouped<K, T>(rows: readonly T[], key: (row: T) => K): ReadonlyMap<K, readonly T[]> {
  const groups = new Map<K, T[]>();
  for (const row of rows) {
    const group = groups.get(key(row));
    if (group) group.push(row);
    else groups.set(key(row), [row]);
  }
  return groups;
}

export function worldOf(...[records, matches, files, backups, now]: PeopleInput): World {
  // CONTRACT: `PeopleInput` hands in `same_name`, `guesses` and `rest`, without `fits_several`, which
  // has unanswered accounts too. The whole answer of matching has it, so it is counted if it is there.
  const { fits_several = [] } = matches as Partial<Pick<MatchesAnswer, 'fits_several'>>;
  const open = [
    ...matches.same_name.map((match) => match.account.id),
    ...matches.guesses.map((guess) => guess.account.id),
    ...fits_several.map((match) => match.account.id),
    ...matches.rest.map((account) => account.id),
  ];
  return {
    records,
    matches,
    files,
    backups,
    now,
    accounts: grouped(records.accounts, (account) => account.person_id),
    work: grouped(records.work, (work) => work.person_id),
    steps: grouped(records.steps, (step) => step.work_id),
    answers: grouped(records.answers, (answer) => answer.person_id),
    unanswered: new Set(open).size,
  };
}

const isLastCopy = (work: Work) => work.state === 'waiting' && work.waits_for === 'next_emby_file';
const isOpen = (work: Work) =>
  ['waiting', 'running', 'checking'].includes(work.state) && !isLastCopy(work);

export function situationOf(world: World, person: Person): Situation {
  const accounts = world.accounts.get(person.id) ?? [];
  const work = world.work.get(person.id) ?? [];
  const { plans } = world.records.settings;
  return {
    world,
    person,
    accounts,
    work,
    open: work.find(isOpen) ?? null,
    last_copies: work.filter(isLastCopy),
    slots: slotsCovered(person, accounts, plans),
    by_plan: slotsCovered({ ...person, keep: 'plan' }, accounts, plans),
    entitled: person.qualifies || person.keep === 'free',
  };
}

/** Still on its server at the last reading, and that server is connected. */
const isThere = ({ world }: Situation, account: Account) =>
  account.missing_since === null && world.records.settings[account.server].connected;

/**
 * Whether a question or a list may name the account for turning on, making or copying. It permits
 * nothing. DECISION: an administrator, the template, a missing account and an account of a
 * disconnected server are not named, because every such request is refused.
 */
export const mayBeNamed = (it: Situation, account: Account) =>
  !isProtected(account, it.world.records.settings) && isThere(it, account);

/**
 * Of these accounts, the ones that turning on names: not on a server that is not connected (7,
 * "2.2 and 2.3 builds"). Which slots the person may use is not looked at.
 */
export const toTurnOn = (
  accounts: readonly Account[],
  settings: RecordsView['settings'],
): readonly Account[] =>
  accounts.filter(
    (account) =>
      !account.is_on &&
      !isProtected(account, settings) &&
      account.missing_since === null &&
      settings[account.server].connected,
  );

/**
 * Of these accounts, the ones that free access turns on: what their plan had turned off, never what
 * the owner or somebody else did, or what ended with Emby (E; 4.1). Turning on waits for the server,
 * so nothing on one that is not connected is named. Every offer of free access shows these, and
 * `keep` names them.
 */
export const freeTurnsOn = (
  accounts: readonly Account[],
  settings: RecordsView['settings'],
): readonly Account[] =>
  toTurnOn(accounts, settings).filter((account) => account.off_by === 'plan');

/**
 * Of these accounts, the ones that ending access names: all that are not protected or missing, also
 * on a server that is not connected, and also what the last reading saw off. A stored value is no
 * reason for not writing (7, "2.2 and 2.3 builds" and "2.2 review"). Whether anything is asked still
 * goes by what was read: at least one of them is on.
 */
export const toTurnOff = (
  accounts: readonly Account[],
  settings: Pick<RecordsView['settings'], 'jellyfin'>,
): readonly Account[] =>
  accounts.filter((account) => !isProtected(account, settings) && account.missing_since === null);

/**
 * What free access turns on for this person. `give_free` and `keep_if_plan_ends` show these and
 * `keep` names them.
 */
export const turnsOn = (view: RecordsView, person: PersonId): readonly Account[] =>
  freeTurnsOn(accountsOf(view, person), view.settings);

/**
 * What ending free access turns off: every account that their plan does not cover, on both servers
 * (E, H). That is all of them for somebody who does not qualify.
 *
 * What the last reading said about on or off is no reason to leave one out: it may have been turned
 * on since, by somebody else or by our own request whose answer was lost. Work reads again and
 * passes over what is off. For the same reason an account is named while its server is not
 * connected: the work then stops and says so, and nothing stays on unseen.
 *
 * It goes by the saved plan and its number of today, not by a decrease that was seen before. While
 * somebody has two plan roles, `keep` does not ask it. `end_free` shows these and `keep` names them.
 */
export function turnsOff(view: RecordsView, person_id: PersonId): readonly Account[] {
  const person = view.people.find(({ id }) => id === person_id);
  if (!person) return [];
  const byPlan = { ...person, keep: 'plan' } as const;
  const { covered } = slotsCovered(byPlan, view.accounts, view.settings.plans);
  // One that is missing now and comes back later was not named, and that stands.
  return toTurnOff(accountsOf(view, person_id), view.settings).filter(
    (account) => !inSlots(account, covered),
  );
}

const accountsOf = (view: RecordsView, person: PersonId) =>
  view.accounts.filter((account) => account.person_id === person);

/** On, as far as anybody knows: a missing account keeps the value it had. */
export const isOn = (it: Situation, account: Account) => account.is_on && isThere(it, account);

export const inSlots = (account: Account, slots: readonly Slot[]) =>
  account.slot !== null && slots.includes(account.slot);

/** An account of theirs that they may use and that this app could turn on. */
export const couldTurnOn = (it: Situation, slots: SlotsCovered) =>
  toTurnOn(it.accounts, it.world.records.settings).filter((account) =>
    inSlots(account, slots.covered),
  );

export const embyOf = (it: Situation) => it.accounts.filter((a) => a.server === 'emby');
export const jellyfinOf = (it: Situation) => it.accounts.filter((a) => a.server === 'jellyfin');

/** Both nightly files can be used for a copy now. */
export const filesCurrent = ({ files }: World) => files.history.ready && files.items.ready;

/** The slots to fill, each with the name it gets unless the owner types one (D). */
export const toMake = (person: Person, slots: readonly Slot[]): readonly SlotToMake[] =>
  slots.map((slot) => ({ slot, name: slot === 1 ? person.name : `${person.name}_${slot}` }));

export function pairFact(emby: AccountOn<'emby'>, jellyfin: AccountOn<'jellyfin'>): PairFact {
  const { copied_at, last } = pairCopied(emby, jellyfin);
  return {
    emby: accountFact(emby),
    jellyfin: accountFact(jellyfin),
    copied_at,
    // Without `from`: the interface gets none of Emby's own IDs.
    last: last && {
      end: last.end,
      at: last.at,
      history_at: last.history_at,
      counts: last.counts,
    },
  };
}

/** Why no account can be made, or null (H, "Without a usable template"). */
export function cannotMake(records: RecordsView): 'no_template' | 'template_unusable' | null {
  const { template_id, chosen_template_id } = records.settings.jellyfin;
  if (chosen_template_id === null) return 'no_template';
  return template_id === null ? 'template_unusable' : null;
}

/**
 * Two plan roles now. The app does nothing for such a person until Discord is put right (7, "2.2
 * second review"): no question about making, turning on or turning off is asked about them, and the
 * notice `two_plan_roles` stands in their place.
 */
export const hasTwoPlans = ({ person, world }: Situation) =>
  whoQualifies(person, world.records.settings.plans).state === 'not_known';
/**
 * Whether that holds back making, trying again and turning on by hand too. DECISION: not for free
 * access, which covers three slots whatever the roles say, as for private messages (G).
 */
export const isHeldBack = (it: Situation) => it.person.keep !== 'free' && hasTwoPlans(it);

/** Whether an offer to make an account is shown (7, "2.2 review"). It permits nothing. */
export const makingIsOffered = (it: Situation) =>
  it.world.records.settings.jellyfin.connected &&
  cannotMake(it.world.records) === null &&
  !isHeldBack(it);

/**
 * Whether the engine turns nobody off by the plan now: two plan roles, Discord switched off, a last
 * reading that Discord refused, a chosen role that does not exist, or another server or role and no
 * reading since. Then nobody knows who pays, and such work only stops (7, "2.6 reviews"). What the
 * owner asks for by hand needs no plan.
 *
 * DECISION: all but the first not for somebody who was added by name, as in the engine: they have no
 * roles that Discord could be wrong about.
 */
function planIsUnclear(it: Situation): boolean {
  const { readings, settings } = it.world.records;
  const { on, server_id } = settings.discord;
  return (
    hasTwoPlans(it) ||
    (it.person.discord_id !== null &&
      (!on ||
        server_id === null ||
        readings.discord?.baseline_at === null ||
        readings.discord?.code === 'role_missing' ||
        readings.discord?.code === 'discord_refused'))
  );
}

/**
 * Whether a turn-on can ask Discord who pays, as the engine does before it turns anybody on: free
 * access and somebody who was added by name need no Discord (7, "2.6 reviews").
 */
function rolesCanBeRead(it: Situation): boolean {
  const { on, server_id } = it.world.records.settings.discord;
  return it.person.keep === 'free' || it.person.discord_id === null || (on && server_id !== null);
}

// --- a lost or smaller plan, and "leave it" ---------------------------------------------------

/** What somebody lost (F, "Two kinds of loss"), and the accounts it leaves uncovered. */
export interface Loss {
  /** `roles_changed`: they qualified before a new baseline and not at it. No change was seen. */
  readonly why: 'plan_gone' | 'plan_smaller' | 'roles_changed';
  /** The occasion; for `roles_changed` the baseline. What "leave it" is stored with. */
  readonly since: Time;
  /** What turning off names of the accounts that are not covered. They may all be off already. */
  readonly accounts: readonly Account[];
  /** Two complete readings at least 15 minutes apart show it. Never for `roles_changed`. */
  readonly confirmed: boolean;
}

/** What a loss and "leave it" go by: records alone, no file and no list of matching. */
type AboutLoss = Pick<Situation, 'person' | 'accounts'> & {
  readonly world: Pick<World, 'records'>;
};

/**
 * What this person lost, or null. Never for free access, nor for somebody never seen to qualify.
 *
 * Null too for a smaller plan without a time, which a new baseline leaves: there is no occasion, so
 * automation has nothing to act on.
 *
 * DECISION: `roles_changed` also takes in somebody who had lost their plan before the new baseline,
 * because `ever_qualified` is all that the records hold.
 */
export function lossOf(it: AboutLoss): Loss | null {
  const { person, world } = it;
  const { discord } = world.records.readings;
  if (person.keep !== 'plan') return null;
  const loss = (why: Loss['why'], since: Time, lost: readonly Account[]): Loss => ({
    why,
    since,
    accounts: toTurnOff(lost, world.records.settings),
    // From the start of the last complete reading, so that it began after the wait.
    confirmed:
      why !== 'roles_changed' &&
      !!discord?.started_at &&
      between(since, discord.started_at) >= CONFIRMED_AFTER,
  });
  if (person.qualifies) {
    const { smaller, accounts } = smallerPlan(person, it.accounts, world.records.settings.plans);
    return smaller && person.plan_changed_at !== null
      ? loss('plan_smaller', person.plan_changed_at, accounts)
      : null;
  }
  if (person.qualifies_changed_at !== null)
    return loss('plan_gone', person.qualifies_changed_at, it.accounts);
  return person.ever_qualified && discord?.baseline_at
    ? loss('roles_changed', discord.baseline_at, it.accounts)
    : null;
}

/**
 * The fact that "leave it" is stored with, and counts for (F, last column). Null when there is
 * nothing to leave. DECISION: `qualifies_again` without an occasion, after a new baseline, takes the
 * plan, as `paid_but_off` does.
 */
export function leaveFact(
  it: AboutLoss & Pick<Situation, 'by_plan'>,
  question: Exclude<LeavableQuestion, 'work_stopped'>,
): PlainText | null {
  const { person } = it;
  switch (question) {
    case 'lost_plan':
      return lossOf(it)?.since ?? null;
    case 'accounts_owed':
      return String(it.by_plan.allowed);
    case 'qualifies_again':
    case 'paid_but_off': {
      const changes = [person.qualifies_changed_at, person.plan_changed_at];
      return (
        changes
          .filter((at) => at !== null)
          .sort()
          .at(-1) ?? person.plan
      );
    }
  }
}

/** The same from the records, for a question that may no longer be asked. */
export function leaveFactIn(
  records: RecordsView,
  person: Person,
  question: LeavableQuestion,
  work_id: WorkId | null,
): PlainText | null {
  if (question === 'work_stopped') return work_id === null ? null : String(work_id);
  const accounts = accountsOf(records, person.id);
  const by_plan = slotsCovered({ ...person, keep: 'plan' }, accounts, records.settings.plans);
  return leaveFact({ person, accounts, by_plan, world: { records } }, question);
}

/** Whether the owner's "leave it" holds now. For `work_stopped` the fact is the ID of the work. */
export function isLeft(
  it: Situation,
  question: LeavableQuestion,
  fact = question === 'work_stopped' ? null : leaveFact(it, question),
): boolean {
  const answers = it.world.answers.get(it.person.id) ?? [];
  return fact !== null && answers.some((a) => a.question === question && a.fact === fact);
}

// --- work that stopped ------------------------------------------------------------------------

/** The last attempt of each step, in order. */
export function lastAttempts(world: World, work: Work): readonly Step[] {
  const latest = new Map<number, Step>();
  for (const step of world.steps.get(work.id) ?? [])
    if ((latest.get(step.n)?.attempt ?? 0) < step.attempt) latest.set(step.n, step);
  return [...latest.values()].sort((a, b) => a.n - b.n);
}

/** Nothing depends on a message, and "try again" never picks one (D). */
const isMessage = (step: Step) => step.action === 'send_login' || step.action === 'send_emby_off';
const hasNoResult = (step: Step) =>
  !isMessage(step) && (step.state === 'unknown' || step.state === 'sent');

const isMakeWithoutResult = (step: Step) => step.action === 'make_account' && hasNoResult(step);

/** The Jellyfin accounts that a make or a move asks for. The place in the list is `item`. */
const asksToMake = (work: Work): readonly (NewAccount | null)[] => {
  if (work.kind === 'make') return work.facts.asked.accounts;
  if (work.kind !== 'move') return [];
  return work.facts.asked.pairs.map(({ jellyfin }) =>
    typeof jellyfin === 'object' ? jellyfin : null,
  );
};
const makesSlot = (work: Work, slot: Slot | null) =>
  asksToMake(work).some((account) => account !== null && account.slot === slot);

const pairsOf = (work: Work) =>
  work.kind === 'move' || work.kind === 'copy' || work.kind === 'end_emby'
    ? work.facts.asked.pairs
    : [];
/** Whether this work turns that account on or off. */
const switches = (work: Work, account: Account) =>
  work.kind === 'turn_on' || work.kind === 'turn_off'
    ? work.facts.asked.accounts.includes(account.id)
    : work.kind === 'end_emby' && work.facts.asked.pairs.some(({ emby }) => emby === account.id);

/**
 * Whether later work takes this Emby account over from a stopped End Emby (7, "A2"): another End
 * Emby has its own wait and question, unless the owner stopped it, and once Emby is on again there
 * is no last day to fetch. A copy or a move does not: it may be from a file made before the account
 * went off.
 *
 * A turn-on that has ended does so only while the account is on: it may not have turned it on, the
 * account may have gone off since, and "try again" lets the older End Emby act after the newer work.
 */
function takesLastDay(work: Work, emby: AccountOn<'emby'>): boolean {
  if (!switches(work, emby)) return false;
  if (work.kind === 'end_emby') return work.code !== 'stopped_by_owner';
  const over = work.state === 'done' || work.state === 'stopped';
  return work.kind === 'turn_on' && (!over || emby.is_on);
}

/** The last attempt of the step with which this End Emby turns that Emby account off. */
const turnOffOf = (world: World, work: Work, id: AccountId) =>
  lastAttempts(world, work).find(
    (step) => step.action === 'turn_off' && pairsOf(work)[step.facts.item]?.emby === id,
  );

/**
 * Whether newer work has decided about that account (7, "2.6 reviews"): work with a higher number, of
 * anybody and also passed over, has a step that turns it on or off, with a target, that was not
 * refused and did not end `no_effect`. One without a clear result may have done its work. The engine
 * asks the same (`switchedSince`) before it sends such a step, and stops the older one with
 * `changed`.
 */
function switchedSince(world: World, work: Work, id: AccountId): boolean {
  const account = world.records.accounts.find((each) => each.id === id);
  if (!account) return false;
  return world.records.work.some(
    (other) =>
      other.id > work.id &&
      (world.steps.get(other.id) ?? []).some(
        (step) =>
          (step.action === 'turn_on' || step.action === 'turn_off') &&
          step.state !== 'waiting' &&
          step.state !== 'refused' &&
          step.code !== 'no_effect' &&
          step.target?.server === account.server &&
          step.target.server_id === account.server_id &&
          step.target.account_id === account.account_id,
      ),
  );
}

/**
 * When this End Emby found the account off already, or null if it did not (7, "A2"). Such a step is
 * `done` without a request. After a step that was sent, an account that something else has off now
 * was on again in between, so the time of the work says nothing about it.
 */
function passedAt(world: World, work: Work, emby: AccountOn<'emby'>): Time | null {
  const step = turnOffOf(world, work, emby.id);
  const passed = step?.state === 'done' && step.sent_at === null;
  return passed ? (work.facts.next_file?.turned_off_at ?? null) : null;
}

/**
 * Whether trying a turn-on or a turn-off again could still switch this account, and not only stop
 * with `changed` (7, "2.6 reviews").
 *
 * DECISION: not an account whose own step is `done`, because that step is not sent again.
 */
function mayStillSwitch(it: Situation, work: Work, account: Account): boolean {
  if (work.kind !== 'turn_on' && work.kind !== 'turn_off') return false;
  const { accounts } = work.facts.asked;
  const over = lastAttempts(it.world, work).some(
    (step) => step.state === 'done' && accounts[step.facts.item] === account.id,
  );
  if (over || switchedSince(it.world, work, account.id)) return false;
  if (work.kind === 'turn_on') return rolesCanBeRead(it);
  // Automatic work goes by the plan whatever it says, also after "try again", as in the engine.
  const because = work.occasion === null ? work.facts.asked.because : 'plan';
  if (because === 'owner') return true;
  if (planIsUnclear(it)) return false;
  // When free access ended no decrease was seen, and `unfinished` asks what the plan covers today.
  return because !== 'plan' || !!lossOf(it)?.accounts.some(({ id }) => id === account.id);
}

/** What stopped work still has to do. Nothing in it means that its reason is gone. */
interface Unfinished {
  /** Of a make. */
  readonly slots: readonly Slot[];
  readonly accounts: readonly Account[];
  readonly pairs: readonly {
    readonly emby: AccountOn<'emby'>;
    /** Null while it has not been made. */
    readonly jellyfin: AccountOn<'jellyfin'> | null;
    /** The slot that a move still has to make or finish an account for. */
    readonly makes: Slot | null;
  }[];
}

/**
 * DECISION: "its reason still holds" is read as: something that this work was asked for is not so
 * yet, the person may still have it, and no later work was about the same thing. Whether the cause
 * of the stop is gone, such as a server that did not answer, is not known from the records. An End
 * Emby has a rule of its own for its pairs: `lastDayIsIn` and `takesLastDay`.
 *
 * DECISION: `send_login` leaves nothing here. The login it did not send is asked about as
 * `login_undelivered`, which has the answers for it.
 */
function unfinished(it: Situation, work: Work): Unfinished {
  const later = it.work.filter(
    (other) =>
      other.id > work.id &&
      other.state !== 'held' &&
      !(other.state === 'done' && other.code !== null),
  );
  const mayUse = [...it.slots.covered, ...it.slots.room];
  const inSlot = (slot: Slot) => jellyfinOf(it).find((account) => account.slot === slot);
  const slots = (work.kind === 'make' ? work.facts.asked.accounts : [])
    .map((account) => account.slot)
    .filter(
      (slot) =>
        mayUse.includes(slot) &&
        !later.some((other) => makesSlot(other, slot)) &&
        (inSlot(slot)?.set_up_at ?? null) === null,
    );
  const pairs = pairsOf(work).flatMap(({ emby: emby_id, jellyfin: to }) => {
    const emby = embyOf(it).find((account) => account.id === emby_id);
    const jellyfin =
      (typeof to === 'object' ? inSlot(to.slot) : jellyfinOf(it).find((a) => a.id === to)) ?? null;
    if (!emby || !it.entitled) return [];
    // An account that was there and is not theirs any more; or a slot they may not fill.
    if (!jellyfin && !(typeof to === 'object' && mayUse.includes(to.slot))) return [];
    const ends = work.kind === 'end_emby';
    if (
      later.some((other) =>
        ends ? takesLastDay(other, emby) : pairsOf(other).some((pair) => pair.emby === emby.id),
      )
    )
      return [];
    const copied = jellyfin && pairCopied(emby, jellyfin);
    const done = ends
      ? !!jellyfin && lastDayIsIn(emby, jellyfin, passedAt(it.world, work, emby))
      : !!copied?.counts && copied.copied_at! >= work.created_at;
    const makes = typeof to === 'object' && (jellyfin?.set_up_at ?? null) === null ? to.slot : null;
    return done ? [] : [{ emby, jellyfin, makes }];
  });
  const toSwitch = it.accounts.filter((account) => {
    if (work.kind !== 'turn_on' && work.kind !== 'turn_off') return false;
    if (!switches(work, account)) return false;
    if (work.kind === 'turn_on') return !isOn(it, account) && inSlots(account, it.slots.covered);
    return (
      account.is_on &&
      account.missing_since === null &&
      (work.facts.asked.because === 'owner' || !inSlots(account, it.slots.covered))
    );
  });
  const isLater = (account: Account) => later.some((other) => switches(other, account));
  /**
   * Later work that named an account and ended before it reached it does not hold the engine back, so
   * "try again" would switch that account, and the question has to name it (7, "2.6 reviews").
   *
   * DECISION: only beside an account that no later work named. Without one this work is not asked
   * about, and the later work asks for itself.
   */
  const accounts = toSwitch.every(isLater)
    ? []
    : toSwitch.filter(
        (account) => !isLater(account) || (!it.open && mayStillSwitch(it, work, account)),
      );
  return { slots, accounts, pairs };
}

/**
 * An account of that name may be there, open and without a password. DECISION: this is asked until
 * the owner leaves it, whatever became of the person's plan.
 */
const isUnexplained = (work: Work, steps: readonly Step[]) =>
  work.code === 'name_appeared' || steps.some(isMakeWithoutResult);

type StoppedNeed = Extract<Need, { code: 'work_stopped' }>;
interface Stopped {
  readonly need: StoppedNeed;
  /** The slots it asks about: an account for them was to be made, and may even be there. */
  readonly slots: readonly Slot[];
  /** Whether it made an account for a slot of theirs that is free is not known. */
  readonly made_unknown: boolean;
}

/** The slots of the accounts that this work sent for without a known result. */
const slotsWithoutResult = (work: Work, steps: readonly Step[]): readonly Slot[] => {
  const asked = asksToMake(work);
  return steps.filter(isMakeWithoutResult).flatMap((step) => asked[step.facts.item]?.slot ?? []);
};
/** The slots a make may have filled without a known result. */
const unexplainedSlots = (work: Work, steps: readonly Step[]): readonly Slot[] => {
  const stopped = work.facts.stopped;
  return [
    ...(stopped?.code === 'name_appeared' ? [stopped.facts.slot] : []),
    ...slotsWithoutResult(work, steps),
  ];
};

const stoppedOf = (it: Situation): readonly Stopped[] =>
  it.work.flatMap((work) => stoppedWork(it, work) ?? []);
/**
 * The slots whose make is asked about. Nothing else offers to make them until that is answered (7,
 * "2.2 review"), because an account may be there already.
 */
export const slotsAskedAbout = (it: Situation, stopped = stoppedOf(it)): readonly Slot[] =>
  stopped.flatMap(({ slots }) => slots);

/**
 * DECISION: a stopped automatic turn-off is asked about here and as `lost_plan` too, because both
 * rows of F describe it.
 */
function stoppedWork(it: Situation, work: Work): Stopped | null {
  const { world, person } = it;
  const steps = lastAttempts(world, work);
  const checking = work.state === 'checking';
  if (checking) {
    // DECISION: the records do not say when checking began; it is counted from the last request
    // without a result.
    const sent = steps.filter(hasNoResult).flatMap((step) => step.sent_at ?? []);
    if (between(sent.sort().at(-1) ?? work.created_at, world.now) < CHECKING_TOO_LONG) return null;
  } else if (work.state !== 'stopped' || work.code === 'stopped_by_owner') return null;
  if (isLeft(it, 'work_stopped', String(work.id))) return null;
  const left = unfinished(it, work);
  const nothingLeft = !left.slots.length && !left.accounts.length && !left.pairs.length;
  if (nothingLeft && !checking && !isUnexplained(work, steps)) return null;

  const no_result = steps.some(hasNoResult);
  const copyBegan = steps.some(
    (step) =>
      step.action === 'copy' &&
      step.sent_at !== null &&
      !(step.state === 'done' && step.facts.copy?.end === 'clean'),
  );
  const filesFit = !pairsOf(work).length || filesCurrent(world);
  const makes = [...left.slots, ...left.pairs.flatMap((pair) => pair.makes ?? [])];
  const usable = left.pairs.some(
    ({ emby, jellyfin, makes: slot }) =>
      mayBeNamed(it, emby) &&
      (!jellyfin || (mayBeNamed(it, jellyfin) && (jellyfin.is_on || slot !== null))),
  );
  /** Whether something is left that trying again could do, by what was read. */
  const worthIt = (): boolean => {
    const accounts = left.accounts.filter((account) => mayStillSwitch(it, work, account));
    switch (work.kind) {
      case 'turn_off':
        return toTurnOff(accounts, world.records.settings).length > 0;
      case 'turn_on':
        return !isHeldBack(it) && accounts.some((account) => mayBeNamed(it, account));
      case 'make':
        return (
          makingIsOffered(it) &&
          left.slots.some((slot) =>
            jellyfinOf(it).every((account) => account.slot !== slot || mayBeNamed(it, account)),
          )
        );
      default:
        return usable && (!makes.length || makingIsOffered(it));
    }
  };
  /**
   * The accounts whose turn-off "try again" of End Emby comes to: their own step is not `done`.
   *
   * DECISION: a pair without a step counts, because trying again makes that step.
   */
  const toEnd =
    work.kind === 'end_emby'
      ? pairsOf(work)
          .filter(({ emby }) => turnOffOf(world, work, emby)?.state !== 'done')
          .map(({ emby: id }) => ({
            id,
            is_on: world.records.accounts.some((account) => account.id === id && account.is_on),
            switched: switchedSince(world, work, id),
          }))
      : [];
  /**
   * One that is on and that the question does not name, such as one that was turned on again outside
   * this app, must not go off by it (7, "A2"). The engine leaves alone what newer work has switched.
   */
  const turnsOffUnnamed = toEnd.some(
    ({ id, is_on, switched }) =>
      is_on && !switched && !left.pairs.some(({ emby }) => emby.id === id),
  );
  /**
   * Every one of them is on and newer work has switched it, so trying again could only stop with
   * `changed`. One that is off the engine passes as off already, and then waits for the next file.
   */
  const onlyChanged = toEnd.length > 0 && toEnd.every(({ is_on, switched }) => is_on && switched);
  /**
   * Until a step is `done` the engine checks every pair before the first one, so a pair that is not
   * theirs any more stops all of the work with `not_linked` (7, "A2"). After that it goes pair by
   * pair.
   */
  const isTheirs = (id: AccountId) => it.accounts.some((account) => account.id === id);
  const stopsAtOther =
    !steps.some((step) => step.state === 'done') &&
    pairsOf(work).some(
      ({ emby, jellyfin }) =>
        !isTheirs(emby) || (typeof jellyfin !== 'object' && !isTheirs(jellyfin)),
    );
  // While it is being checked it is open work itself.
  const canAgain =
    !it.open &&
    !no_result &&
    !copyBegan &&
    filesFit &&
    !turnsOffUnnamed &&
    !onlyChanged &&
    !stopsAtOther &&
    worthIt();
  const pairs = left.pairs.flatMap(({ emby, jellyfin }) => (jellyfin ? [{ emby, jellyfin }] : []));
  const { history } = world.files;
  /**
   * The pair still lacks its last day, or it would not be named, and the file of now holds it (7,
   * "A2"). Whether a copy began does not matter, nor whether "try again" is offered too: while Emby
   * refuses another account of the work, that one never comes to its copies.
   */
  const lastDayIsThere = (emby: AccountOn<'emby'>) =>
    work.kind === 'end_emby' &&
    history.ready &&
    holdsLastDay(emby, history.made_at, passedAt(world, work, emby));
  const copyIsPossible = !it.open && !it.last_copies.length && filesCurrent(world);
  /** The pairs that the answer `copy` copies now. */
  const toCopy = pairs.filter(
    ({ emby, jellyfin }) =>
      copyIsPossible &&
      mayBeNamed(it, emby) &&
      mayBeNamed(it, jellyfin) &&
      jellyfin.is_on &&
      ((copyBegan && !pairCopied(emby, jellyfin).counts) || lastDayIsThere(emby)),
  );
  const refusal = checking
    ? refuse('result_unknown')
    : (work.facts.stopped ?? refuse('unexpected'));
  const answers: AnswerOf<'work_stopped'>[] = [];
  // An account that was already there is never settled by reading (D).
  if ((checking || no_result) && work.code !== 'account_not_new') answers.push('check');
  if (canAgain) answers.push('again');
  if (canAgain && NAME_CODES.includes(refusal.code)) answers.push('another_name');
  if (toCopy.length) answers.push('copy');
  answers.push('leave');
  // What a make or a move made and did not finish has its account; what a message was for, too.
  const half = jellyfinOf(it).filter(
    (account) =>
      inSlots(account, makes) ||
      (work.kind === 'send_login' && work.facts.asked.account === account.id),
  );
  const need: StoppedNeed = {
    code: 'work_stopped',
    about: { kind: 'person', person_id: person.id },
    facts: {
      work_id: work.id,
      kind: work.kind,
      refusal,
      accounts: [...left.accounts, ...half].map((account) => accountFact(account)),
      to_make: refusedNames(person, refusal),
      pairs: pairs.map(({ emby, jellyfin }) => pairFact(emby, jellyfin)),
      to_copy: toCopy.map(({ emby, jellyfin }) => pairFact(emby, jellyfin)),
    },
    answers,
  };
  return {
    need,
    slots: [...makes, ...unexplainedSlots(work, steps)],
    made_unknown: mayFill(it, work, slotsWithoutResult(work, steps)),
  };
}

/**
 * Whether a free slot of theirs may be free only because the account that this work makes in one of
 * these slots is not linked yet. A make fills nothing but free slots. A move also makes accounts
 * beside an Emby account, in a slot that is not free, and those say nothing about a free one.
 *
 * DECISION: free is every slot without an account, not only those that the plan covers next: an
 * account in any slot counts for the number that they may have.
 */
const mayFill = (it: Situation, work: Work, slots: readonly Slot[]): boolean =>
  slots.length > 0 &&
  (work.kind === 'make' || slots.some((slot) => it.by_plan.empty.includes(slot)));

function refusedNames(
  person: Person,
  refusal: StoppedNeed['facts']['refusal'],
): readonly SlotToMake[] {
  switch (refusal.code) {
    case 'name_taken':
    case 'name_appeared':
    case 'name_is_member':
      return [{ slot: refusal.facts.slot, name: refusal.facts.name }];
    case 'name_not_valid':
      return toMake(person, [refusal.facts.slot]);
    default:
      return [];
  }
}

// --- the questions about one person -----------------------------------------------------------

/** Whether open work will still send the login of this account. */
function willBeSent(it: Situation, account: Account): boolean {
  if (!it.open) return false;
  if (it.open.kind === 'send_login') return it.open.facts.asked.account === account.id;
  const item = asksToMake(it.open).findIndex((asked) => asked?.slot === account.slot);
  if (item < 0) return false;
  const message = lastAttempts(it.world, it.open).find(
    (step) => step.action === 'send_login' && step.facts.item === item,
  );
  // Somebody without Discord has no message step (D).
  if (!message) return it.person.discord_id !== null;
  return message.state === 'waiting' || message.state === 'sent';
}

function loginNeeds(it: Situation, stopped: readonly Stopped[]): readonly Need[] {
  const { world, person } = it;
  const { settings, logins } = world.records;
  const unfinishedMakes = it.work.filter(
    (work) => work === it.open || stopped.some(({ need }) => need.facts.work_id === work.id),
  );
  return jellyfinOf(it).flatMap((account): Need[] => {
    const login = logins.find((kept) => kept.account_id === account.id);
    if (!login || willBeSent(it, account)) return [];
    const set_up = account.set_up_at !== null;
    // DECISION: until the account is set up its login is neither sent nor shown (C). While the make
    // that can finish it is open or asked about, that is the question. Otherwise the login is still
    // asked about, so that it is never kept in silence.
    if (!set_up && unfinishedMakes.some((work) => makesSlot(work, account.slot))) return [];
    const may_be_messaged = mayBeMessaged(person, settings.plans, settings.discord).may;
    const send =
      may_be_messaged &&
      set_up &&
      !it.open &&
      mayBeNamed(it, account) &&
      inSlots(account, it.slots.covered);
    const answers: AnswerOf<'login_undelivered'>[] = ['received'];
    if (set_up) answers.unshift('show');
    if (send) answers.unshift('send');
    return [
      {
        code: 'login_undelivered',
        about: { kind: 'person', person_id: person.id },
        facts: {
          account: accountFact(account),
          // No work is sending it, so what became of that message is not known (G).
          state: login.state === 'sending' ? 'unknown' : login.state,
          may_be_messaged,
        },
        answers,
      },
    ];
  });
}

/**
 * The questions about one person as their own page shows them: a shared question is about them alone
 * (F). In the order of `QUESTION_CODES`.
 *
 * DECISION: a question is not asked while open work of theirs carries out its answer, as F says for
 * `accounts_owed` and `login_undelivered`; and while any work of theirs is open, the answers that
 * need new work are left out, because they are refused as `busy`.
 */
export function needsOf(it: Situation): readonly Need[] {
  const { world, person, by_plan } = it;
  const { records } = world;
  const about = { kind: 'person', person_id: person.id } as const;
  const free = !it.open;
  const doing = it.open?.kind;
  const stopped = stoppedOf(it);
  const needs: Need[] = [...loginNeeds(it, stopped)];

  // With two plan roles nothing that follows from a plan is asked: the notice stands in its place.
  const unclear = hasTwoPlans(it);
  const could = unclear ? [] : couldTurnOn(it, by_plan);
  const again = could.filter((account) => account.off_by === 'plan');
  const turnOn = free ? (['turn_on', 'leave'] as const) : (['leave'] as const);
  if (again.length) {
    if (doing !== 'turn_on' && !isLeft(it, 'qualifies_again'))
      needs.push({
        code: 'qualifies_again',
        about,
        facts: { accounts: again.map((account) => accountFact(account)) },
        answers: turnOn,
      });
  } else if (!it.accounts.some((account) => isOn(it, account))) {
    // DECISION: what was on on a server that is not connected does not count as on, because nobody
    // knows. Somebody who has nothing else is asked nothing: the screen shows it on the account.
    const off = could.filter((account) => account.off_by === null);
    if (off.length && doing !== 'turn_on' && !isLeft(it, 'paid_but_off'))
      needs.push({
        code: 'paid_but_off',
        about,
        facts: { accounts: off.map((account) => accountFact(account)) },
        answers: turnOn,
      });
  }

  const loss = unclear ? null : lossOf(it);
  const why = loss && whyAsked(it, loss);
  if (
    loss?.accounts.some((account) => account.is_on) &&
    why &&
    doing !== 'turn_off' &&
    !isLeft(it, 'lost_plan')
  ) {
    const turnOff = planIsUnclear(it) ? [] : (['turn_off'] as const);
    needs.push({
      code: 'lost_plan',
      about,
      facts: {
        why,
        accounts: loss.accounts.map((account) => accountFact(account)),
        free_turns_on: freeTurnsOn(it.accounts, records.settings).map((account) =>
          accountFact(account),
        ),
        plan_was: planName(records, person.plan_was),
        plan: planName(records, person.plan),
      },
      answers: free ? ['give_free', ...turnOff, 'leave'] : ['leave'],
    });
  }

  const { allowed, in_use, room } = by_plan;
  // Without a plan there is no room, and no slot is covered.
  const owed = room.length > 0 && !unclear;
  const about_these = slotsAskedAbout(it, stopped);
  const to_fill = room.filter((slot) => !about_these.includes(slot));
  if (
    owed &&
    allowed &&
    to_fill.length &&
    !world.unanswered &&
    doing !== 'make' &&
    !isLeft(it, 'accounts_owed')
  ) {
    // Nobody can sign in while Jellyfin is not connected, so the template is not what is missing.
    const blocked = records.settings.jellyfin.connected ? cannotMake(records) : null;
    needs.push({
      code: 'accounts_owed',
      about,
      facts: {
        allowed,
        has: in_use.length,
        to_make: toMake(person, to_fill),
        blocked,
        held: isHeld(it, 'make'),
      },
      answers: free && makingIsOffered(it) ? ['make_accounts', 'leave'] : ['leave'],
    });
  }

  /**
   * Not for a free slot alone while it is not known whether their account was made (7, "Sketch
   * check"): an account is linked only once it is known, so the free slot may be that very one. Any
   * make counts, and a move only for the free slot that it fills.
   * DECISION: `name_appeared` does not count. That make has a result: the account is not the one that
   * was sent, so it may be anybody's, and whose it is is the question.
   */
  const filling = it.open ? asksToMake(it.open).flatMap((asked) => asked?.slot ?? []) : [];
  const may_be_made =
    (it.open && mayFill(it, it.open, filling)) || stopped.some(({ made_unknown }) => made_unknown);
  if (world.unanswered && ((owed && !may_be_made) || hasGuess(it)))
    needs.push({
      code: 'whose_account',
      about,
      facts: {
        unanswered: world.unanswered,
        guesses: guessesAbout(it),
        making_paused: isMaking(records),
      },
      answers: ['go_to_matches'],
    });
  return [...needs, ...stopped.map(({ need }) => need)];
}

/**
 * Whom the People list shows (H), given all the questions of this moment. Whoever is not on it has a
 * name that nobody can see, so it does not count as in use either (7, "Sketch check").
 *
 * DECISION: somebody who is not in Discord and has no account, no work and no question is left out.
 * That is what stays when the account of a person made from it is given to somebody else.
 */
export function listed(world: World, needs: readonly Need[]): readonly Person[] {
  const { people, work } = world.records;
  const open = work.filter(({ finished_at }) => finished_at === null);
  const asked = new Set<PersonId>(open.map(({ person_id }) => person_id));
  for (const { about } of needs)
    if (about.kind === 'person') asked.add(about.person_id);
    else if (about.kind === 'people') about.people.forEach((id) => asked.add(id));
  return people.filter(
    ({ id, discord_id }) => discord_id !== null || world.accounts.has(id) || asked.has(id),
  );
}

/**
 * What "leave it" holds for a question that is asked about this person now, or null: the text that
 * `isLeft` compares with. Task 3.2 wraps it into `LeftHolds`.
 */
export function leftFor(
  input: PeopleInput,
  { person_id, question, work_id }: Parameters<LeftHolds>[1],
): PlainText | null {
  const person = input[0].people.find((one) => one.id === person_id);
  if (!person) return null;
  const it = situationOf(worldOf(...input), person);
  const asked = needsOf(it).some(
    (need) =>
      need.code === question && (need.code !== 'work_stopped' || need.facts.work_id === work_id),
  );
  if (!asked) return null;
  return question === 'work_stopped' ? String(work_id) : leaveFact(it, question);
}

/**
 * The open guesses about this person, an exact same-name match first (7, "2.2 review"). DECISION: a
 * same-name match gets the reason `username_alike`: names that are equal letter for letter are equal
 * without case and punctuation too. It is never a newcomer's (H).
 */
export const guessesAbout = ({ world, person }: Situation): readonly Guess[] =>
  [
    ...world.matches.same_name.map((match): Guess => ({
      ...match,
      reasons: ['username_alike'],
      newcomer_since: null,
    })),
    ...world.matches.guesses,
  ].filter((guess) => guess.person_id === person.id);
/** One of these guesses is asked: for an account that is on, and they qualify or lost their plan. */
const isAsked = ({ person }: Situation, guesses: readonly Pick<Guess, 'account'>[]) =>
  (person.qualifies || (person.keep === 'plan' && person.ever_qualified)) &&
  guesses.some(({ account }) => account.is_on && account.missing_since === null);
const hasGuess = (it: Situation) => isAsked(it, guessesAbout(it));
/** The home page counts same-name matches and does not list them (7, "2.2 second review"). */
const hasGuessOfTheirOwn = (it: Situation) =>
  isAsked(
    it,
    it.world.matches.guesses.filter((guess) => guess.person_id === it.person.id),
  );

/**
 * Whether a switch still acts by itself on a change that was seen at this time: it was turned on
 * before the change, and the change is less than a day old (7, "3.1 and 3.2 reviews"). Automation
 * and `lost_plan` both ask this, so that one of them always has the change, and never both.
 *
 * A switch whose start time cannot be read acts on nobody. DECISION: that is every text that does not
 * begin like the times that are saved, because `Date.parse` takes `0` for a year.
 */
export function stillActs({ records, now }: World, which: Switch, seen_at: Time): boolean {
  const { on_since } = records.settings.switches[which];
  return (
    on_since !== null &&
    /^\d{4}-\d\d-\d\dT/.test(on_since) &&
    between(on_since, seen_at) > 0 &&
    between(seen_at, now) < ACTS_WITHIN
  );
}

/**
 * Whether this change of a person is used up: there is automatic work of that kind for it, or for a
 * newer one (7, "3.1 and 3.2 reviews"). What was decided about a newer change is not undone because
 * of an older one that comes back into view. Work of the owner's has no occasion and uses up none.
 * Asked by automation and by `lost_plan`, like `stillActs`.
 */
export const isUsed = (work: readonly Work[], which: Switch, seen_at: Time): boolean =>
  work.some(
    ({ kind, occasion }) => kind === which && occasion !== null && between(seen_at, occasion) >= 0,
  );

/**
 * Whether the owner's "leave it" for `lost_plan` uses this change of a person up: it had been seen when
 * he answered, whichever loss the answer was about (7, "3.1 and 3.2 reviews"). A plan that became
 * smaller is hidden while a required role is missing, and comes into view when the role is back. Then
 * he is asked. What is seen after his answer is new. Asked by automation and by `lost_plan`.
 *
 * DECISION: seen is the time at which the reading began, as for every change. What a reading finds that
 * was under way when he answered counts as seen, so he is asked about it and nothing is turned off.
 */
export const isAnswered = ({ answers }: World, person_id: PersonId, seen_at: Time): boolean =>
  (answers.get(person_id) ?? []).some(
    ({ question, at }) => question === 'lost_plan' && between(seen_at, at) >= 0,
  );

/** Why `lost_plan` is asked now, or null while it is not. */
function whyAsked(it: Situation, loss: Loss) {
  if (loss.why === 'roles_changed') return 'roles_changed';
  if (isHeld(it, 'turn_off')) return 'held';
  // Switch 2 acts once on each change (F, "An occasion").
  const automaticActs =
    stillActs(it.world, 'turn_off', loss.since) &&
    !isUsed(it.work, 'turn_off', loss.since) &&
    !isAnswered(it.world, it.person.id, loss.since);
  return loss.confirmed && !automaticActs ? 'late' : null;
}

const isHeld = (it: Situation, kind: 'make' | 'turn_off') =>
  it.work.some((work) => work.state === 'held' && work.kind === kind);
const isMaking = (records: RecordsView) => records.settings.switches.make.on_since !== null;
const planName = (records: RecordsView, id: PlanId | null) =>
  records.settings.plans.plans.find((plan) => plan.id === id)?.name ?? null;

// --- the questions of the whole app -----------------------------------------------------------

/** Everything that waits for the owner (F), with each shared question once. */
export const questions: Questions = (...input) => {
  const world = worldOf(...input);
  const { records } = world;
  const needs: Need[] = [...backupNeeds(world)];
  const together = {
    held: [] as PersonId[],
    roles_changed: [] as PersonId[],
    many_new: [] as PersonId[],
    // DECISION: nobody with a question about a guess of their own is counted here again, nor
    // somebody with two plan roles, who is left out of every question about several people. A
    // same-name match of theirs is on their own page.
    whose_account: [] as PersonId[],
  };
  /** The shared questions about a lost plan in which somebody can be turned off now. */
  const canTurnOff = new Set<string>();
  for (const person of records.people) {
    const it = situationOf(world, person);
    const { id } = person;
    for (const need of needsOf(it)) {
      if (need.code === 'lost_plan' && need.facts.why !== 'late') {
        together[need.facts.why].push(id);
        if (!planIsUnclear(it)) canTurnOff.add(need.facts.why);
      } else if (need.code === 'whose_account' && !hasGuessOfTheirOwn(it)) {
        if (!hasTwoPlans(it)) together.whose_account.push(id);
      }
      // Asked exactly when `accounts_owed` is on their own page, because that is what "leave it"
      // leaves. So not while matching has an unanswered account: making is paused then.
      else if (need.code === 'accounts_owed' && need.facts.held) together.many_new.push(id);
      else needs.push(need);
    }
  }
  for (const why of ['held', 'roles_changed'] as const)
    if (together[why].length)
      needs.push({
        code: 'lost_plan',
        about: { kind: 'people', people: together[why] },
        facts: { why, accounts: [], free_turns_on: [], plan_was: null, plan: null },
        answers: canTurnOff.has(why) ? ['turn_off', 'leave', 'open_one'] : ['leave', 'open_one'],
      });
  if (together.many_new.length)
    needs.push({
      code: 'many_new',
      about: { kind: 'people', people: together.many_new },
      facts: {},
      answers: ['leave', 'open_one'],
    });
  if (world.unanswered && (together.whose_account.length || isMaking(records)))
    needs.push({
      code: 'whose_account',
      about: { kind: 'people', people: together.whose_account },
      facts: {
        unanswered: world.unanswered,
        guesses: [],
        making_paused: isMaking(records),
      },
      answers: ['go_to_matches'],
    });
  return needs.sort((a, b) => QUESTION_CODES.indexOf(a.code) - QUESTION_CODES.indexOf(b.code));
};

/**
 * DECISION: `backup_stuck` is not asked about a server that is not connected, because no file is
 * made for it (I); nor while the file is being made; nor about a file that was never made, which has
 * no age: Setup names the part that is missing (B).
 */
function backupNeeds({ records, backups, now }: World): readonly Need[] {
  return (['jellyfin', 'emby_history'] as const).flatMap((file): Need[] => {
    const { running, last_good_at } = backups[file];
    const server = file === 'jellyfin' ? 'jellyfin' : 'emby';
    if (!records.settings[server].connected) return [];
    const attempt = file === 'jellyfin' ? backups.jellyfin.attempt : null;
    const about = { kind: 'app' } as const;
    if (attempt?.uncertain)
      return [
        {
          code: 'backup_stuck',
          about,
          facts: { file, attempt: attempt.id, last_good_at },
          // No other backup is asked for while this one has no result.
          answers: ['release'],
        },
      ];
    if (running || last_good_at === null || between(last_good_at, now) <= FILE_TOO_OLD) return [];
    return [
      {
        code: 'backup_stuck',
        about,
        facts: { file, attempt: null, last_good_at },
        answers: ['run'],
      },
    ];
  });
}

// --- facts without an answer ------------------------------------------------------------------

/** The facts on a person that ask nothing (F, "Notices without an answer"). */
export function noticesOf(it: Situation): readonly Notice[] {
  const { person, accounts, world } = it;
  const { plans } = world.records.settings;
  const says = whoQualifies(person, plans);
  const notices: Notice[] = [];
  const add = (code: Notice['code'], about: readonly Account[] = [], names: PlainText[] = []) =>
    notices.push({ code, accounts: about.map((account) => accountFact(account)), plans: names });
  const addFor = (code: Notice['code'], about: readonly Account[]) => {
    if (about.length) add(code, about);
  };
  addFor(
    'protected_no_move',
    accounts.filter((account) => isProtected(account, world.records.settings)),
  );
  if (says.state === 'not_known')
    add(
      'two_plan_roles',
      [],
      plans.plans.filter((plan) => says.plans.includes(plan.id)).map((plan) => plan.name),
    );
  if (says.state === 'no' && says.plan !== null) add('required_role_missing');
  if (person.discord_id !== null && !person.in_server) add('left_discord');
  if (it.open?.state === 'checking') add('work_checking');
  if (it.last_copies.length) {
    const ids = it.last_copies.flatMap(pairsOf).flatMap((pair) => [pair.emby, pair.jellyfin]);
    add(
      'last_copy_waiting',
      accounts.filter((account) => ids.includes(account.id)),
    );
  }
  addFor(
    'account_missing',
    accounts.filter((account) => account.missing_since !== null),
  );
  addFor(
    'account_off_elsewhere',
    accounts.filter((a) => !a.is_on && a.off_by === null && a.missing_since === null),
  );
  return notices;
}
