/**
 * The work engine (D of docs/rewrite/design/04-architecture.md): takes work that was written down
 * and does one step at a time. Always in this order: look again at what the step is about, commit it
 * as `sent`, send once, commit what came of it. A result that is not known is settled by reading and
 * is never sent again.
 *
 * It knows no action by itself. What the steps of a kind of work are is a `WorkPlan`; how one action
 * is checked, sent and settled are its `StepRules`. Both only read and answer. Every commit is made
 * here, and nothing is sent while a transaction is open.
 */
import { isDeepStrictEqual } from 'node:util';
import type {
  Login,
  NothingSent,
  NotSentCode,
  Outcome,
  Records,
  RecordsChange,
  RecordsRead,
  Result,
  RunWork,
  Sent,
  Step,
  StepFacts,
  StepKey,
  StepOf,
  StepRef,
  StepTargets,
  Target,
  Work,
  WorkAsked,
  WorkOf,
} from '../contracts.js';
import type {
  NewAccount,
  Refusal,
  Service,
  StepAction,
  WorkId,
  WorkKind,
} from '../http/answers.js';
import type { NameCode, PassedOverCode, WorkCode } from '../http/codes.js';
import { accountFact } from '../people/facts.js';
import { refuse } from '../refuse.js';

// =============================================================================================
// What a kind of work and an action say about themselves
// =============================================================================================

/** One step of a piece of work. `n` never changes its meaning while the work exists. */
export interface PlannedStep {
  readonly n: number;
  readonly action: StepAction;
  /** The place in what was asked for (`WorkAsked`). */
  readonly item: number;
}

/** The work cannot go on now. Nothing was sent. */
export type Halt =
  /** A read failed. It is tried again for up to an hour, then the work stops with this code. */
  | {
      readonly how: 'wait';
      readonly for: Service;
      readonly refusal: Refusal<WorkCode>;
      /** For a message, which never stops the work: what is written when the hour is over. */
      readonly give_up?: NothingToSend;
    }
  /** `passed`: how automatic work ends that has sent nothing and whose reason is gone (F). */
  | {
      readonly how: 'stop';
      readonly refusal: Refusal<WorkCode>;
      readonly passed?: PassedOverCode;
    }
  /** The work waits for the next Emby file (D). See `WorkPlan.goes_on`. */
  | { readonly how: 'wait_for_file' };

/** The step ends without a request: a message that a check refused, or an account as wanted. */
export interface NothingToSend {
  readonly how: 'nothing_to_send';
  /** Must end the step, with `refuseMessage` or with `settleStep` and `already`. */
  write(change: RecordsChange, key: StepKey): void;
  /** Set if the work stops with it. */
  readonly stops?: Refusal<WorkCode>;
}

/** What came of a request, and what is written about it in the same commit. */
export interface Ended<A extends StepAction> {
  readonly how: 'ended';
  readonly outcome:
    | Sent<Outcome<StepFacts[A]>>
    | { readonly state: 'already'; readonly target: StepTargets['turn_on' | 'turn_off'] };
  /** The account, its login and the history line that belong to it. After `settleStep`. */
  write?(change: RecordsChange, key: StepKey): void;
  /** Set if the work stops with it, whatever the state of the step: a copy that is not clean. */
  readonly stops?: Refusal<WorkCode>;
}

/** Nothing was sent after all. `because` as it came; `then` as if the check had said so. */
export interface NotSent {
  readonly how: 'not_sent';
  readonly because: NothingSent;
  readonly then: Halt | NothingToSend;
}

/** The check passed. */
export interface Send<A extends StepAction> {
  readonly how: 'send';
  readonly target: StepTargets[A];
  readonly facts: StepFacts[A];
  readonly login: A extends 'make_account' ? Login : null;
  /** Written in the commit before sending, and taken back if nothing was sent. */
  mark?(change: RecordsChange): void;
  unmark?(change: RecordsChange): void;
  /**
   * Sends once. Called once, outside any transaction. An error counts as "not known". Null: the app
   * is closing and the step stays `sent`, to be settled by reading at the next start (a copy).
   */
  send(step: StepRef<A>): Promise<Ended<A> | NotSent | null>;
}

export interface StepContext {
  readonly records: RecordsRead;
  readonly work: Work;
  readonly key: StepKey;
  readonly item: number;
  /**
   * No new write starts any more: the owner stopped the work (`reason` is `owner`), or the app is
   * closing (`closing`). Only an action that is `stoppable` is ever stopped by the owner.
   */
  readonly stop: AbortSignal;
}

/** Everything about one action. */
export interface StepRules<A extends StepAction> {
  readonly lane: 'copying' | 'other';
  /** Steps that do not wait for the one before them: turning on and off. */
  readonly independent?: boolean;
  readonly stoppable?: boolean;
  first_facts(item: number): StepFacts[A];
  /**
   * What the check relies on in our own records, as plain data. It is read before the check and
   * again in the commit before sending. If it is different then, the check starts again.
   */
  relies_on(records: RecordsRead, work: Work, item: number): unknown;
  /**
   * Step 1 of D: reads the target and the reason again. It sends nothing and writes nothing.
   * `look_again`: what it read changed while it was reading.
   */
  check(
    context: StepContext,
  ): Promise<Send<A> | NothingToSend | Halt | { readonly how: 'look_again' }>;
  /**
   * Settles a step that is `unknown`, by reading. Never `refused`, and never sent again. Left out for
   * a private message, which cannot be read and on which nothing waits.
   */
  settle?(step: StepOf<A> & { readonly state: 'unknown' }, records: RecordsRead): Promise<Ended<A>>;
  /**
   * How a private message ends that cannot be checked, so that it never stops the work (D). Needed
   * for every message: `createEngine` refuses one without it. Null: there is nobody to name.
   */
  give_up?(context: StepContext, refusal: Refusal<NotSentCode>): NothingToSend | null;
  /** What is written when the answer was lost with the process. The step is `unknown` already. */
  lost?(change: RecordsChange, step: StepOf<A>): void;
}

