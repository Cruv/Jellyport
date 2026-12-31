/**
 * Automation (decision F of docs/rewrite/design/04-architecture.md): the only part of the app that
 * acts without the owner's tap. After a reading it decides who is owed accounts (switch 1) and who
 * is to be turned off (switch 2), and writes that down as work. It sends nothing itself: the engine
 * does the work, and asks for the reason again before every request.
 *
 * - It acts only on a change that a reading saw after the switch was turned on, once for each.
 * - When many people are affected in a day nobody is touched: the work is held and the owner asked.
 * - Who qualifies, what was lost and what was left alone is asked in `server/people/`. None of those
 *   rules is written here a second time.
 */
import type {
  Occasion,
  PeopleInput,
  Records,
  RecordsView,
  RunAutomation,
  RunWork,
  Work,
  WorkAsked,
} from './contracts.js';
import type { PersonId, Switch, Time } from './http/answers.js';
import type { PassedOverCode } from './http/codes.js';
import { whoQualifies } from './people/facts.js';
import {
  hasTwoPlans,
  isAnswered,
  isLeft,
  isUsed,
  lossOf,
  situationOf,
  slotsAskedAbout,
  stillActs,
  worldOf,
  type Situation,
} from './people/questions.js';
import { endWithCode } from './work/engine.js';

/** When more people than this are affected in a day, the owner is asked first (F, "Pause"). */
const MOST_IN_A_DAY = 3;
const DAY_MS = 24 * 60 * 60_000;
const KINDS = ['turn_off', 'make'] as const satisfies readonly Switch[];

export interface AutomationOptions {
  readonly records: Pick<Records, 'view' | 'change'>;
  /** From `server/main.ts` (J). No default. Then nothing is decided and nothing is saved. */
  readonly observe_only: boolean;
  /** Tells the engine that there is work. */
  readonly run_work: RunWork;
  /** How many accounts in "Whose account?" have no answer now, from the matching (F). */
  readonly unanswered: () => number;
  /** For tests. */
  readonly now?: () => number;
  /** One line with a code and the kind of an error. Never its text, a name or an ID. */
  readonly log?: (line: string) => void;
}

/** What is asked for. Neither ever has a typed name, and a turn-off is always the plan's (F). */
type Asked =
  | { readonly kind: 'make'; readonly asked: WorkAsked['make'] }
  | { readonly kind: 'turn_off'; readonly asked: WorkAsked['turn_off'] };

/** What follows from one change of a person, whether or not that change was used before. */
interface Owed {
  readonly person_id: PersonId;
  readonly occasion: Occasion;
  readonly work: Asked;
  /** `wait`: a loss that is not confirmed yet. A code: it is passed over with it. */
  readonly then: 'act' | 'wait' | PassedOverCode;
}

/**
 * Made before the readings are started. What it gives is called after each complete reading that
 * began by itself (`on_read`), whichever service was read. It never rejects: a failure is one line
 * in the log, and what it was about is looked at again after the next reading.
 */
