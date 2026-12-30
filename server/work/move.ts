/**
 * Moving to Jellyfin (D of docs/rewrite/design/04-architecture.md): the work `move`, `copy` and
 * `end_emby`, and the steps `copy`, `turn_off` for End Emby, and `send_emby_off`. A move makes its
 * accounts with the steps of `make.ts` and sends their logins with that of `login.ts`.
 *
 * What was watched is the one thing nobody can get back. So a copy names both accounts by their IDs,
 * comes from a file that was looked at directly before, and counts only after a second read.
 */
import type {
  AccountOn,
  AccountOutcome,
  CopySource,
  Delivery,
  Discord,
  EmbyHistory,
  FileId,
  FilesReady,
  Fingerprint,
  JellyfinItems,
  MediaGate,
  MessageTarget,
  NotSentCode,
  PlannedSwitch,
  RecordsChange,
  RecordsRead,
  Result,
  RunReading,
  Sent,
  Settled,
  Step,
  StepKey,
  StepOf,
  StoredCopy,
  Target,
  Transfer,
  TransferRequest,
  TransferResult,
  Work,
  WorkOf,
} from '../contracts.js';
import type {
  CopyEnd,
  FolderPair,
  MediaServer,
  MovePair,
  Pair,
  Refusal,
  ServerAccountId,
  Time,
} from '../http/answers.js';
import type { WorkCode } from '../http/codes.js';
import {
  accountFact,
  endEmbyReady,
  isProtected,
  mayBeMessaged,
  slotsCovered,
  whoQualifies,
} from '../people/facts.js';
import { isLastCopy } from '../people/matches.js';
import { refuse } from '../refuse.js';
import {
  endWithCode,
  halt,
  isOvertaken,
  readFailed,
  type Ended,
  type Halt,
  type NothingToSend,
  type PlannedStep,
  type StepRules,
  type WorkPlan,
} from './engine.js';
import {
  aboutAccount,
  accountsToMake,
  changedAccount,
  hasMessages,
  madeAccount,
  renamed,
  slotsNow,
  type MakeRules,
} from './make.js';

/**
 * CONTRACT: the shared files name what each of the two nightly classes returns, but not what a copy
 * needs of them together. In the app: `ready` is `filesReady(emby, jellyfin)` of
 * `destination-catalogs.ts`, `known` and `history` are those of `SourceSnapshots`, and `items` is
 * that of `DestinationCatalogs`.
 */
export interface NightlyFiles {
  ready(): Promise<FilesReady>;
  /** Asked inside a transaction, so it does not wait for anything. */
  known(): readonly Fingerprint[];
  history(
    file: FileId,
    account: ServerAccountId<'emby'>,
    signal?: AbortSignal,
  ): Promise<Result<EmbyHistory, 'history_not_ready'>>;
  items(
    file: FileId,
    history: EmbyHistory,
    folders: readonly FolderPair[],
    signal?: AbortSignal,
  ): Promise<Result<JellyfinItems, 'items_not_ready'>>;
}

export interface MoveOptions {
  readonly gate: Pick<
    MediaGate,
    | 'account'
    | 'marksSafe'
    | 'openTransfer'
    | 'openTransferReader'
    | 'planSwitch'
    | 'switchAccount'
    | 'settleSwitch'
  >;
  readonly discord: Pick<Discord, 'readMember' | 'sendEmbyOff'>;
  readonly transfer: Transfer;
  readonly files: NightlyFiles;
  /** From `server/readings.ts` (2.1): a fresh reading of one server, saved. */
  readonly read: RunReading;
  /** Of the same `makeRules` whose steps the engine has, because it remembers what was told. */
  readonly make: Pick<MakeRules, 'tried_again' | 'make_account'>;
  /** One line without anything about anybody, as the engine writes them. */
  readonly log?: (line: string) => void;
  /** For tests. */
  readonly now?: () => number;
}

export interface MoveRules {
  readonly move: WorkPlan<'move'>;
  readonly copy_again: WorkPlan<'copy'>;
  readonly end_emby: WorkPlan<'end_emby'>;
  /**
   * CONTRACT: for the table of the engine in place of the one of `makeRules`, which it asks. For a
   * move it looks at the files first. The table has one rule for each action, whatever the work is.
   * With the other one in the table, a move stops at its first copy into a new account.
   */
  readonly make_account: StepRules<'make_account'>;
  readonly copy: StepRules<'copy'>;
  /** Only for End Emby. See `turnOffRules`. */
  readonly turn_off: StepRules<'turn_off'>;
  readonly send_emby_off: StepRules<'send_emby_off'>;
}

/** How long End Emby waits for the next Emby file (D). */
const NEXT_FILE_MS = 72 * 60 * 60_000;
const SERVERS: readonly MediaServer[] = ['emby', 'jellyfin'];

// --- what was asked for --------------------------------------------------------------------------

/**
 * Whether these pairs can be asked for at all: at least one, and no account and no new slot twice,
 * on either side. For the route, which answers `bad_request`. The work asks again.
 */
export function pairsFit(pairs: readonly MovePair[]): boolean {
  const emby = new Set(pairs.map((pair) => pair.emby));
  const jellyfin = new Set(
    pairs.map((pair) =>
      typeof pair.jellyfin === 'object' ? `slot ${pair.jellyfin.slot}` : pair.jellyfin,
    ),
  );
  return pairs.length > 0 && emby.size === pairs.length && jellyfin.size === pairs.length;
}

type PairWork = WorkOf<'move'> | WorkOf<'copy'> | WorkOf<'end_emby'>;
const hasPairs = (work: Work): work is PairWork =>
  work.kind === 'move' || work.kind === 'copy' || work.kind === 'end_emby';
const pairsOf = (work: Work): readonly MovePair[] => (hasPairs(work) ? work.facts.asked.pairs : []);

/**
 * When the first End Emby that waits for its file has waited long enough, or null if none waits.
 * Nothing in the engine has a clock for that: whoever starts it calls `run` then. The time can have
 * passed already, for example while the person has other open work.
 */