/** What one kind of work does. */
export interface WorkPlan<K extends WorkKind> {
  steps(work: WorkOf<K>, records: RecordsRead): readonly PlannedStep[];
  /**
   * The check of the whole work, before its first step. Asked again on every pass until a step of it
   * is done. Null: go on.
   */
  check?(work: WorkOf<K>, records: RecordsRead): Promise<Halt | null>;
  /**
   * Asked only for automatic work: why this step should not be done any more, or null. No plan can
   * leave it out; one whose work is never automatic says null. It looks only at
   * our own records. The engine asks before the check, and again in the commit before sending, so a
   * switch that is turned off in between sends nothing (F). While nothing was sent the work is passed
   * over with `passed`; later it stops with `refusal`.
   */
  reason_gone(
    work: WorkOf<K>,
    records: RecordsRead,
    step: PlannedStep,
  ): Extract<Halt, { how: 'stop' }> | null;
  /** What is asked for with other names typed, or null if these names do not fit. */
  rename?(
    work: WorkOf<K>,
    names: readonly NewAccount[],
    steps: readonly Step[],
  ): WorkAsked[K] | null;
  /** False if "Try again" does not apply: a copy that has started. No plan can leave it out. */
  may_try_again(work: WorkOf<K>, steps: readonly Step[]): boolean;
  /**
   * The owner has seen why this work stopped, and tries again. `work` is as it stopped, with its
   * refusal in `facts.stopped`, which is gone after this.
   */
  tried_again?(work: WorkOf<K>): void;
  /**
   * Work that waits for the next Emby file: it is there, or the wait is over. The engine has no
   * clock for it. It asks once in every `run`, so somebody must call that.
   */
  goes_on?(work: WorkOf<K>): boolean;
}

export type WorkPlans = { readonly [K in WorkKind]?: WorkPlan<K> };
export type AllStepRules = { readonly [A in StepAction]?: StepRules<A> };

/** Why a read failed, and not what it showed. DECISION: D does not list the codes. */
const READ_FAILED: ReadonlySet<WorkCode> = new Set<WorkCode>([
  'media_offline',
  'media_refused',
  'discord_offline',
  'discord_refused',
  'unexpected',
]);
export const readFailed = (refusal: Refusal<WorkCode>): boolean => READ_FAILED.has(refusal.code);

/**
 * What follows from a refusal before sending: a failed read is repeated, anything else stops. The
 * wait is for the server that the refusal names, and for `service` if it names none.
 */
export const halt = (refusal: Refusal<WorkCode>, service: Service): Halt =>
  readFailed(refusal)
    ? { how: 'wait', for: 'server' in refusal.facts ? refusal.facts.server : service, refusal }
    : { how: 'stop', refusal };

const isSwitch = (action: StepAction): boolean => action === 'turn_on' || action === 'turn_off';
const isSwitchStep = (step: Step): step is StepOf<'turn_on' | 'turn_off'> => isSwitch(step.action);

/** Whether work with a higher number has such a step that turns this same account on or off. */
function newerSwitch(
  records: RecordsRead,
  id: WorkId,
  target: Target,
  counts: (step: StepOf<'turn_on' | 'turn_off'>) => boolean,
): boolean {
  const isSame = (other: Target) =>
    other.server === target.server &&
    other.server_id === target.server_id &&
    other.account_id === target.account_id;
  return records
    .view()
    .work.filter((other) => other.id > id)
    .flatMap((other) => records.steps(other.id))
    .some(
      (step) => isSwitchStep(step) && step.target !== null && isSame(step.target) && counts(step),
    );
}

/**
 * Whether newer work has decided about this account. A request without a clear result counts too,
 * because it may have done its work; one that was refused, or did nothing, does not. Older work
 * comes to its own step after that only by "Try again", and must not undo what was decided since
 * (D; 7, "2.6 reviews").
 */
const switchedSince = (records: RecordsRead, id: WorkId, target: Target): boolean =>
  newerSwitch(
    records,
    id,
    target,
    ({ state, code }) => state !== 'waiting' && state !== 'refused' && code !== 'no_effect',
  );

/**
 * Whether the result of this turn-on or turn-off, read late, says nothing about the account any
 * more: newer work has switched it with a request that is done. By the number of the work and never
 * by the clock, which can be set back. For the rules of 2.6 and 2.7 (7, "2.6 reviews").
 */
export function isOvertaken(records: RecordsRead, key: StepKey): boolean {
  const step = records
    .steps(key.work_id)
    .find(({ n, attempt }) => n === key.n && attempt === key.attempt);
  if (!step || !isSwitchStep(step) || step.target === null || step.sent_at === null) return false;
  return newerSwitch(
    records,
    key.work_id,
    step.target,
    ({ state, sent_at }) => state === 'done' && sent_at !== null,
  );
}

export const isMessage = (action: StepAction): boolean =>
  action === 'send_login' || action === 'send_emby_off';

/** Of every step its last attempt. */
const latestOf = (steps: readonly Step[]): Step[] =>
  steps.filter(
    (step) => !steps.some((other) => other.n === step.n && other.attempt > step.attempt),
  );

type NotKnown = Step & { readonly state: 'unknown' };
/** Nothing depends on a message, and an account that was there before is never taken for ours. */
const isNotKnown = (step: Step): step is NotKnown =>
  step.state === 'unknown' && !isMessage(step.action) && step.code !== 'account_not_new';

/** The line for work that stopped or was passed over (C, "Who writes what"). */
export function endWithCode(
  change: RecordsChange,
  work: Work,
  end:
    | { readonly state: 'stopped'; readonly refusal: Refusal<WorkCode> }
    | { readonly state: 'done'; readonly code: PassedOverCode },
): void {
  change.endWork(work.id, end);
  const code = end.state === 'stopped' ? end.refusal.code : end.code;
  const facts = { kind: work.kind, state: end.state, code };
  change.addHistory({ person_id: work.person_id, code: 'work_ended', facts });
}

// =============================================================================================
// The engine
// =============================================================================================

export interface EngineOptions {
  readonly records: Records;
  /** From `server/main.ts` (J). No default. The engine then starts no step and writes nothing. */
  readonly observe_only: boolean;
  /** Work of a kind, and steps of an action, that is not in here stay as they are. */
  readonly plans: WorkPlans;
  readonly rules: AllStepRules;
  /** For tests. */
  readonly now?: () => number;
  /** One line with a code, an action and our number of the work. Never the text of an error. */
  readonly log?: (line: string) => void;
}

type Answer = Result<Work, 'not_found' | 'changed' | 'busy' | 'observe_only' | 'unexpected'>;