export function createAutomation(options: AutomationOptions): RunAutomation {
  const { records, observe_only, run_work } = options;
  const now = options.now ?? Date.now;
  const log = options.log ?? ((line: string) => console.error(line));
  /** DECISION: the last whole reading of an earlier process. By itself it is no reason to act. */
  const before_start = records.view().readings.discord?.started_at ?? null;

  /** What fails for one person, or for one switch, does not stop the others. */
  function alone<T>(what: string, look: () => T, otherwise: T): T {
    try {
      return look();
    } catch (error) {
      const kind = error instanceof Error ? error.name : 'unknown';
      log(`unexpected automation/${what} ${kind}`);
      return otherwise;
    }
  }

  /**
   * Whether the records say who pays now. Not after a reading that failed, above all while a chosen
   * role is missing, nor before the first one with another server or other roles (F).
   */
  function isKnown({ settings, readings: { discord } }: RecordsView): boolean {
    return (
      settings.discord.on &&
      settings.discord.server_id !== null &&
      discord !== null &&
      discord.code === null &&
      discord.baseline_at !== null &&
      discord.started_at !== before_start
    );
  }

  /** Returns whether the engine has something to do. */
  function decide(kind: Switch, view: RecordsView): boolean {
    const { on_since } = view.settings.switches[kind];
    const at = new Date(now()).toISOString();
    const world = worldOf(view, ...NOTHING_ELSE, at);
    const makingWaits = kind === 'make' && options.unanswered() > 0;
    /**
     * DECISION: nobody can say what these are owed, because looking at them threw. They count for the
     * pause, and nothing is done about them.
     */
    const unclear = new Set<PersonId>();
    const owed = new Map<PersonId, Owed>();
    /** Nobody knows what these are owed until Discord is put right. */
    const two_plans = new Set<PersonId>();
    // While the switch is off nobody is owed anything, and what is still held is passed over.
    for (const person of on_since === null ? [] : view.people) {
      const judge = () => {
        const it = situationOf(world, person);
        if (hasTwoPlans(it)) two_plans.add(person.id);
        const found = kind === 'make' ? accountsFor(it, makingWaits) : turnOffFor(it);
        if (found) owed.set(person.id, found);
        return true;
      };
      if (!alone(kind, judge, false)) unclear.add(person.id);
    }

    // Held work whose reason is gone first: nobody has to wait behind it.
    const held = view.work.filter((work) => {
      if (work.state !== 'held' || work.kind !== kind) return false;
      if (unclear.has(work.person_id)) return true;
      // It stays as it is, and nobody has to wait behind it. A bot that gives the new role before it
      // takes the old one away must not end the pause (7, "3.1 and 3.2 reviews").
      if (two_plans.has(work.person_id)) return false;
      const code = goneFor(owed.get(work.person_id));
      return code === null || !passOver(work, code);
    });

    // Only a change that began after the switch was turned on (F). DECISION: and only within a day of
    // it. An account that is linked or unlinked much later is a matter for the owner, who is asked
    // (7, "3.1 and 3.2 reviews"). What is held already is not touched by this.
    const isPending = ({ then }: Owed) => then === 'act' || then === 'wait';
    const open = [...owed.values()].filter(
      (one) =>
        !isUsed(world.work.get(one.person_id) ?? [], kind, one.occasion) &&
        stillActs(world, kind, one.occasion) &&
        // Only what would act: that the owner left this very loss is still written down.
        !(kind === 'turn_off' && isPending(one) && isAnswered(world, one.person_id, one.occasion)),
    );
    const affected = new Set([
      ...open.filter(isPending).map((one) => one.person_id),
      ...held.map((work) => work.person_id),
      ...actedOn(view, kind, at),
      ...unclear,
    ]);
    const hold = held.length > 0 || affected.size > MOST_IN_A_DAY;
    const written = open.map((one) => write(one, hold));
    return written.includes(true) && !hold;
  }

  function passOver(work: Work, code: PassedOverCode): boolean {
    const pass = () => {
      records.change((change) => endWithCode(change, work, { state: 'done', code }));
      return true;
    };
    return alone(work.kind, pass, false);
  }

  /**
   * One change for each person, so that a stop of the app leaves nobody half decided. Nothing waits
   * between the view that was decided from and this. True if work was written that is to be done.
   */
  function write({ person_id, occasion, work, then }: Owed, hold: boolean): boolean {
    if (then === 'wait') return false;
    const passed = then === 'act' ? null : then;
    const save = () =>
      records.change((change) => {
        const created = change.createWork({
          ...work,
          person_id,
          by: 'automatic',
          occasion,
          // What is passed over never waits for its turn either.
          held: hold || passed !== null,
        });
        // DECISION: `busy`, other work of theirs is under way, so they are not written down, also when
        // the others are held. Each reading looks again within the day, and then acts on them alone if
        // nobody is held by then. After the day the owner is asked (7, "3.1 and 3.2 reviews").
        if (created.how !== 'created') return false;
        if (passed) endWithCode(change, created.work, { state: 'done', code: passed });
        return passed === null;
      });
    return alone(work.kind, save, false);
  }

  // Nothing in here waits, so two calls are never in it at the same time.
  return async () => {
    if (observe_only) return;
    const decided = KINDS.map((kind) =>
      alone(
        kind,
        () => {
          const view = records.view();
          return isKnown(view) && decide(kind, view);
        },
        false,
      ),
    );
    if (decided.includes(true)) alone('run_work', run_work, undefined);
  };
}

// --- what somebody is owed ---------------------------------------------------------------------

/** Switch 1: the accounts of the plan, for somebody who pays and has none (F, "Make accounts"). */
function accountsFor(it: Situation, makingWaits: boolean): Owed | null {
  const { person, accounts, by_plan, work, world } = it;
  const occasion = person.qualifies_changed_at;
  if (occasion === null || !person.qualifies) return null;
  // Two plan roles leave the saved plan as it was.
  if (whoQualifies(person, world.records.settings.plans).state !== 'yes') return null;
  // On, off or missing.
  if (accounts.length > 0) return null;
  /**
   * DECISION: when the owner asked for their accounts himself since, or is still asked about an
   * earlier make, the change is his: an account may be there already, and what he answers there must
   * not start a make by itself.
   */
  const isHis =
    slotsAskedAbout(it).length > 0 ||
    work.some(({ kind, by, created_at }) => {
      return (kind === 'make' || kind === 'move') && by === 'owner' && created_at >= occasion;
    });
  return {
    person_id: person.id,
    occasion,
    work: {
      kind: 'make',
      asked: { accounts: by_plan.room.map((slot) => ({ slot, typed_name: null })) },
    },
    then: isLeft(it, 'accounts_owed')
      ? 'left_alone'
      : isHis
        ? 'changed'
        : makingWaits
          ? 'matching_open'
          : 'act',
  };
}