export function lastCopyRunsOutAt(work: readonly Work[]): Time | null {
  const ends = work.flatMap((each) =>
    isLastCopy(each) && each.facts.next_file ? [runsOut(each.facts.next_file)] : [],
  );
  return ends.length ? new Date(Math.min(...ends)).toISOString() : null;
}
const runsOut = ({ turned_off_at }: { readonly turned_off_at: Time }) =>
  Date.parse(turned_off_at) + NEXT_FILE_MS;

/**
 * CONTRACT: the engine has one table of rules by action, and `turn_off` belongs to two kinds of
 * work: End Emby (here) and the work `turn_off` (2.6). This puts both into the one place.
 */
export function turnOffRules(
  end_emby: StepRules<'turn_off'>,
  turn_off: StepRules<'turn_off'>,
): StepRules<'turn_off'> {
  const rulesOf = (work: Work | null) => (work?.kind === 'end_emby' ? end_emby : turn_off);
  return {
    lane: 'other',
    independent: true,
    first_facts: (item) => end_emby.first_facts(item),
    relies_on: (records, work, item) => rulesOf(work).relies_on(records, work, item),
    check: (context) => rulesOf(context.work).check(context),
    settle: (step, records) => rulesOf(records.work(step.work_id)).settle!(step, records),
    lost: (change, step) => rulesOf(change.work(step.work_id)).lost?.(change, step),
  };
}

// --- the two accounts of a pair ------------------------------------------------------------------

type Emby = AccountOn<'emby'>;
type Jellyfin = AccountOn<'jellyfin'>;
interface Found {
  readonly emby: Emby;
  /** Null for an account that is not made yet. */
  readonly jellyfin: Jellyfin | null;
}

const stopWith = (refusal: Refusal<WorkCode>): Halt => ({ how: 'stop', refusal });
const targetOf = <S extends MediaServer>({ server, server_id, account_id, name }: AccountOn<S>) =>
  ({ server, server_id, account_id, name }) as const;
const pairOf = (emby: Emby, jellyfin: Jellyfin): Pair => ({ emby: emby.id, jellyfin: jellyfin.id });

/**
 * The two accounts that one pair names, as our records have them now, or why they cannot be used.
 * Always by their IDs, and a new one by what its own make recorded: never by a slot or a name.
 */
function findPair(records: RecordsRead, work: Work, item: number): Found | Refusal<WorkCode> {
  const asked = pairsOf(work)[item];
  if (!asked) return changedAccount(null);
  const is_new = typeof asked.jellyfin === 'object';
  const emby = records.account(asked.emby);
  const jellyfin =
    typeof asked.jellyfin === 'object'
      ? (madeAccount(records, work, item)?.account ?? null)
      : records.account(asked.jellyfin);
  if (!emby || (!jellyfin && !is_new)) return refuse('not_linked', { account: null });
  const both = jellyfin ? [emby, jellyfin] : [emby];

  // As in `endEmbyReady`: an account that is somebody else's is not named.
  const other = both.find(({ person_id }) => person_id !== work.person_id);
  if (other)
    return refuse('not_linked', {
      account: other.person_id === null ? accountFact(other) : null,
    });
  const { settings } = records.view();
  const barred = both.find((account) => isProtected(account, settings));
  if (barred) return refuse('protected_account', { account: accountFact(barred) });
  const missing = both.find(({ missing_since }) => missing_since !== null);
  if (missing) return refuse('account_missing', { account: accountFact(missing) });
  const foreign = both.find(
    ({ server, server_id }) => server_id !== records.setting(server).server_id,
  );
  if (foreign) return refuse('wrong_server', { server: foreign.server });
  return { emby, jellyfin };
}
const isRefusal = (found: Found | Refusal<WorkCode>): found is Refusal<WorkCode> => 'code' in found;

/**
 * Whether this person may have this pair moved or copied: their plan covers the slot, or they have
 * free access, and the account is on.
 *
 * DECISION: the design has `not_allowed_on` for moving, and does not say who reads the plan for an
 * account that exists. The plan of the last reading decides: a copy gives nobody access, so it does
 * not wait for Discord. Making a new account and sending its login read the member themselves. End
 * Emby does not ask: its last copy saves what was watched, whatever became of the plan.
 */
function notNow(
  records: RecordsRead,
  work: Work,
  item: number,
  { emby, jellyfin }: Found,
): Refusal<WorkCode> | null {
  const person = records.person(work.person_id)!;
  const { accounts, settings } = records.view();
  const { covered, room, allowed } = slotsCovered(person, accounts, settings.plans);
  if (jellyfin) {
    const slot = jellyfin.slot!;
    if (!covered.includes(slot))
      return refuse('not_allowed_on', { slot, allowed, account: accountFact(jellyfin) });
    const pair = pairOf(emby, jellyfin);
    return jellyfin.is_on ? null : refuse('jellyfin_not_ready', { pair, reason: 'jellyfin_off' });
  }
  const { slot } = accountsToMake(work).find((account) => account.item === item)!;
  const there = accounts.find(
    (account) =>
      account.server === 'jellyfin' && account.person_id === person.id && account.slot === slot,
  );
  if (there) return changedAccount(there);
  return covered.includes(slot) || room.includes(slot)
    ? null
    : refuse('not_allowed_on', { slot, allowed, account: null });
}

/** The gate knows none of our IDs, so its refusals name no pair and no account. */
function aboutPair(refusal: Refusal<WorkCode>, { emby, jellyfin }: Found): Refusal<WorkCode> {
  const pair = jellyfin && pairOf(emby, jellyfin);
  switch (refusal.code) {
    case 'jellyfin_not_ready':
      return refuse('jellyfin_not_ready', { pair, reason: refusal.facts.reason });
    case 'marks_not_safe':
      return refuse('marks_not_safe', { pair, copy: null });
    case 'changed':
      return changedAccount(jellyfin);
    case 'account_missing':
      return refuse('account_missing', { account: jellyfin && accountFact(jellyfin) });
    case 'protected_account':
      return refuse('protected_account', { account: jellyfin && accountFact(jellyfin) });
    default:
      return refusal;
  }
}