export interface Engine {
  /** There may be work to do. Also the start: it settles what an earlier process left. */
  readonly run: RunWork;
  /**
   * "Check": reads now what came of a step that is not known. Resolves when it has read, in a look
   * that began after this call, and after `CHECK_ANSWERS_WITHIN_MS` at the latest.
   */
  check(id: WorkId): Promise<Answer>;
  /** "Try again": the same work goes on from its first step that is not done. */
  again(id: WorkId, names: readonly NewAccount[] | null): Answer;
  /** "Stop": only waiting work that has sent nothing, or a running copy. */
  stop(id: WorkId): Answer;
  /** Resolves when nothing is under way. For tests. */
  idle(): Promise<void>;
  /**
   * Starts nothing any more. Resolves when what was already sent has its answer written down, so
   * the records are closed after it. Closing the gate and Discord meanwhile makes that quick.
   */
  close(): Promise<void>;
}

/** A failed read is repeated for this long (D). */
const HOUR_MS = 60 * 60_000;
const READ_AGAIN_MS = 30_000;
/** An unknown result is read again after about as long as it has been open, within these. */
const CHECK_AFTER_MS = 5_000;
const CHECK_AT_LEAST_EVERY_MS = 5 * 60_000;
/**
 * "Check" is answered by then, with the work as it stands, and the look goes on. It can wait for two
 * looks, and a silent server takes 30 s of each for every step that is not known. This stays below
 * `IDLE_MS` in `server/main.ts`, after which the app cuts the connection and the owner gets no answer.
 */
export const CHECK_ANSWERS_WITHIN_MS = 60_000;
/** So often a check starts again because our own records changed during it. */
const LOOKS = 5;

const NAME_CODES: ReadonlySet<WorkCode> = new Set<NameCode>([
  'name_taken',
  'name_appeared',
  'name_is_member',
  'name_not_valid',
]);
const LANES = ['copying', 'other'] as const;
type Lane = (typeof LANES)[number];

const ITS_TURN = { state: 'waiting', waits_for: null, code: null, finished_at: null } as const;
const RUNNING = { ...ITS_TURN, state: 'running' } as const;
const CHECKING = { ...ITS_TURN, state: 'checking' } as const;
const NOT_KNOWN = { state: 'unknown', refusal: refuse('result_unknown') } as const;

const isOpen = (work: Work): boolean =>
  ['waiting', 'running', 'checking'].includes(work.state) && work.waits_for !== 'next_emby_file';
/** The key alone: the row and a reference hold more, and a reference is never copied. */
const keyOf = ({ work_id, n, attempt }: StepKey): StepKey => ({ work_id, n, attempt });

/** Work that failed at its last try, in `look` or in a pass of this lane, or at a reading (null). */
interface Failing {
  since: number;
  readonly where: 'look' | Lane | null;
}

/** Where a piece of work stands. */
interface Standing {
  /** The next step that can be done. */
  readonly next: PlannedStep | null;
  /** The first needed step that could not be done. */
  readonly failed: Step | null;
}

export function createEngine(options: EngineOptions): Engine {
  return new WorkEngine(options);
}

class WorkEngine implements Engine {
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private closed = false;
  private timer: NodeJS.Timeout | undefined;
  private looked = false;
  /** What this process is doing, by work. */
  private readonly flying = new Map<
    WorkId,
    { readonly done: Promise<void>; readonly stop: AbortController }
  >();
  private readonly lanes = new Map<Lane, WorkId>();
  /** Not before this time: a check that was just made, or a pass that failed. */
  private readonly not_before = new Map<WorkId, number>();
  /** When to read again what came of a step that is not known. */
  private readonly read_after = new Map<WorkId, number>();
  /** A service that could not be read is asked again once for everybody who waits for it. */
  private readonly ask_again = new Map<Service, number>();
  /** Whoever was tried longest ago comes first, so that no work keeps the others from theirs. */
  private readonly tried = new Map<WorkId, number>();
  /** Work whose plan failed when it was looked at. Everybody else goes on without it. */
  private readonly set_aside = new Map<WorkId, number>();
  /**
   * Since when a piece of work fails again and again, and where. Not saved, so it counts only time
   * in which the app was running (D).
   */
  private readonly failing = new Map<WorkId, Failing>();
  /** Since when each lane is taken. */
  private readonly taken_at = new Map<Lane, number>();
  /** How often `run` was called, and in which of these rounds a piece of work was last begun. */
  private rounds = 0;
  private readonly begun_in = new Map<WorkId, number>();
  private turns = 0;

  constructor(private readonly options: EngineOptions) {
    this.now = options.now ?? Date.now;
    this.log = options.log ?? ((line) => console.error(line));
    for (const [action, rules] of Object.entries(options.rules))
      if (isMessage(action as StepAction) && !rules.give_up)
        throw new Error('A message needs `give_up`, or one that fails would stop the work.');
  }

  private get records(): Records {
    return this.options.records;
  }
  private plan(work: Work): WorkPlan<WorkKind> | undefined {
    return this.options.plans[work.kind];
  }
  private rules(action: StepAction): StepRules<StepAction> | undefined {
    return this.options.rules[action];
  }

  // --- whose turn it is ------------------------------------------------------------------------

  readonly run = (): void => {
    if (this.closed || this.options.observe_only) return;
    this.rounds++;
    this.start();
  };

  private start(): void {
    if (this.closed) return;
    clearTimeout(this.timer);
    let next: number;
    try {
      next = this.look();
    } catch (error) {
      this.failed('engine', error);
      next = this.now() + READ_AGAIN_MS;
    }
    if (next < Infinity)
      this.timer = setTimeout(this.run, Math.min(HOUR_MS, Math.max(0, next - this.now())));
  }