/** Switch 2: the accounts that a lost or a smaller plan leaves uncovered (F, "Turn off"). */
function turnOffFor(it: Situation): Owed | null {
  const { person } = it;
  const loss = lossOf(it);
  // After a new baseline nobody knows what was lost. They do not count for the pause either, also when
  // their plan role changes while they do not qualify.
  if (!loss || loss.why === 'roles_changed' || hasTwoPlans(it)) return null;
  const occasion = loss.why === 'plan_gone' ? person.qualifies_changed_at : person.plan_changed_at;
  // A loss that names nothing is none: it is not counted, and nothing is held for it.
  if (occasion === null || !loss.accounts.length) return null;
  const isOn = loss.accounts.some((account) => account.is_on);
  if (!loss.confirmed && !isOn) return null;
  return {
    person_id: person.id,
    occasion,
    work: {
      kind: 'turn_off',
      asked: { accounts: loss.accounts.map(({ id }) => id), because: 'plan' },
    },
    /**
     * DECISION: when all of them are off already, the change is used up. If somebody else turns one
     * on later, the owner is asked, and this app does not undo it because of an old change.
     */
    then: !loss.confirmed
      ? 'wait'
      : isLeft(it, 'lost_plan')
        ? 'left_alone'
        : isOn
          ? 'act'
          : 'changed',
  };
}

/**
 * Why held work is passed over, or null while they are owed anything for this switch. A newer change
 * releases nobody: `createWork` ends the older held work when the newer one is written, held as well,
 * because somebody is held at that moment (7, "3.1 and 3.2 reviews"). While accounts have no answer the
 * work of switch 1 stays held (7, "2.2 and 2.3 builds").
 */
function goneFor(owed: Owed | undefined): PassedOverCode | null {
  if (!owed) return 'changed';
  return owed.then === 'left_alone' || owed.then === 'changed' ? owed.then : null;
}

// --- a day -------------------------------------------------------------------------------------

const isRecent = (time: Time, at: Time) => Date.parse(at) - Date.parse(time) < DAY_MS;

/**
 * Whom this switch acted on in the last day. Not whoever was passed over, nor held work that the
 * owner ended: nothing was sent for them.
 */
function actedOn({ work, steps }: RecordsView, kind: Switch, at: Time): readonly PersonId[] {
  const sent = new Set(
    steps
      .filter((step) => step.sent_at !== null && isRecent(step.sent_at, at))
      .map((s) => s.work_id),
  );
  return work
    .filter((one) => {
      if (one.kind !== kind || one.occasion === null || one.state === 'held') return false;
      if (sent.has(one.id)) return true;
      if (one.by !== 'automatic' || one.code === 'stopped_by_owner') return false;
      if (one.state === 'done' && one.code !== null) return false;
      return one.finished_at === null || isRecent(one.finished_at, at);
    })
    .map((one) => one.person_id);
}

/**
 * What the rules want besides the records and do not look at here.
 * CONTRACT: `server/work/access.ts` has the same constant for the same reason. `lossOf`, `isLeft` and
 * `slotsAskedAbout` take a whole `Situation`; one exported "nothing else" beside `worldOf` would do.
 */
const NOTHING_ELSE = (() => {
  const no_file = { ready: false, reason: 'no_file', last_good_at: null } as const;
  const nightly = {
    at: { hour: 0, minute: 0 },
    next_run_at: null,
    running: false,
    last_good_at: null,
    code: null,
  } as const;
  const jellyfin = {
    ...nightly,
    last_made_at: null,
    last_read_at: null,
    attempt: null,
    cleans_up: false,
    left_over: 0,
  };
  return [
    { same_name: [], guesses: [], fits_several: [], rest: [] },
    { history: no_file, known_history: [], items: no_file },
    { helper: false, folder: false, jellyfin, emby_history: nightly, own_copy: null },
  ] as const satisfies readonly [PeopleInput[1], PeopleInput[2], PeopleInput[3]];
})();