/** Everything in our own records that the checks here look at, whatever a reading adds to it. */
function basisOf(records: RecordsRead, work: Work): unknown {
  const accounts = records.view().accounts.filter(({ person_id }) => person_id === work.person_id);
  const own = new Set<number>(accounts.map(({ id }) => id));
  return {
    connections: records.connections(),
    jellyfin: records.setting('jellyfin'),
    plans: records.setting('plans'),
    folders: records.setting('folders'),
    person: records.person(work.person_id),
    accounts: accounts.map(({ last_seen_at: _seen, ...account }) => account),
    logins: records.view().logins.filter(({ account_id }) => own.has(account_id)),
    files: work.facts.files,
    next_file: work.facts.next_file,
  };
}

// --- the result of a copy ------------------------------------------------------------------------

type EndedCopy = Extract<Settled<TransferResult>, { state: 'ended' }>;
type KnownEnd = Exclude<EndedCopy, { end: 'result_unknown' }>;
const isKnown = (result: EndedCopy): result is KnownEnd => result.end !== 'result_unknown';
const NOT_KNOWN = { state: 'unknown', refusal: refuse('result_unknown') } as const;
const NOTHING_COUNTED = {
  copied: 0,
  already_there: 0,
  unclear: 0,
  not_found: 0,
  not_written: 0,
} as const;

/** Why the work stops with a copy that is not clean (D). */
function whyNotClean(
  { from: _from, ...copy }: StoredCopy & { readonly end: Exclude<CopyEnd, 'clean'> },
  pair: Pair,
  jellyfin: Jellyfin | null,
): Refusal<WorkCode> {
  switch (copy.end) {
    case 'copy_incomplete':
      return refuse('copy_incomplete', { pair, copy });
    case 'nothing_copied':
      return refuse('nothing_copied', { pair, copy });
    case 'marks_not_safe':
      return refuse('marks_not_safe', { pair, copy });
    case 'stopped_by_owner':
      return refuse('stopped_by_owner', { copy });
    case 'changed':
      return changedAccount(jellyfin);
    case 'library_changed':
      return refuse('library_changed');
    case 'result_unknown':
      return refuse('result_unknown');
  }
}

const accountAt = <S extends MediaServer>(records: RecordsRead, target: Target<S>) => {
  const { server, server_id, account_id } = target as Target;
  return (records
    .view()
    .accounts.find(
      (each) =>
        each.server === server && each.server_id === server_id && each.account_id === account_id,
    ) ?? null) as AccountOn<S> | null;
};

/**
 * When the Emby account of this pair went off, if that is known and later than the work's own moment:
 * it was on again meanwhile, and its last day is only in a file made after that (7, "2.6 reviews").
 * An account that is on has no `off_at`.
 */
function ownMoment(records: RecordsRead, work: Work, item: number): Time | null {
  const pair = pairsOf(work)[item]; // Work without pairs has steps too, and its check stops it.
  const off_at = pair && records.account(pair.emby)?.off_at;
  const { next_file } = work.facts;
  return off_at && next_file && Date.parse(off_at) > Date.parse(next_file.turned_off_at)
    ? off_at
    : null;
}

/** Both accounts of a committed copy still belong to the person of the work. */
const stillLinked = (records: RecordsRead, work: Work, target: StepOf<'copy'>['target']) =>
  target !== null &&
  accountAt(records, target.from)?.person_id === work.person_id &&
  accountAt(records, target.to)?.person_id === work.person_id;