  /** Starts everything that can start. Returns when there may be more, if nobody calls before. */
  private look(): number {
    const now = this.now();
    let next = Infinity;
    /** Everything that is not set aside. A plan can fail for any of it (`alone`). */
    const open = (state: Work['state']): Work[] =>
      this.records.view().work.filter((work) => {
        if (work.state !== state || this.flying.has(work.id)) return false;
        const at = this.set_aside.get(work.id) ?? 0;
        if (at > now) next = Math.min(next, at);
        else this.set_aside.delete(work.id);
        return at <= now;
      });
    if (!this.looked) this.hourAnew();
    this.looked = true; // Not before it is saved: an old hour would stop the work.
    for (const work of open('running')) this.alone(work, () => this.interrupted(work), undefined);

    const due = (work: Work): boolean => {
      const at = Math.max(
        this.not_before.get(work.id) ?? 0,
        work.state === 'checking' ? (this.read_after.get(work.id) ?? 0) : 0,
        work.waits_for === null || work.waits_for === 'next_emby_file'
          ? 0
          : (this.ask_again.get(work.waits_for) ?? 0),
      );
      if (at > now) next = Math.min(next, at);
      return at <= now;
    };
    for (const work of open('checking'))
      if (this.readable(work) && due(work)) void this.fly(work, () => this.readAgain(work.id));

    const all = this.records.view().work;
    const fileIsThere = (work: Work): boolean =>
      work.waits_for !== 'next_emby_file' ||
      // Once in a round: the check can still find that there is nothing to use.
      (this.begun_in.get(work.id) !== this.rounds &&
        this.plan(work)!.goes_on?.(work) === true &&
        // The wait holds no person, so somebody may be busy when it is over.
        !this.otherOpenWork(all, work));
    const waiting = open('waiting')
      .filter((work) =>
        this.alone(work, () => this.known(work) && due(work) && fileIsThere(work), false),
      )
      .sort((a, b) => (this.tried.get(a.id) ?? 0) - (this.tried.get(b.id) ?? 0) || a.id - b.id);
    for (const lane of LANES)
      for (const work of waiting) {
        if (this.lanes.has(lane)) break;
        const begins = () => {
          if (this.laneOf(work) !== lane) return false;
          this.records.change((change) => change.moveWork(work.id, RUNNING));
          return true;
        };
        if (!this.alone(work, begins, false)) continue;
        this.lanes.set(lane, work.id);
        this.taken_at.set(lane, now);
        this.tried.set(work.id, ++this.turns);
        this.begun_in.set(work.id, this.rounds);
        void this.fly(work, (stop) => this.pass(work.id, lane, stop));
      }
    // Set aside just now.
    for (const at of this.set_aside.values()) if (at > now) next = Math.min(next, at);
    return next;
  }

  /** The hour of failed reads counts only time in which the app was running (D). */
  private hourAnew(): void {
    const waits = this.records
      .view()
      .work.filter((work) => work.finished_at === null && work.facts.waiting_since !== null);
    if (waits.length)
      this.records.change((change) => {
        for (const { id } of waits) this.noLongerWaits(change, id);
      });
  }

  /** Whether every step this work has or needs next is one that we know how to do. */
  private known(work: Work): boolean {
    return (
      this.plan(work) !== undefined &&
      [...this.records.steps(work.id), ...this.plan(work)!.steps(work, this.records)].every(
        ({ action }) => this.rules(action) !== undefined,
      )
    );
  }
  /** Whether we can read what came of it. That needs no plan, so one that fails is no hindrance. */
  private readable(work: Work): boolean {
    return (
      this.plan(work) !== undefined &&
      this.notKnown(this.records, work).every(({ action }) => this.rules(action) !== undefined)
    );
  }
  private laneOf(work: Work): Lane {
    const { next } = this.standing(this.records, work);
    return next ? this.rules(next.action)!.lane : 'other';
  }
  private otherOpenWork(all: readonly Work[], work: Work): Work | undefined {
    return all.find(
      (other) => other.id !== work.id && other.person_id === work.person_id && isOpen(other),
    );
  }

  private fly(work: Work, start: (stop: AbortSignal) => Promise<void>): Promise<void> {
    const stop = new AbortController();
    const done = start(stop.signal)
      .then(
        () => void this.failing.delete(work.id),
        (error: unknown) => {
          // DECISION: it is left as it is and looked at again after a while. A step that is `sent`
          // is then like one after a restart: not known, and never sent again.
          this.failed(work.kind, error, work.id);
          this.not_before.set(work.id, this.now() + READ_AGAIN_MS);
          this.keepsFailing(work.id, this.laneHeldBy(work.id));
        },
      )
      .finally(() => {
        this.flying.delete(work.id);
        const lane = this.laneHeldBy(work.id);
        if (lane) {
          this.lanes.delete(lane);
          // Whoever fails in this lane was not tried meanwhile, so that time does not count.
          const held = this.now() - this.taken_at.get(lane)!;
          for (const [id, each] of this.failing)
            if (id !== work.id && each.where === lane) each.since += held;
        }
        this.start(); // Not `run`: work that still waits for its file would go round for ever.
      });
    this.flying.set(work.id, { done, stop });
    return done;
  }

  private laneHeldBy(id: WorkId): Lane | null {
    return LANES.find((lane) => this.lanes.get(lane) === id) ?? null;
  }

  /** The text of an error can hold a name, so only its kind is written. */
  private failed(where: string, error: unknown, id?: WorkId): void {
    const kind = error instanceof Error ? error.name : 'unknown';
    this.log(
      ['unexpected', `work/${where}`, id, kind].filter((part) => part !== undefined).join(' '),
    );
  }

  /** What fails for one piece of work must not hold up the others, so that one is set aside. */
  private alone<T>(work: Work, look: () => T, otherwise: T): T {
    try {
      const seen = look();
      if (this.failing.get(work.id)?.where === 'look') this.failing.delete(work.id);
      return seen;
    } catch (error) {
      this.failed(work.kind, error, work.id);
      this.set_aside.set(work.id, this.now() + READ_AGAIN_MS);
      this.keepsFailing(work.id, 'look');
      return otherwise;
    }
  }

  /**
   * After an hour the owner is asked, and does not only have lines in the log (D). Only failures in a
   * row count: the hour begins with the first one after the work went on.
   */
  private keepsFailing(id: WorkId, where: Failing['where']): void {
    const since = this.failing.get(id)?.since ?? this.now();
    this.failing.set(id, { since, where });
    if (this.closed || this.now() - since < HOUR_MS) return;
    try {
      const stopped = this.records.change((change) => {
        const work = change.work(id)!;
        // A request whose result is not known is read first, for as long as that takes.
        const waits_for_result =
          this.notKnown(change, work).length > 0 ||
          change.steps(id).some((step) => step.state === 'sent');
        if (work.finished_at !== null || waits_for_result) return false;
        endWithCode(change, work, { state: 'stopped', refusal: refuse('unexpected') });
        return true;
      });
      if (stopped) this.failing.delete(id);
    } catch (error) {
      this.failed('engine', error, id);
    }
  }

  // --- one pass --------------------------------------------------------------------------------

  /** Where the work stands. `halts`: steps that cannot go on in this pass. */
  private standing(
    records: RecordsRead,
    work: Work,
    halts: ReadonlyMap<number, Halt> = new Map(),
  ): Standing {
    const latest = new Map(latestOf(records.steps(work.id)).map((step) => [step.n, step]));
    let next: PlannedStep | null = null;
    let failed: Step | null = null;
    let through = true;
    for (const planned of this.plan(work)!.steps(work, records)) {
      const step = latest.get(planned.n);
      if (!step || step.state === 'waiting') {
        if (!next && !halts.has(planned.n) && (through || this.rules(planned.action)?.independent))
          next = planned;
        through = false;
      } else if (isMessage(step.action)) {
        // Nothing depends on a message, whatever came of it (D).
      } else if (isNotKnown(step)) {
        through = false;
      } else if (step.state !== 'done') {
        failed ??= step;
        through = false;
      }
    }
    return { next, failed };
  }
  /** The requests whose result only a reading can tell. From our records alone, without the plan. */
  private notKnown(records: RecordsRead, work: Work): NotKnown[] {
    return latestOf(records.steps(work.id)).filter(isNotKnown);
  }

  /**
   * Whether this work would still come to a step that turns an account on or off. Not only the very
   * next step: with End Emby the message about one account comes before the turn-off of another.
   * By the latest attempt: after "Try again" the one before has ended, and the new one waits.
   */
  private stillSwitches(records: RecordsRead, work: Work): boolean {
    const ended = new Set(
      latestOf(records.steps(work.id)).flatMap(({ n, state }) => (state === 'waiting' ? [] : [n])),
    );
    return this.plan(work)!
      .steps(work, records)
      .some(({ n, action }) => isSwitch(action) && !ended.has(n));
  }

  private async pass(id: WorkId, lane: Lane, stop: AbortSignal): Promise<void> {
    const halts = new Map<number, Halt>();
    const start = this.records.work(id)!;
    const plan = this.plan(start)!;
    // A step stopped before the app did, or before the owner left the work and checked it.
    if (start.facts.halted) return this.conclude(id, halts);
    const first = this.standing(this.records, start).next;
    // Asked before anything is read. `step` asks it again.
    const gone = first && this.reasonGone(this.records, start, first);
    if (gone && this.passOver(id, gone)) return;
    if (plan.check && !this.records.steps(id).some((step) => step.state === 'done')) {
      const halted = await plan.check(start, this.records);
      if (this.closed) return this.conclude(id, halts);
      if (halted) {
        if (!first) return this.conclude(id, halts);
        // It counts for the first step, and so for all that wait for it.
        for (const { n } of plan.steps(start, this.records)) halts.set(n, halted);
        if (this.passOver(id, halted)) return;
        this.noteStop(id, halted);
        return this.conclude(id, halts);
      }
    }
    for (;;) {
      const work = this.records.work(id)!;
      if (work.state !== 'running') return;
      const { next } = this.standing(this.records, work, halts);
      if (this.closed || !next || this.rules(next.action)!.lane !== lane) break;
      if (!(await this.step(work, next, halts, stop))) return;
    }
    this.conclude(id, halts);
  }

  /** Does one step. False: this pass is over, and there is nothing to conclude. */
  private async step(
    work: Work,
    planned: PlannedStep,
    halts: Map<number, Halt>,
    stop: AbortSignal,
  ): Promise<boolean> {
    const { records } = this;
    const { n, action, item } = planned;
    const rules = this.rules(action)!;
    const id = work.id;
    const last = records.steps(id).filter((step) => step.n === n);
    const key = { work_id: id, n, attempt: Math.max(1, ...last.map(({ attempt }) => attempt)) };
    const ensure = (change: RecordsChange) => {
      if (!last.length) change.addStep(key, action, rules.first_facts(item));
    };
    /** Our own part of the work can end while something is read. Then nothing more is done. */
    const stillOurs = (change: RecordsChange) => change.work(id)?.state === 'running';

    /** What a check says when it does not send, also after a send that sent nothing. */
    const follow = (says: Halt | NothingToSend, first?: (change: RecordsChange) => void) => {
      const over = says.how === 'wait' && this.hourIsOver(work);
      const nothing =
        says.how === 'nothing_to_send' ? says : says.how === 'wait' && over ? says.give_up : null;
      const goes_on = records.change((change) => {
        first?.(change);
        if (!stillOurs(change)) return false;
        if (!nothing) return true;
        ensure(change);
        nothing.write(change, key);
        if (change.steps(id).some((step) => step.n === n && step.state === 'waiting'))
          throw new Error('A step without a request was not ended.');
        this.noLongerWaits(change, id, halts);
        if (nothing.stops) this.endWithStop(change, work, nothing.stops);
        return !nothing.stops;
      });
      if (nothing) this.failing.delete(id);
      if (!goes_on || nothing) return goes_on;
      const halted = says as Halt;
      if (this.passOver(id, halted)) return false;
      this.noteStop(id, halted);
      halts.set(n, halted);
      return true;
    };

    for (let looks = 0; looks < LOOKS; looks++) {
      const now = records.work(id)!;
      const gone = this.reasonGone(records, now, planned);
      if (gone) return follow(gone);
      const context: StepContext = { records, work: now, key, item, stop };
      let basis: unknown = null;
      let says: Awaited<ReturnType<typeof rules.check>>;
      try {
        basis = rules.relies_on(records, now, item);
        says = await rules.check(context);
      } catch (error) {
        if (this.closed) return true;
        this.failed(action, error, id);
        // Asking again would fail again, and a message must not keep the next account waiting.
        return follow(this.giveUp(action, context) ?? this.unreadable(action, context));
      }
      if (this.closed) return true;
      if (says.how === 'look_again') continue;
      if (says.how !== 'send') {
        // Something changed while it read, so it may have judged half of the old and half of the new.
        const same = isDeepStrictEqual(rules.relies_on(records, records.work(id)!, item), basis);
        if (same) return follow(says);
        continue;
      }

      const send = says;
      const marked = records.change((change): 'ended' | 'look_again' | 'overtaken' | StepRef => {
        if (!stillOurs(change)) return 'ended';
        // Nothing is waited for between here and the commit.
        if (this.reasonGone(change, change.work(id)!, planned)) return 'look_again';
        if (!isDeepStrictEqual(rules.relies_on(change, change.work(id)!, item), basis))
          return 'look_again';
        if (isSwitch(action) && switchedSince(change, id, send.target as Target))
          return 'overtaken';
        ensure(change);
        send.mark?.(change);
        const { target, facts, login } = send;
        return change.markSent<StepAction>({ key, action, target, facts, login });
      });
      if (marked === 'ended') return false;
      if (marked === 'look_again') continue;
      if (marked === 'overtaken') {
        const facts = { seen: null, account: null, is_on: null };
        return follow({ how: 'stop', refusal: refuse('changed', facts) });
      }

      let result: Ended<StepAction> | NotSent | null;
      try {
        result = await send.send(marked);
      } catch (error) {
        this.failed(action, error, id);
        result = { how: 'ended', outcome: NOT_KNOWN };
      }
      if (result === null) return false;
      if (result.how === 'not_sent') {
        const { because, then } = result;
        return follow(then, (change) => {
          change.putBack(marked, because);
          send.unmark?.(change);
        });
      }
      const ended = result;
      const goes_on = records.change((change) => {
        this.settle(change, key, ended);
        this.noLongerWaits(change, id, halts);
        if (ended.stops) this.endWithStop(change, work, ended.stops);
        return !ended.stops;
      });
      this.failing.delete(id); // This step can have taken hours. A failure before it is over.
      return goes_on;
    }
    // What it relies on changed again and again.
    const context = { records, work: records.work(id)!, key, item, stop };
    return follow(this.unreadable(action, context));
  }