export function moveRules(options: MoveOptions): MoveRules {
  const { gate, discord, transfer, files, read } = options;
  const now = options.now ?? Date.now;
  const log = options.log ?? ((line: string) => console.error(line));
  const time = (): Time => new Date(now()).toISOString();

  // --- the files (I) ---------------------------------------------------------------------------

  /**
   * The two files a copy uses: the ones that the work holds, and otherwise the newest. "Try again"
   * gives the held ones up, so the next copy chooses anew, here and in `nextFiles`.
   */
  async function filesFor(work: Work): Promise<NonNullable<Work['facts']['files']> | Halt> {
    if (work.facts.files) return work.facts.files;
    const { history, items } = await files.ready();
    if (!history.ready) {
      const { reason, last_good_at: made_at } = history;
      return stopWith(refuse('history_not_ready', { reason, made_at }));
    }
    if (!items.ready) {
      const { reason, last_good_at: made_at } = items;
      return stopWith(refuse('items_not_ready', { reason, made_at }));
    }
    return { history: history.id, items: items.id };
  }

  /**
   * The same for the last copy: an Emby file that the app did not know when Emby was turned off,
   * whose import began later, and that was made later (D). All three, so a clock that is wrong is
   * not enough.
   *
   * DECISION: while the next Emby file is there and the Jellyfin file cannot be used, the work goes
   * on waiting, because each night brings a new pair. After the 72 hours it stops with the file that
   * is missing. "Try again" after that copies if the file is there by then, and stops again if not.
   *
   * The file of a pair with a moment of its own (`ownMoment`) has to be made after that too, so the
   * files that another pair used can be too old for it, and it takes the newest.
   *
   * DECISION: the 72 hours stay those of the work, for such a pair too: `goes_on` and
   * `lastCopyRunsOutAt` know no other time.
   */
  async function nextFiles(
    records: RecordsRead,
    work: Work,
    item: number,
  ): Promise<NonNullable<Work['facts']['files']> | Halt> {
    const { files: used, next_file: next } = work.facts;
    const own = ownMoment(records, work, item);
    if (used && !own) return used;
    if (!next) return stopWith(changedAccount(null));
    const { history, items } = await files.ready();
    const later = (at: Time) => Date.parse(at) > Date.parse(next.turned_off_at);
    const is_next =
      history.ready &&
      !next.known.includes(history.fingerprint) &&
      later(history.import_began_at) &&
      later(history.made_at) &&
      (!own || Date.parse(history.made_at) > Date.parse(own));
    if (is_next && items.ready) return { history: history.id, items: items.id };
    if (now() < runsOut(next)) return { how: 'wait_for_file' };
    if (is_next && !items.ready) {
      const { reason, last_good_at: made_at } = items;
      return stopWith(refuse('items_not_ready', { reason, made_at }));
    }
    const facts = history.ready
      ? ({ reason: 'file_too_old', made_at: history.made_at } as const)
      : { reason: history.reason, made_at: history.last_good_at };
    return stopWith(refuse('history_not_ready', facts));
  }
  const isHalt = (chosen: object): chosen is Halt => 'how' in chosen;

  // --- the check of a copy ---------------------------------------------------------------------

  interface Ready {
    readonly emby: Emby;
    readonly jellyfin: Jellyfin | null;
    readonly history: EmbyHistory;
  }

  /**
   * The check of one pair (D), the same before a move, a copy and an End Emby. The history comes
   * first, because it takes longest. Then both servers are read again, and our own records last.
   *
   * It reads whole lists and not single accounts, so an account that was renamed is followed by its
   * ID, and the names that the gate compares are those of now.
   */
  async function checkPair(
    records: RecordsRead,
    work: Work,
    item: number,
    chosen: NonNullable<Work['facts']['files']>,
    stop?: AbortSignal,
  ): Promise<Ready | Halt> {
    const before = findPair(records, work, item);
    if (isRefusal(before)) return stopWith(before);
    const history = await files.history(chosen.history, before.emby.account_id, stop);
    if (!history.ok) return stopWith(history.refusal);
    for (const server of SERVERS) {
      const seen = await read(server);
      if (!seen.ok) return halt(seen.refusal, server);
    }
    const safe = await gate.marksSafe();
    if (!safe.ok) return halt(aboutPair(safe.refusal, before), 'jellyfin');
    const found = findPair(records, work, item);
    if (isRefusal(found)) return stopWith(found);
    const refused = work.kind === 'end_emby' ? null : notNow(records, work, item, found);
    return refused ? stopWith(refused) : { ...found, history: history.value };
  }

  /** The check of a copy, and what End Emby asks besides (D). */
  async function checkEnd(
    records: RecordsRead,
    work: Work,
    item: number,
    stop?: AbortSignal,
  ): Promise<(Ready & { readonly jellyfin: Jellyfin }) | Halt> {
    const chosen = await filesFor(work);
    if (isHalt(chosen)) return chosen;
    const checked = await checkPair(records, work, item, chosen, stop);
    if ('how' in checked) return checked;
    const { emby, jellyfin, history } = checked;
    if (!jellyfin) return stopWith(changedAccount(null));
    const newest = await files.ready();
    const { logins, settings } = records.view();
    const ready = endEmbyReady(emby, jellyfin, logins, newest, settings);
    return ready.ready ? { emby, jellyfin, history } : stopWith(ready.refusal);
  }

  /**
   * The check of the whole work: every pair, before the first step (D). A single pair of accounts
   * that exist is left to its first step, which asks exactly the same.
   */
  async function checkAll(work: PairWork, records: RecordsRead): Promise<Halt | null> {
    const pairs = pairsOf(work);
    if (!pairsFit(pairs)) return stopWith(changedAccount(null));
    if (pairs.length === 1 && typeof pairs[0]!.jellyfin !== 'object') return null;
    for (const item of pairs.keys()) {
      if (work.kind === 'end_emby') {
        const checked = await checkEnd(records, work, item);
        if ('how' in checked) return checked;
        continue;
      }
      const chosen = await filesFor(work);
      if (isHalt(chosen)) return chosen;
      const checked = await checkPair(records, work, item, chosen);
      if ('how' in checked) return checked;
    }
    return null;
  }

  /**
   * Nothing is made that cannot be copied. The plan is asked only until the first step is done, and
   * after that days can pass: the app was off, or the owner tried again later. So the files are read
   * once more before each later account, as its copy will read them.
   *
   * This works only if the engine has this rule and not the one of `makeRules`, and no type says so.
   * So the plan notes each account that is still to be made, this rule notes that it was asked, and
   * the copy asks both (`madeUnasked`). It cannot tell after a restart between the make and the copy:
   * then neither was noted, and the copy goes on.
   */
  const to_make = new Map<string, 'seen' | 'asked'>();
  const pairKey = (work: Work, item: number) => `${work.id} ${item}`;
  function noteToMake(work: Work, item: number, records: RecordsRead): void {
    const begun = records
      .steps(work.id)
      .some(
        ({ n, state }) =>
          n === item * 4 + 1 && (state === 'sent' || state === 'unknown' || state === 'done'),
      );
    const key = pairKey(work, item);
    if (!begun && !to_make.has(key)) to_make.set(key, 'seen');
  }
  /** The engine writes only the name of an error, so the name says what is wrong. */
  function madeUnasked(work: Work, item: number): void {
    if (to_make.get(pairKey(work, item)) !== 'seen') return;
    const error = new Error('The engine has another `make_account` than that of `moveRules`.');
    error.name = 'WrongMakeAccount';
    throw error;
  }
  const make_account: StepRules<'make_account'> = {
    ...options.make.make_account,
    async check(context) {
      const { records, work, item, stop } = context;
      if (work.kind === 'move') to_make.set(pairKey(work, item), 'asked');
      if (work.kind === 'move' && records.steps(work.id).some(({ state }) => state === 'done')) {
        const chosen = await filesFor(work);
        if (isHalt(chosen)) return chosen;
        const checked = await checkPair(records, work, item, chosen, stop);
        if ('how' in checked) return checked;
        const folders = records.setting('folders');
        const items = await files.items(chosen.items, checked.history, folders, stop);
        if (!items.ok) return stopWith(items.refusal);
      }
      return options.make.make_account.check(context);
    },
  };

  // --- the plans -------------------------------------------------------------------------------

  /** Work without a pair would have no step, and so be done at once instead of refused. */
  const itemsOf = (work: PairWork) => (pairsOf(work).length ? [...pairsOf(work).keys()] : [0]);

  /**
   * False for a copy that has started and is not clean, and for work that the owner stopped: the
   * way on is new work (D). Whether both accounts can still be used is asked by the checks, which
   * then say what is wrong.
   */
  const mayTryAgain = (work: Work, steps: readonly Step[]) =>
    work.code !== 'stopped_by_owner' &&
    steps.every(
      (step) =>
        step.action !== 'copy' ||
        step.sent_at === null ||
        (step.state === 'done' && step.facts.copy?.end === 'clean'),
    );

  const move: WorkPlan<'move'> = {
    steps: (work, records) =>
      itemsOf(work).flatMap((item): PlannedStep[] => {
        const copying: PlannedStep = { n: item * 4 + 3, action: 'copy', item };
        if (typeof pairsOf(work)[item]?.jellyfin !== 'object') return [copying];
        noteToMake(work, item, records);
        return [
          { n: item * 4 + 1, action: 'make_account', item },
          { n: item * 4 + 2, action: 'apply_template', item },
          copying,
          // Without Discord the login stays `held` (D).
          ...(hasMessages(records, records.person(work.person_id)!)
            ? [{ n: item * 4 + 4, action: 'send_login', item } as const]
            : []),
        ];
      }),
    check: checkAll,
    reason_gone: () => null, // Never automatic (F).
    may_try_again: mayTryAgain,
    tried_again: (work) => options.make.tried_again(work),
    rename(work, names, steps) {
      const accounts = renamed(accountsToMake(work), names, steps);
      if (!accounts) return null;
      const pairs = work.facts.asked.pairs.map((pair, item): MovePair => {
        const account = accounts.find((each) => each.item === item);
        if (!account) return pair;
        const { slot, typed_name } = account;
        return { emby: pair.emby, jellyfin: { slot, typed_name } };
      });
      return { pairs };
    },
  };

  const copy_again: WorkPlan<'copy'> = {
    steps: (work) => itemsOf(work).map((item) => ({ n: item + 1, action: 'copy', item })),
    check: checkAll,
    reason_gone: () => null, // Never automatic (F).
    may_try_again: mayTryAgain,
  };

  const end_emby: WorkPlan<'end_emby'> = {
    /**
     * Every account is off before the first copy, so that one wait is enough for all of them. A pair
     * that has to wait for a later file is copied last, or it would hold up the others.
     */
    steps: (work, records) => [
      ...itemsOf(work).flatMap((item): PlannedStep[] => [
        { n: item * 3 + 1, action: 'turn_off', item },
        ...(hasMessages(records, records.person(work.person_id)!)
          ? [{ n: item * 3 + 2, action: 'send_emby_off', item } as const]
          : []),
      ]),
      ...[
        ...itemsOf(work).filter((item) => !ownMoment(records, work, item)),
        ...itemsOf(work).filter((item) => ownMoment(records, work, item)),
      ].map((item) => ({ n: item * 3 + 3, action: 'copy', item }) as const),
    ],
    check: checkAll,
    reason_gone: () => null, // Never automatic (F).
    may_try_again: mayTryAgain,
    /** There is an Emby file that was not known at the turn-off, or the wait is over. */
    goes_on({ facts: { next_file: next } }) {
      return (
        !next ||
        now() >= runsOut(next) ||
        files.known().some((fingerprint) => !next.known.includes(fingerprint))
      );
    },
  };

  // --- copy ------------------------------------------------------------------------------------

  /**
   * What a copy that ended leaves behind, in the commit that settles its step (C).
   *
   * DECISION: `begun` is given when it is settled by reading, which can be long after it was left.
   * The result of a copy that began later then stays with the account, because that one is the last.
   */
  function copyEnded(
    work: Work,
    step: Pick<StepOf<'copy'>, 'target'> & { readonly item: number },
    from: CopySource,
    history_at: Time,
    { end, counts }: KnownEnd,
    begun: StoredCopy | null,
  ): Ended<'copy'> {
    const { target, item } = step;
    if (target === null) throw new Error('A copy that was sent has its target.');
    let copy: StoredCopy = { from, end, at: time(), history_at, counts };
    let stops: Refusal<WorkCode> | undefined;
    return {
      how: 'ended',
      outcome: { state: 'done', value: { item, copy } },
      write(change, key) {
        const emby = accountAt(change, target.from);
        const jellyfin = accountAt(change, target.to);
        // The last look at both links is in the commit that says "copied" (4.1, 7).
        if (copy.end === 'clean' && !stillLinked(change, work, target)) {
          copy = { ...copy, end: 'changed' };
          change.saveStepFacts<'copy'>(key, { item, copy });
        }
        const last = jellyfin?.copy_facts;
        const is_last = !begun || !last || Date.parse(last.at) <= Date.parse(begun.at);
        if (jellyfin && is_last) change.saveCopy(jellyfin.id, copy);
        change.addHistory({
          person_id: work.person_id,
          code: 'history_copied',
          facts: {
            from: { server: 'emby', account: target.from.name },
            to: { server: 'jellyfin', account: target.to.name },
            end: copy.end,
            counts: copy.counts,
          },
        });
        const { end: ended } = copy;
        if (ended === 'clean') return;
        stops =
          emby && jellyfin
            ? whyNotClean({ ...copy, end: ended }, pairOf(emby, jellyfin), jellyfin)
            : changedAccount(jellyfin);
      },
      /** Read by the engine after `write`, in the same commit. */
      get stops() {
        return stops;
      },
    };
  }

  /**
   * A copy without a known result is the last one into this account all the same, so an earlier
   * clean one does not go on counting (C). Only its settling, or a new copy, changes that.
   */
  function saveNotKnown(
    change: RecordsChange,
    to: Target<'jellyfin'>,
    copy: StoredCopy | null,
  ): void {
    const jellyfin = accountAt(change, to);
    if (jellyfin && copy) change.saveCopy(jellyfin.id, copy);
  }

  const copy: StepRules<'copy'> = {
    lane: 'copying',
    stoppable: true,
    first_facts: (item) => ({ item, copy: null }),
    relies_on: basisOf,

    async check({ records, work, key, item, stop }) {
      const last = work.kind === 'end_emby';
      madeUnasked(work, item);
      if (!pairsFit(pairsOf(work))) return stopWith(changedAccount(null));
      const chosen = await (last ? nextFiles(records, work, item) : filesFor(work));
      if (isHalt(chosen)) return chosen;
      const checked = await checkPair(records, work, item, chosen, stop);
      if ('how' in checked) return checked;
      const { emby, jellyfin, history } = checked;
      // In a move it is the account that this work made for this very pair.
      if (!jellyfin) return stopWith(changedAccount(null));
      const folders = records.setting('folders');
      const items = await files.items(chosen.items, history, folders, stop);
      if (!items.ok) return stopWith(items.refusal);

      const target = { from: targetOf(emby), to: targetOf(jellyfin) };
      const { from, made_at } = history;
      const { files: files_before } = work.facts;
      /** What is known of it should the app end before it does. */
      const begun: StoredCopy = {
        from: { server_id: emby.server_id, account_id: emby.account_id },
        end: 'result_unknown',
        at: time(),
        history_at: made_at,
        counts: NOTHING_COUNTED,
      };
      const not = (refusal: Refusal<WorkCode>) =>
        stop.aborted
          ? stopWith(refuse('stopped_by_owner', { copy: null }))
          : halt(aboutPair(refusal, checked), 'jellyfin');
      const isClosing = () => stop.aborted && stop.reason === 'closing';
      return {
        how: 'send',
        target,
        facts: { item, copy: begun },
        login: null,
        // The files are kept, and used, until the work ends (I).
        mark: (change) => change.saveWorkFacts(work.id, { files: chosen }),
        unmark(change) {
          change.saveWorkFacts(work.id, { files: files_before });
          change.saveStepFacts<'copy'>(key, { item, copy: null });
        },
        async send(step) {
          // Only the last copy may write to an account that was turned off meanwhile (D).
          const opened = await gate.openTransfer(step, last);
          // The app is closing: the step stays `sent` and is read at the next start (D).
          if (isClosing()) return null;
          if (!opened.ok) {
            const because = { state: 'not_sent', refusal: opened.refusal } as const;
            return { how: 'not_sent', because, then: not(opened.refusal) };
          }
          const request: TransferRequest = {
            step,
            client: opened.value,
            history,
            items: items.value,
            folders,
            still_linked: () =>
              stillLinked(records, work, step.target)
                ? { ok: true, value: undefined }
                : { ok: false, refusal: changedAccount(jellyfin) },
            stop,
          };
          const result = await transfer.copy(request).catch((error: unknown) => {
            // A fault of our own. Marks can be written, so an earlier clean copy counts no more.
            const kind = error instanceof Error ? error.name : 'unknown';
            log(`unexpected work/copy ${work.id} ${kind}`);
            return null;
          });
          // DECISION: a copy that is clean had ended before the app began to close, so that is kept.
          if (isClosing() && !(result?.state === 'ended' && result.end === 'clean')) return null;
          if (result?.state === 'nothing_sent')
            return { how: 'not_sent', because: result, then: not(result.refusal) };
          if (!result || !isKnown(result))
            return {
              how: 'ended',
              outcome: NOT_KNOWN,
              write: (change) => saveNotKnown(change, step.target.to, begun),
            };
          return copyEnded(work, { target: step.target, item }, from, made_at, result, null);
        },
      };
    },

    /**
     * Reads what came of it, with its own two files and no others: with a newer one, a title that was
     * removed since would not be missed, and the copy would look clean. If one of them cannot be read
     * any more it stays unknown, and "Leave it" and a new copy are the way on (D).
     */
    async settle({ work_id, target, facts: { item, copy: begun } }, records) {
      const unknown: Ended<'copy'> = { how: 'ended', outcome: NOT_KNOWN };
      const work = records.work(work_id)!;
      const used = work.facts.files;
      if (!used) return unknown;
      const history = await files.history(used.history, target.from.account_id);
      if (!history.ok) return unknown;
      const folders = records.setting('folders');
      const items = await files.items(used.items, history.value, folders);
      if (!items.ok) return unknown;
      const client = await gate.openTransferReader(target.to);
      if (!client.ok) return unknown;
      const settled = await transfer.settle({
        target,
        client: client.value,
        history: history.value,
        items: items.value,
        folders,
        // Closing the gate ends its reads. There is nothing here that writes.
        stop: new AbortController().signal,
      });
      if (!settled.ok || !isKnown(settled.value)) return unknown;
      const { from, made_at } = history.value;
      return copyEnded(work, { target, item }, from, made_at, settled.value, begun);
    },

    lost(change, { target, facts }) {
      if (target) saveNotKnown(change, target.to, facts.copy);
    },
  };

  // --- turn_off, for End Emby ------------------------------------------------------------------

  /**
   * The Emby account is off, by us or already. From here on the work waits for the next file, and an
   * earlier End Emby that still waits is replaced once this one has turned off the Emby account of
   * every pair of it (D). Until then, and if this one stops before, it stays and copies all its pairs.
   * A pair that is in both is then copied twice.
   *
   * DECISION: the moment is that of the commit and not of the request, so a file that was made
   * between the two is not taken. With several accounts the last one counts for all of them.
   */
  function isOff(change: RecordsChange, work_id: Work['id']): void {
    const work = change.work(work_id)!;
    const next_file = { turned_off_at: time(), known: files.known() };
    change.saveWorkFacts<'end_emby'>(work_id, { next_file });
    const off = change
      .steps(work_id)
      .flatMap((step) =>
        step.action === 'turn_off' && step.state === 'done' ? [step.facts.item] : [],
      );
    const taken_over = pairsOf(work).filter((_, item) => off.includes(item));
    const replaced = change
      .view()
      .work.filter(
        (other) =>
          other.id < work_id &&
          other.person_id === work.person_id &&
          other.kind === 'end_emby' &&
          isLastCopy(other) &&
          other.facts.asked.pairs.every((old) =>
            taken_over.some(({ emby, jellyfin }) => emby === old.emby && jellyfin === old.jellyfin),
          ),
      );
    for (const other of replaced)
      endWithCode(change, other, {
        state: 'stopped',
        refusal: refuse('stopped_by_owner', { copy: null }),
      });
  }

  /**
   * Whether newer work has switched the Emby account of this pair after our turn-off of it was sent:
   * the engine's test, by the number of the work (7, "2.6 reviews"). The result of ours can be read
   * much later, and the account as it is by then is what the newer work made of it. For the message
   * that follows the turn-off. Only the attempt that is `done` counts: a refused one was overtaken by
   * our own next attempt.
   */
  const offIsOvertaken = (records: RecordsRead, work: Work, item: number): boolean =>
    records
      .steps(work.id)
      .some(
        (step) =>
          step.action === 'turn_off' &&
          step.state === 'done' &&
          step.facts.item === item &&
          isOvertaken(records, step),
      );

  /**
   * The End Emby that turned the account off owns the message about it, if that message arrived (7,
   * "2.6 reviews"). So this work sends none when it only found the account off, and the person was
   * told about the last turn-off by an End Emby: by the one that turned it off, which is the one in
   * the work with the highest number (the account can have been on again after an earlier one), or
   * by a later one. Only a message to the same Discord account that named the same Jellyfin account
   * counts: the accounts can have changed hands since.
   */
  function toldByAnother(
    records: RecordsRead,
    work: Work,
    item: number,
    now: MessageTarget,
  ): boolean {
    const { emby } = pairsOf(work)[item]!;
    const isSame = (told: MessageTarget | null) =>
      told !== null &&
      told.discord_id === now.discord_id &&
      told.account.server_id === now.account.server_id &&
      told.account.account_id === now.account.account_id;
    if (records.account(emby)?.off_by !== 'emby_ended') return false;
    const isDoneTurnOff = (step: Step) => step.action === 'turn_off' && step.state === 'done';
    const passed = records
      .steps(work.id)
      .some((step) => isDoneTurnOff(step) && step.facts.item === item && step.sent_at === null);
    if (!passed) return false;
    const ends = records.view().work.flatMap((other) =>
      other.kind === 'end_emby' && other.id !== work.id
        ? records
            .steps(other.id)
            .filter((step) => isDoneTurnOff(step) && step.sent_at !== null)
            .filter((step) => pairsOf(other)[step.facts.item]?.emby === emby)
        : [],
    );
    const last = ends.find((step) => ends.every(({ work_id }) => work_id <= step.work_id));
    if (last === undefined) return false;
    // Told by that one, or by a later one that found the account off and told in its place.
    return records
      .view()
      .work.some(
        (other) =>
          other.kind === 'end_emby' &&
          other.id !== work.id &&
          other.id >= last.work_id &&
          records
            .steps(other.id)
            .some(
              (step) =>
                step.action === 'send_emby_off' &&
                step.state === 'done' &&
                pairsOf(other)[step.facts.item]?.emby === emby &&
                isSame(step.target),
            ),
      );
  }

  function turnedOff(
    work_id: Work['id'],
    item: number,
    target: Target<'emby'>,
    planned: PlannedSwitch,
    outcome: Sent<AccountOutcome> | { readonly state: 'already'; readonly target: Target },
  ): Ended<'turn_off'> {
    if (outcome.state === 'unknown') return { how: 'ended', outcome };
    let stops: Refusal<WorkCode> | undefined;
    return {
      how: 'ended',
      outcome:
        outcome.state === 'done'
          ? { state: 'done', value: { item, planned, is_on: null } }
          : outcome,
      write(change, key) {
        const account = accountAt(change, target);
        // What this step shows is written with the step, and nothing of it about the account.
        if (isOvertaken(change, key)) {
          stops = changedAccount(account);
          return;
        }
        // `off_by` stays as it is: this app did not turn it off (D).
        if (outcome.state === 'already') return isOff(change, work_id);
        if (outcome.state !== 'done') return;
        const facts = { server: 'emby', account: target.name, off_by: 'emby_ended' } as const;
        if (account)
          change.setAccountOn(account.id, { is_on: false, off_by: 'emby_ended', off_at: time() });
        const { person_id } = change.work(work_id)!;
        change.addHistory({ person_id, code: 'account_turned_off', facts });
        isOff(change, work_id);
      },
      /** Read by the engine after `write`, in the same commit. */
      get stops() {
        return stops;
      },
    };
  }

  const turn_off: StepRules<'turn_off'> = {
    lane: 'other',
    independent: true,
    first_facts: (item) => ({ item, planned: null, is_on: null }),
    relies_on: basisOf,

    async check({ records, work, item, stop }) {
      if (!pairsFit(pairsOf(work))) return stopWith(changedAccount(null));
      const checked = await checkEnd(records, work, item, stop);
      if ('how' in checked) return checked;
      const { emby } = checked;
      const target: Target<'emby'> = targetOf(emby);
      const about = (refusal: Refusal<NotSentCode>) => halt(aboutEmby(refusal, emby), 'emby');
      const planned = await gate.planSwitch(target, false);
      if (!planned.ok) return about(planned.refusal);
      const plan = planned.value;
      if ('already' in plan)
        return {
          how: 'nothing_to_send',
          write(change, key) {
            change.settleStep<'turn_off'>(key, { state: 'already', target });
            isOff(change, work.id);
          },
        };
      return {
        how: 'send',
        target,
        facts: { item, planned: plan, is_on: null },
        login: null,
        async send(step) {
          const outcome = await gate.switchAccount(step, plan);
          return outcome.state === 'not_sent'
            ? { how: 'not_sent', because: outcome, then: about(outcome.refusal) }
            : turnedOff(work.id, item, target, plan, outcome);
        },
      };
    },

    async settle({ work_id, target, facts: { item, planned }, sent_at }) {
      if (!planned || target.server !== 'emby')
        throw new Error('Turning an Emby account off has its plan.');
      const outcome = await gate.settleSwitch(target, planned, sent_at);
      return turnedOff(work_id, item, target, planned, outcome);
    },
  };

  // --- send_emby_off ---------------------------------------------------------------------------

  /** The history line of a message. The account is the one to sign in with. */
  const messageLine = (
    { person_id, account }: MessageTarget,
    how:
      | { readonly state: 'done'; readonly code: null }
      | { readonly state: 'refused' | 'unknown' | 'not_done'; readonly code: WorkCode },
  ) =>
    ({
      person_id,
      code: 'emby_off_message',
      facts: { server: 'jellyfin', account: account.name, ...how },
    }) as const;

  /**
   * Nothing is sent, and the work goes on. DECISION: also when the Jellyfin account is another one
   * by now. For a login that stops the work; here the last copy must still run, and looks for itself.
   */
  const withheld = (target: MessageTarget, refusal: Refusal<NotSentCode>): NothingToSend => ({
    how: 'nothing_to_send',
    write(change, key) {
      change.refuseMessage<'send_emby_off'>(key, target, refusal);
      change.addHistory(messageLine(target, { state: 'not_done', code: refusal.code }));
    },
  });

  /** A read that failed for an hour ends only the message (D). */
  function messageHalt(target: MessageTarget, refusal: Refusal<NotSentCode>): Halt | NothingToSend {
    const give_up = withheld(target, refusal);
    if (!readFailed(refusal)) return give_up;
    const halted = halt(refusal, 'discord');
    return halted.how === 'wait' ? { ...halted, give_up } : halted;
  }

  /** Who is told, and about which account. Null if there is nobody or nothing to name. */
  function messageTarget(records: RecordsRead, work: Work, item: number) {
    const { discord_id } = records.person(work.person_id)!;
    const asked = pairsOf(work)[item]?.jellyfin;
    const account = typeof asked === 'number' ? records.account(asked) : null;
    if (discord_id === null || !account) return null;
    const target: MessageTarget = {
      person_id: work.person_id,
      discord_id,
      account: targetOf(account),
    };
    return { target, account };
  }

  const messageEnded = (
    target: MessageTarget,
    item: number,
    outcome: Sent<Delivery>,
  ): Ended<'send_emby_off'> =>
    outcome.state === 'done'
      ? {
          how: 'ended',
          outcome: { state: 'done', value: { item, message_id: outcome.value.message_id } },
          write: (change) => change.addHistory(messageLine(target, { state: 'done', code: null })),
        }
      : {
          how: 'ended',
          outcome,
          write(change) {
            const { state, refusal } = outcome;
            change.addHistory(messageLine(target, { state, code: refusal.code }));
          },
        };

  const send_emby_off: StepRules<'send_emby_off'> = {
    lane: 'other',
    first_facts: (item) => ({ item, message_id: null }),
    relies_on: basisOf,

    async check({ records, work, item }) {
      const found = messageTarget(records, work, item);
      if (!found) return stopWith(changedAccount(null));
      const { target, account } = found;
      const person = records.person(work.person_id)!;
      const not = (refusal: Refusal<NotSentCode>) => messageHalt(target, refusal);
      if (account.person_id !== person.id) return not(changedAccount(account));
      // DECISION: it says that Emby is off because of this work. Newer work has decided since, and
      // may have turned it on again, so nobody is told.
      if (offIsOvertaken(records, work, item)) return not(changedAccount(account));
      if (toldByAnother(records, work, item, target))
        return {
          how: 'nothing_to_send',
          // DECISION: no history line. One that says "not sent" would read as if nobody was told.
          write: (change, key) =>
            change.refuseMessage<'send_emby_off'>(key, target, changedAccount(account)),
        };
      if (!hasMessages(records, person))
        return not(refuse('not_connected', { service: 'discord' }));

      // It says that they sign in with this account, so that has to be true.
      const seen = await gate.account(target.account);
      if (!seen.ok) return not(aboutAccount(seen.refusal, account));
      if (seen.value.protected)
        return not(refuse('protected_account', { account: accountFact(account) }));
      if (!seen.value.is_on)
        return not(refuse('jellyfin_not_ready', { pair: null, reason: 'jellyfin_off' }));

      // The last look is at the person: their roles are what changes most often.
      const reading = await discord.readMember(target.discord_id);
      if (reading.state === 'not_known') return not(reading.refusal);
      if (reading.state !== 'member') return not(refuse('not_a_member'));
      const plans = records.setting('plans');
      const as_read = { ...person, in_server: true, roles: reading.member.roles };
      const qualifying = whoQualifies(as_read, plans);
      const plan = qualifying.state === 'yes' ? qualifying.plan : null;
      const { covered, allowed } = slotsNow(records, person, plan);
      const slot = account.slot!;
      const may = mayBeMessaged(as_read, plans, records.setting('discord'));
      if (!may.may || !covered.includes(slot))
        return not(refuse('not_allowed_on', { slot, allowed, account: accountFact(account) }));

      const { public_url } = records.setting('jellyfin');
      return {
        how: 'send',
        target,
        facts: { item, message_id: null },
        login: null,
        async send(step) {
          const outcome = await discord.sendEmbyOff(step, public_url);
          return outcome.state === 'not_sent'
            ? { how: 'not_sent', because: outcome, then: not(outcome.refusal) }
            : messageEnded(target, item, outcome);
        },
      };
    },

    give_up({ records, work, item }, refusal) {
      const found = messageTarget(records, work, item);
      return found && withheld(found.target, refusal);
    },

    // No `settle`: nobody can read whether a message arrived (D).

    lost(change, { target }) {
      if (target)
        change.addHistory(messageLine(target, { state: 'unknown', code: 'result_unknown' }));
    },
  };

  return { move, copy_again, end_emby, make_account, copy, turn_off, send_emby_off };
}

/** `aboutAccount` for an Emby account. */
function aboutEmby(refusal: Refusal<NotSentCode>, account: Emby): Refusal<NotSentCode> {
  if (refusal.code === 'changed') return changedAccount(account);
  if (refusal.code === 'account_missing')
    return refuse('account_missing', { account: accountFact(account) });
  if (refusal.code === 'protected_account')
    return refuse('protected_account', { account: accountFact(account) });
  return refusal;
}