  private unreadable(action: StepAction, context: StepContext): Halt {
    const service = isMessage(action) ? 'discord' : action === 'copy' ? 'emby' : 'jellyfin';
    const give_up = this.giveUp(action, context);
    const refusal = refuse('unexpected');
    return { how: 'wait', for: service, refusal, ...(give_up ? { give_up } : {}) };
  }
  private giveUp(action: StepAction, context: StepContext): NothingToSend | null {
    try {
      return this.rules(action)!.give_up?.(context, refuse('unexpected')) ?? null;
    } catch (error) {
      this.failed(action, error, context.work.id);
      return null;
    }
  }

  private settle(change: RecordsChange, key: StepKey, ended: Ended<StepAction>): void {
    const { outcome } = ended;
    if (outcome.state === 'already')
      change.settleStep<'turn_on' | 'turn_off'>(key, { state: 'already', target: outcome.target });
    else change.settleStep<StepAction>(key, outcome);
    ended.write?.(change, key);
  }

  /** A read that fails because the app is closing says nothing about the server. */
  private hourIsOver({ facts: { waiting_since } }: Work): boolean {
    return (
      !this.closed && waiting_since !== null && this.now() - Date.parse(waiting_since) >= HOUR_MS
    );
  }

  /** The hour begins anew for the next step that cannot be read. */
  private noLongerWaits(
    change: RecordsChange,
    id: WorkId,
    halts: ReadonlyMap<number, Halt> = new Map(),
  ): void {
    if ([...halts.values()].some(({ how }) => how === 'wait')) return;
    if (change.work(id)!.facts.waiting_since !== null)
      change.saveWorkFacts(id, { waiting_since: null });
  }

  private reasonGone(records: RecordsRead, work: Work, step: PlannedStep) {
    return work.by === 'automatic' ? this.plan(work)!.reason_gone(work, records, step) : null;
  }

  /** Automatic work whose reason is gone ends quietly, as long as nothing was sent (F). */
  private passOver(id: WorkId, halted: Halt): boolean {
    if (halted.how !== 'stop' || !halted.passed) return false;
    const code = halted.passed;
    return this.records.change((change) => {
      const work = change.work(id)!;
      const quiet = change.steps(id).every((step) => step.sent_at === null);
      if (work.state !== 'running' || work.by !== 'automatic' || !quiet) return false;
      endWithCode(change, work, { state: 'done', code });
      return true;
    });
  }

  /** Written down at once, because the result of another step can take days, and the app can stop. */
  private noteStop(id: WorkId, halted: Halt): void {
    if (halted.how === 'stop')
      this.records.change((change) => this.keepStop(change, id, halted.refusal));
  }

  /** Keeps why a step stopped until "Try again". The first stop counts, and is the answer. */
  private keepStop(change: RecordsChange, id: WorkId, stop: Refusal<WorkCode>): Refusal<WorkCode> {
    const { halted } = change.work(id)!.facts;
    if (!halted) change.saveWorkFacts(id, { halted: stop });
    return halted ?? stop;
  }

  /** Another step may still have no result. "Check" reads it later, and must not go on then. */
  private endWithStop(change: RecordsChange, work: Work, stop: Refusal<WorkCode>): void {
    const refusal = this.keepStop(change, work.id, stop);
    endWithCode(change, work, { state: 'stopped', refusal });
  }

  /** Nothing more can be done in this pass: what the work is now. */
  private conclude(id: WorkId, halts: ReadonlyMap<number, Halt>): void {
    this.records.change((change) => {
      const work = change.work(id)!;
      if (work.state !== 'running' && work.state !== 'checking') return;
      const { next, failed } = this.standing(change, work, halts);
      const halted = [...halts.values()];
      const read = halted.find((each) => each.how === 'wait');
      if (read && work.facts.waiting_since === null)
        change.saveWorkFacts(id, { waiting_since: new Date(this.now()).toISOString() });
      const stopped = work.facts.halted;
      // In the other lane, or the app is closing.
      if (next && !stopped) return change.moveWork(id, ITS_TURN);
      if (this.notKnown(change, work).length) return change.moveWork(id, CHECKING);
      // A step that stopped ends the work, also while another one waits for its server or for a
      // file: with the work still open, the next pass would check the stopped step again and send
      // it, and the app never tries again by itself (D).
      if (stopped) {
        const refusal = failed ? whyItFailed(change, failed) : stopped;
        return endWithCode(change, work, { state: 'stopped', refusal });
      }
      if (read && !this.hourIsOver(work)) {
        this.ask_again.set(read.for, this.now() + READ_AGAIN_MS);
        return change.moveWork(id, { ...ITS_TURN, waits_for: read.for });
      }
      if (halted.some(({ how }) => how === 'wait_for_file'))
        return change.moveWork(id, { ...ITS_TURN, waits_for: 'next_emby_file' });
      const refusal = failed ? whyItFailed(change, failed) : (read?.refusal ?? null);
      if (refusal) endWithCode(change, work, { state: 'stopped', refusal });
      else change.endWork(id, { state: 'done', code: null });
    });
  }

  // --- results that are not known --------------------------------------------------------------

  /** Work that no process is doing: the app stopped in the middle of it. */
  private interrupted(work: Work): void {
    // What was sent has to be read, also when its plan fails: otherwise nobody could ever leave it.
    const out = this.records.steps(work.id).find((step) => step.state === 'sent');
    if (out ? !this.rules(out.action) : !this.known(work)) return;
    this.records.change((change) => {
      const sent = change.steps(work.id).find((step) => step.state === 'sent');
      if (sent) {
        change.settleStep<StepAction>(keyOf(sent), NOT_KNOWN);
        this.rules(sent.action)!.lost?.(change, sent);
      }
      this.noLongerWaits(change, work.id);
      change.moveWork(work.id, sent && !isMessage(sent.action) ? CHECKING : ITS_TURN);
    });
  }

  private async read(step: Step & { readonly state: 'unknown' }) {
    try {
      return (await this.rules(step.action)!.settle?.(step, this.records)) ?? null;
    } catch (error) {
      this.failed(step.action, error, step.work_id);
      return null;
    }
  }

  /** Reads what came of the unknown steps of work that is `checking`. It holds no lane. */
  private async readAgain(id: WorkId): Promise<void> {
    const unknown = this.notKnown(this.records, this.records.work(id)!);
    let wait = CHECK_AT_LEAST_EVERY_MS;
    let settled = false;
    for (const step of unknown) {
      const ended = await this.read(step);
      if (this.closed) return;
      wait = Math.min(wait, Math.max(CHECK_AFTER_MS, this.now() - Date.parse(step.sent_at)));
      const goes_on = this.records.change((change) => {
        const work = change.work(id)!;
        // The owner can have ended it meanwhile with "leave it". Then it stays as he left it.
        if (work.state !== 'checking' || !ended) return work.state === 'checking';
        this.settle(change, keyOf(step), ended);
        settled ||= ended.outcome.state !== 'unknown';
        this.noLongerWaits(change, id);
        if (ended.stops) this.endWithStop(change, work, ended.stops);
        return !ended.stops;
      });
      if (!goes_on) return;
    }
    // Not its next turn: a step that waits for no other can go on now. Should that one stop at its
    // check, the work is back here, and without this it would go round for ever.
    if (settled) this.read_after.delete(id);
    else this.read_after.set(id, this.now() + wait);
    this.conclude(id, new Map());
  }

  async check(id: WorkId): Promise<Answer> {
    const failed = (error: unknown) => this.noAnswer('check', error, id);
    let limit: NodeJS.Timeout | undefined;
    const late = new Promise<void>((resolve) => {
      limit = setTimeout(resolve, CHECK_ANSWERS_WITHIN_MS);
    }).then(() => this.asItStands(id));
    // Each ends in an answer, also the one that comes second and that nobody waits for any more.
    const answer = await Promise.race([this.readNow(id).catch(failed), late.catch(failed)]);
    clearTimeout(limit);
    return answer;
  }
  /** A tap is answered by a look that began after it, so that one after a repair sees the repair. */
  private async readNow(id: WorkId): Promise<Answer> {
    const found = this.find(id);
    if (!found.ok) return found;
    const { state } = found.value;
    if (!this.known(found.value) || this.closed || !this.canLook(found.value))
      return this.changed();
    const before = this.flying.get(id);
    if (before) {
      await before.done;
      // Asked first: once the app is closing the records may be closed too.
      if (this.closed) return this.changed();
      const now = this.find(id);
      // Another step of it goes on, by that look or by "Try again". This tap waits for no step, but
      // the app then looks as soon as that one is through, and not when the old look had said.
      if (now.ok && (now.value.state === 'waiting' || now.value.state === 'running'))
        this.read_after.delete(id);
      // That look has settled it. DECISION: or the owner has left it since this tap. That is his last
      // word, and a look could open the work again.
      if (!now.ok || now.value.state !== state || !this.canLook(now.value)) return now;
    }
    // Whoever waited here first begins the next look, and the others share it: it is new to them too.
    await (this.flying.get(id)?.done ?? this.lookNow(found.value));
    return this.asItStands(id);
  }
  private asItStands(id: WorkId): Answer {
    return this.closed ? this.changed() : this.find(id);
  }

  /** Whether a look can still tell anything about this work. */
  private canLook(work: Work): boolean {
    if (work.state !== 'stopped') return work.state === 'checking';
    // The owner had left it. The person is free, so he may have asked for something else meanwhile.
    const { id, finished_at } = work;
    const unknown = this.notKnown(this.records, work);
    // A make that was left is never settled again: its slot and its name were given free (D).
    if (unknown.some((step) => step.action === 'make_account')) return false;
    return (
      unknown.length > 0 ||
      this.records
        .steps(id)
        .some((step) => step.settled_at !== null && step.settled_at > finished_at)
    );
  }

  private lookNow(work: Work): Promise<void> {
    // Not at the tap: the look before this one may have said when to look again, and that is over now.
    this.not_before.delete(work.id);
    this.read_after.delete(work.id);
    return this.fly(work, () =>
      work.state === 'checking' ? this.readAgain(work.id) : this.readStopped(work.id),
    );
  }

  /** Reads first, then settles, opens and maybe ends the work in one change. */
  private async readStopped(id: WorkId): Promise<void> {
    const unknown = this.notKnown(this.records, this.records.work(id)!);
    const read: [Step, Ended<StepAction>][] = [];
    for (const step of unknown) {
      const ended = await this.read(step);
      if (ended) read.push([step, ended]);
    }
    if (this.closed) return;
    this.records.change((change) => {
      const work = change.work(id)!;
      if (work.state !== 'stopped') return;
      for (const [step, ended] of read) this.settle(change, keyOf(step), ended);
      const stops = read.find(([, ended]) => ended.stops)?.[1].stops;
      // Kept before anything else is asked: another result can come with a later "Check" only.
      const stopped = stops ? this.keepStop(change, id, stops) : work.facts.halted;
      if (
        this.notKnown(change, work).length ||
        this.otherOpenWork(change.view().work, work) ||
        (work.by === 'automatic' && work.code === 'stopped_by_owner')
      )
        return;
      // The owner had left it, and may have decided otherwise since, which need not leave a step to
      // find: an account that is on is not named by what turns on. "Try again" is his to tap.
      if (!stopped && this.stillSwitches(change, work)) return;
      this.noLongerWaits(change, id);
      change.moveWork(id, ITS_TURN);
      if (stopped) endWithCode(change, work, { state: 'stopped', refusal: stopped });
    });
  }

  // --- the owner's other answers ---------------------------------------------------------------

  private find(id: WorkId): Answer {
    if (this.options.observe_only) return { ok: false, refusal: refuse('observe_only') };
    const work = this.records.work(id);
    return work ? { ok: true, value: work } : { ok: false, refusal: refuse('not_found') };
  }
  private changed(): Answer {
    const facts = { seen: null, account: null, is_on: null };
    return { ok: false, refusal: refuse('changed', facts) };
  }

  /** The owner always gets a code, also when the plan of the work fails. */
  private noAnswer(where: string, error: unknown, id: WorkId): Answer {
    this.failed(where, error, id);
    return { ok: false, refusal: refuse('unexpected') };
  }

  again(id: WorkId, names: readonly NewAccount[] | null): Answer {
    try {
      return this.tryAgain(id, names);
    } catch (error) {
      return this.noAnswer('again', error, id);
    }
  }
  private tryAgain(id: WorkId, names: readonly NewAccount[] | null): Answer {
    const found = this.find(id);
    if (!found.ok) return found;
    const work = found.value;
    const plan = this.plan(work);
    if (
      !plan ||
      !this.known(work) ||
      this.flying.has(id) ||
      work.state !== 'stopped' ||
      (work.by === 'automatic' && work.code === 'stopped_by_owner')
    )
      return this.changed();
    const steps = this.records.steps(id);
    const latest = latestOf(steps);
    // Only a reading can say what came of these (4.1, 6).
    if (latest.some((s) => !isMessage(s.action) && (s.state === 'unknown' || s.state === 'sent')))
      return this.changed();
    if (!plan.may_try_again(work, steps)) return this.changed();
    let asked: WorkAsked[WorkKind] | null = null;
    if (names) {
      asked = NAME_CODES.has(work.code) ? (plan.rename?.(work, names, steps) ?? null) : null;
      if (!asked) return this.changed();
    }
    const { next } = this.standing(this.records, work);
    // Never a message: only the owner sends one again, and that is work of its own.
    const failed = latest.filter(
      (step) => !isMessage(step.action) && (step.state === 'refused' || step.state === 'not_done'),
    );
    if (!next && !failed.length) return this.changed();
    const other = this.otherOpenWork(this.records.view().work, work);
    if (other) return { ok: false, refusal: refuse('busy', { work_id: other.id }) };
    plan.tried_again?.(work);
    this.records.change((change) => {
      for (const step of failed) {
        const key = { work_id: id, n: step.n, attempt: step.attempt + 1 };
        change.addStep(key, step.action, this.rules(step.action)!.first_facts(step.facts.item));
      }
      if (work.by === 'automatic') change.takeOverWork(id);
      // The files go too: nothing of this work is sent or unknown here, so no step needs them, and
      // a later try with files of days ago would only ever be told that they are too old.
      const fresh = {
        waiting_since: null,
        files: null,
        halted: null,
        ...(asked ? { asked } : {}),
      };
      change.saveWorkFacts(id, fresh);
      change.moveWork(id, ITS_TURN);
    });
    this.not_before.delete(id);
    this.failing.delete(id); // It has its whole hour again.
    this.run();
    return this.find(id);
  }

  stop(id: WorkId): Answer {
    try {
      return this.stopNow(id);
    } catch (error) {
      return this.noAnswer('stop', error, id);
    }
  }
  private stopNow(id: WorkId): Answer {
    const found = this.find(id);
    if (!found.ok) return found;
    const work = found.value;
    const steps = this.records.steps(id);
    if (work.state === 'waiting' && steps.every((step) => step.sent_at === null)) {
      const refusal = refuse('stopped_by_owner', { copy: null });
      this.records.change((change) => endWithCode(change, work, { state: 'stopped', refusal }));
      return this.find(id);
    }
    const sent = steps.find((step) => step.state === 'sent');
    if (sent && this.rules(sent.action)?.stoppable && this.flying.has(id)) {
      this.flying.get(id)!.stop.abort('owner');
      return found;
    }
    return this.changed();
  }

  // --- the end ---------------------------------------------------------------------------------

  async idle(): Promise<void> {
    while (this.flying.size) await Promise.all([...this.flying.values()].map(({ done }) => done));
  }

  async close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.timer);
    for (const { stop } of this.flying.values()) stop.abort('closing');
    await this.idle();
  }
}

/** The code of a step that could not be done, with its facts: only the code is in its row. */
function whyItFailed(records: RecordsRead, step: Step): Refusal<WorkCode> {
  const { code, target } = step;
  if (target === null || code === null) return refuse('unexpected');
  if ('slot' in target) {
    const { slot, name } = target;
    if (code === 'name_appeared') return refuse('name_appeared', { slot, name });
    if (code === 'account_not_new') return refuse('account_not_new', { slot, name });
  }
  const server = 'server' in target ? target.server : 'jellyfin';
  switch (code) {
    case 'media_refused':
      return refuse('media_refused', { server });
    case 'media_offline':
      return refuse('media_offline', { server });
    case 'no_effect':
      return refuse('no_effect');
    case 'changed': {
      const known =
        'account_id' in target
          ? records
              .view()
              .accounts.find(
                (account) =>
                  account.server === target.server &&
                  account.server_id === target.server_id &&
                  account.account_id === target.account_id,
              )
          : undefined;
      const is_on = 'is_on' in step.facts ? step.facts.is_on : null;
      return refuse('changed', { seen: null, account: known ? accountFact(known) : null, is_on });
    }
    default:
      return refuse('unexpected');
  }
}
