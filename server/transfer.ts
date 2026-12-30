/**
 * Copies what one person watched and marked as favorite from their Emby account to their Jellyfin
 * account (decisions B, C and D; safeguards 3, 4 and 7 of docs/rewrite/design/04-architecture.md).
 *
 * It reads Emby only from the nightly file, writes only through the client the gate hands it, only
 * adds marks, and calls nothing copied that a second read did not show. It stores and logs nothing:
 * the result holds counts, never a title.
 */
import type {
  EmbyHistory,
  GateRefused,
  JellyfinItems,
  ReadBack,
  Result,
  Settled,
  StepTargets,
  Transfer,
  TransferClient,
  TransferReader,
  TransferRequest,
  TransferResult,
} from './contracts.js';
import type { CopyCounts, CopyEnd, FolderPair, Refusal } from './http/answers.js';
import { SHARED_CODES, type WorkCode } from './http/codes.js';
import { MediaError } from './errors.js';
import { createMatcher, type MatchPlan } from './matching.js';
import { CatalogChangedError, type MediaItem, type MediaUserDataPatch } from './media.js';
import {
  captureExpectation,
  evaluateExpectation,
  type VerificationExpectation,
} from './migration-verification.js';
import {
  hasMigrationState,
  mergeUserData,
  migrateItemState,
  migrationDetails,
  prepareMigrationCapabilities,
  statePlan,
} from './migration.js';
import { refuse } from './refuse.js';

type NothingSentRefusal = Extract<TransferResult, { state: 'nothing_sent' }>['refusal'];
type ReadRefusal = Refusal<'library_changed' | 'media_offline' | 'media_refused' | 'unexpected'>;

/** Every copy carries both marks, and only these two (4.1, 3). */
const SCOPE = 'played_favorites';
/** Writes between two checks of the account and its permissions (4.1, 7). */
const WRITES_PER_CHECK = 100;
/**
 * Requests for titles in one read-back. DECISION: 200. That finds about ten changed titles among
 * thousands, and settles every list of up to 100 whatever has changed. A library that has changed
 * as a whole refuses every read, and must come to an end.
 */
const READS_PER_READ_BACK = 200;

const NOTHING_SENT_CODES: ReadonlySet<string> = new Set([
  ...SHARED_CODES,
  'library_changed',
  'stopped_by_owner',
]);
/** What a check answers when the account, its permissions or a link is no longer as it was. */
const CHANGED_CODES: ReadonlySet<string> = new Set([
  'changed',
  'wrong_server',
  'account_missing',
  'protected_account',
  'jellyfin_not_ready',
  'not_linked',
]);

/** Carries a refusal out of the write loop, which can only be stopped by an error. */
class Halted extends Error implements GateRefused {
  constructor(readonly refusal: Refusal<WorkCode>) {
    super(refusal.code);
    this.name = 'Halted';
  }
}

/** The titles of both files that this copy is about. */
interface FileTitles {
  /** Emby titles with a mark. */
  readonly entries: readonly MediaItem[];
  /** Jellyfin titles that may match them, and the series these belong to. */
  readonly asked: readonly MediaItem[];
}

/** One matched Jellyfin title and what a read must show for it. */
interface Expected {
  readonly title: VerificationExpectation;
  readonly series: VerificationExpectation | null;
}

/** What a read showed. */
interface Reading {
  readonly live: ReadonlyMap<string, MediaItem>;
  /** Titles that are no longer what the Jellyfin file said. Their marks were not read. */
  readonly changed: ReadonlySet<string>;
}

interface Found {
  readonly plan: MatchPlan;
  readonly expected: ReadonlyMap<string, Expected>;
}

type Shown = ReadonlyMap<string, 'there' | 'missing' | 'different'>;

const changed = () => refuse('changed', { seen: null, account: null, is_on: null });
const stoppedByOwner = () => refuse('stopped_by_owner', { copy: null });

/** Whether both files and the client belong to exactly the accounts of the committed step. */
function sameAccounts(
  target: StepTargets['copy'],
  history: EmbyHistory,
  items: JellyfinItems,
  client: TransferReader,
): boolean {
  const { from, to } = target;
  return (
    from.server === 'emby' &&
    history.from.server_id === from.server_id &&
    history.from.account_id === from.account_id &&
    to.server === 'jellyfin' &&
    client.target.server === to.server &&
    client.target.server_id === to.server_id &&
    client.target.account_id === to.account_id &&
    client.target.name === to.name &&
    // DECISION: the design names only the history and the client. Titles of another Jellyfin server
    // are refused in the same way, because their IDs mean nothing on this one.
    items.server_id === to.server_id
  );
}

function readRefusal(error: unknown): ReadRefusal {
  if (error instanceof CatalogChangedError) return refuse('library_changed');
  if (!(error instanceof MediaError)) return refuse('unexpected');
  return error.statusCode === 401 || error.statusCode === 403
    ? refuse('media_refused', { server: 'jellyfin' })
    : refuse('media_offline', { server: 'jellyfin' });
}

/** `Halted`, or the gate's own error: something here said no, and the error says why. */
function isRefused(error: unknown): error is GateRefused {
  if (!(error instanceof Error) || !('refusal' in error)) return false;
  const { refusal } = error;
  return typeof refusal === 'object' && refusal !== null && 'code' in refusal;
}

const haltReason = (error: unknown): Refusal<WorkCode> =>
  isRefused(error) ? error.refusal : readRefusal(error);

const pathMappings = (folders: readonly FolderPair[]) =>
  folders.map(({ source, target }) => ({ source, target }));

/** `titles` and, once each, the series of theirs that the file has. */
function withSeries(
  titles: readonly MediaItem[],
  file: ReadonlyMap<string, MediaItem>,
): MediaItem[] {
  const all = new Map(titles.map((title) => [title.Id, title]));
  for (const title of titles) {
    const series = title.SeriesId === undefined ? undefined : file.get(title.SeriesId);
    if (series) all.set(series.Id, series);
  }
  return [...all.values()];
}

const markedEntries = (history: EmbyHistory) =>
  history.entries.filter((entry) => hasMigrationState(entry, SCOPE));

function fileTitles(
  history: EmbyHistory,
  items: JellyfinItems,
  folders: readonly FolderPair[],
): FileTitles {
  const entries = markedEntries(history);
  const matcher = createMatcher([...items.items], pathMappings(folders));
  const file = new Map(items.items.map((item) => [item.Id, item]));
  return { entries, asked: withSeries(matcher.candidates(entries), file) };
}

/** What a read must show for each matched title: the marks to add, and those it has already. */
function expectations(
  plan: MatchPlan,
  live: ReadonlyMap<string, MediaItem>,
): ReadonlyMap<string, Expected> {
  const wanted = new Map<string, { target: MediaItem; marks: MediaUserDataPatch }>();
  for (const { source, target } of plan.matches) {
    // Against a title without marks the carried merge answers every mark that Emby has.
    const marks = mergeUserData(source, { ...target, UserData: {} }, SCOPE);
    // Two Emby versions of one Jellyfin title are one title here.
    wanted.set(target.Id, { target, marks: { ...wanted.get(target.Id)?.marks, ...marks } });
  }
  return new Map(
    [...wanted].map(([id, { target, marks }]) => {
      const series = target.SeriesId === undefined ? undefined : live.get(target.SeriesId);
      return [
        id,
        {
          title: captureExpectation(target, marks, SCOPE),
          series: series ? captureExpectation({ ...series, UserData: {} }, {}, SCOPE) : null,
        },
      ];
    }),
  );
}

/** Reads titles as this member sees them now. One that is no longer as in the file is an error. */
async function readTitles(
  client: TransferReader,
  titles: readonly MediaItem[],
): Promise<ReadonlyMap<string, MediaItem>> {
  if (!titles.length) return new Map();
  const items = await client.destinationItems(client.target.account_id, [...titles]);
  return new Map(items.map((item) => [item.Id, item]));
}

/**
 * Reads titles to see what a copy did. The client refuses a whole read as soon as one title has
 * changed, which a metadata refresh does at any time. So such a read is repeated in halves, until
 * the changed title is alone. Every other failure, and too many reads, is an error.
 */
async function readForResult(
  client: TransferReader,
  titles: readonly MediaItem[],
  closing: AbortSignal | null,
): Promise<Reading> {
  const live = new Map<string, MediaItem>();
  const changed = new Set<string>();
  let reads = 0;
  const read = async (part: readonly MediaItem[]): Promise<void> => {
    if (closing?.aborted || reads === READS_PER_READ_BACK)
      throw new CatalogChangedError('The read-back was given up.');
    reads++;
    try {
      for (const [id, item] of await readTitles(client, part)) live.set(id, item);
    } catch (error) {
      if (!(error instanceof CatalogChangedError)) throw error;
      const [first, second] = part;
      if (!second) {
        changed.add(first!.Id);
        return;
      }
      const half = Math.ceil(part.length / 2);
      await read(part.slice(0, half));
      await read(part.slice(half));
    }
  };
  await read(titles);
  return { live, changed };
}

/** Matches the history against what was read. */
function match(
  { live, changed }: Reading,
  titles: FileTitles,
  folders: readonly FolderPair[],
): Result<Found, 'library_changed' | 'unexpected'> {
  // A changed title is matched as the file has it, because that is what the copy went by.
  const items = [...live.values(), ...titles.asked.filter((title) => changed.has(title.Id))];
  const known = new Map(items.map((item) => [item.Id, item]));
  // An episode's series identity comes from the file. It is worth nothing unless the series was
  // read too (D, `library_changed`). DECISION: the same if the file does not have the series.
  for (const title of titles.asked)
    if (
      known.has(title.Id) &&
      title.SeriesProviderIds &&
      (title.SeriesId === undefined || !known.has(title.SeriesId))
    )
      return { ok: false, refusal: refuse('library_changed') };
  try {
    const plan = statePlan(
      [...titles.entries],
      items,
      { path_mappings: pathMappings(folders) },
      SCOPE,
    );
    return { ok: true, value: { plan, expected: expectations(plan, known) } };
  } catch {
    // The matcher's own limits. Jellyfin has answered, so this is never `media_offline`.
    return { ok: false, refusal: refuse('unexpected') };
  }
}

/**
 * Compares a read with what was meant.
 * DECISION: `missing` is a title, its series or one of its marks that the read does not show;
 * `different` is a title or series that has become another one.
 */
function compare(expected: ReadonlyMap<string, Expected>, { live, changed }: Reading): Shown {
  return new Map(
    [...expected].map(([id, { title, series }]) => {
      const parts = [title, ...(series ? [series] : [])];
      if (parts.some(({ item }) => changed.has(item.Id))) return [id, 'different'];
      const there = parts.every(
        (part) => evaluateExpectation(part, live.get(part.item.Id)).status === 'verified',
      );
      return [id, there ? 'there' : 'missing'];
    }),
  );
}

/** The second read (4.1, 3). Only the matched titles and their series. */
async function readAgain(
  client: TransferReader,
  titles: FileTitles,
  expected: ReadonlyMap<string, Expected>,
): Promise<Result<Shown, ReadRefusal['code']>> {
  try {
    const file = new Map(titles.asked.map((title) => [title.Id, title]));
    const matched = titles.asked.filter((title) => expected.has(title.Id));
    const reading = await readForResult(client, withSeries(matched, file), null);
    return { ok: true, value: compare(expected, reading) };
  } catch (error) {
    return { ok: false, refusal: readRefusal(error) };
  }
}

function readBack(shown: Shown): ReadBack {
  const states = [...shown.values()];
  const count = (state: string) => states.filter((one) => one === state).length;
  return {
    at: new Date().toISOString(),
    there: count('there'),
    missing: count('missing'),
    different: count('different'),
  };
}

/**
 * DECISION: `unclear` and `not_found` count Emby titles; the other three count Jellyfin titles, so
 * that `copied` is the number of titles Jellyfin received and saved. `copied` was written by this
 * copy and shown by the second read; `already_there` was shown without a write of ours;
 * `not_written` is every other matched title. If the second read failed, nothing is `copied`.
 */
function countTitles(
  found: Found,
  live: ReadonlyMap<string, MediaItem>,
  shown: Shown | null,
  tried: ReadonlySet<string>,
): CopyCounts {
  const counts = { copied: 0, already_there: 0, not_written: 0 };
  for (const [id, { title }] of found.expected) {
    const there = shown
      ? shown.get(id) === 'there'
      : !tried.has(id) && evaluateExpectation(title, live.get(id)).status === 'verified';
    counts[!there ? 'not_written' : tried.has(id) ? 'copied' : 'already_there']++;
  }
  return {
    ...counts,
    unclear: found.plan.ambiguous.length,
    not_found: found.plan.unmatched.length,
  };
}

function isNothingSent(refusal: Refusal<WorkCode>): refusal is NothingSentRefusal {
  return NOTHING_SENT_CODES.has(refusal.code);
}

const nothingSent = (refusal: Refusal<WorkCode>): TransferResult => ({
  state: 'nothing_sent',
  refusal: isNothingSent(refusal) ? refusal : refuse('unexpected'),
});

/** How a copy ended that was halted after a write. */
function haltedEnd(code: WorkCode): Exclude<CopyEnd, 'clean' | 'result_unknown'> {
  if (code === 'stopped_by_owner' || code === 'library_changed') return code;
  // DECISION: a check that could not be read, or a write that Jellyfin refused, says nothing about
  // a permission or a link. Titles are left, so the copy is incomplete.
  return CHANGED_CODES.has(code) ? 'changed' : 'copy_incomplete';
}

/** How a copy ended that went through all its titles. */
function fullEnd(
  entries: number,
  matched: number,
  back: ReadBack,
): 'clean' | 'nothing_copied' | 'copy_incomplete' {
  if (back.missing || back.different) return 'copy_incomplete';
  return entries > 0 && matched === 0 ? 'nothing_copied' : 'clean';
}

function requireLink(stillLinked: TransferRequest['still_linked']): void {
  const linked = stillLinked();
  if (!linked.ok) throw new Halted(linked.refusal);
}

/** The check before the first write and every 100, shared by the writes that wait for it. */
function writeGuard(
  client: TransferClient,
  stillLinked: TransferRequest['still_linked'],
): () => Promise<void> {
  let left = 0;
  let checking: Promise<void> | undefined;
  return async () => {
    if (left <= 0) {
      checking ??= client
        .recheck()
        .then((result) => {
          if (!result.ok) throw new Halted(result.refusal);
          left = WRITES_PER_CHECK;
        })
        .finally(() => {
          checking = undefined;
        });
      await checking;
    }
    // DECISION: read before every write, not only every 100. It is a read of our own records.
    requireLink(stillLinked);
    left--;
  };
}

async function copy(request: TransferRequest): Promise<TransferResult> {
  const { client, history, items, folders, stop } = request;
  const { target } = request.step;
  if (!sameAccounts(target, history, items, client)) return nothingSent(changed());
  if (stop.aborted) return nothingSent(stoppedByOwner());

  // A stop that came while a read or a check was failing must not look like a failure, because a
  // failure is tried again (D).
  const unsent = (refusal: Refusal<WorkCode>) =>
    nothingSent(stop.aborted ? stoppedByOwner() : refusal);

  let titles: FileTitles;
  try {
    titles = fileTitles(history, items, folders);
  } catch {
    return unsent(refuse('unexpected'));
  }
  let live: Reading['live'];
  try {
    live = await readTitles(client, titles.asked);
  } catch (error) {
    return unsent(readRefusal(error));
  }
  const matched = match({ live, changed: new Set() }, titles, folders);
  if (!matched.ok) return unsent(matched.refusal);
  const found = matched.value;

  const first = found.plan.matches[0];
  const capabilities = first
    ? await prepareMigrationCapabilities(client, {
        serverId: target.to.server_id,
        userId: target.to.account_id,
        itemId: first.target.Id,
      })
    : null;

  /** Titles with a write that may have gone out, whatever came of it. */
  const tried = new Set<string>();
  let unsafe = false;
  let halt: Refusal<WorkCode> | null = null;
  const writer: Pick<TransferClient, 'updateUserData'> = {
    async updateUserData(userId, itemId, marks) {
      tried.add(itemId);
      try {
        await client.updateUserData(userId, itemId, marks);
      } catch (error) {
        // A lost answer is settled by the second read. A clear no holds for every other title too.
        const refusal = haltReason(error);
        if (isRefused(error)) {
          // The gate refused before it sent anything for this title, as a check does.
          tried.delete(itemId);
          halt ??= refusal;
        } else if (refusal.code === 'media_refused') halt ??= refusal;
        throw error;
      }
    },
  };
  const guard = writeGuard(client, request.still_linked);
  try {
    await migrateItemState(
      writer,
      target.to.account_id,
      found.plan,
      migrationDetails(),
      () => {
        if (halt) throw new Halted(halt);
        if (stop.aborted) throw new Halted(stoppedByOwner());
      },
      () => {},
      {
        migration_scope: SCOPE,
        capabilities,
        before_write: async () => {
          try {
            await guard();
          } catch (error) {
            // Kept here, because a stop at the same moment would hide why the check refused.
            halt ??= haltReason(error);
            throw error;
          }
        },
        expectation: (_title, _marks, unsupported) => {
          if (unsupported.length) unsafe = true;
        },
      },
    );
  } catch (error) {
    halt ??= haltReason(error);
  }

  // From here on every write that was started has ended.
  if (!tried.size) {
    if (halt) return unsent(halt);
    // DECISION: `null` means that the question itself failed, which is a failed read before
    // anything was sent. "Jellyfin cannot do it" is an answer, and ends as `marks_not_safe`.
    if (unsafe && !capabilities) return unsent(refuse('media_offline', { server: 'jellyfin' }));
  }

  // DECISION: if this read fails and no write was tried, that is `nothing_sent` with the code of the
  // failure, because it is certain. Only a tried write makes the result unknown.
  const again = await readAgain(client, titles, found.expected);
  const history_entries = titles.entries.length;
  if (!again.ok)
    return tried.size
      ? {
          state: 'ended',
          end: 'result_unknown',
          counts: countTitles(found, live, null, tried),
          history_entries,
          read_back: null,
        }
      : unsent(again.refusal);
  // Once more, as late as possible: a link that went away during the last write or the second read
  // must not leave a clean copy.
  try {
    requireLink(request.still_linked);
  } catch (error) {
    halt ??= haltReason(error);
  }
  // DECISION: also when the stop came during the last write or this read, because a copy that was
  // stopped is not clean (C).
  if (stop.aborted) halt ??= stoppedByOwner();

  const read_back = readBack(again.value);
  return {
    state: 'ended',
    end: halt
      ? haltedEnd(halt.code)
      : unsafe
        ? 'marks_not_safe'
        : fullEnd(history_entries, found.expected.size, read_back),
    counts: countTitles(found, live, again.value, tried),
    history_entries,
    read_back,
  };
}

async function settle(
  request: Parameters<Transfer['settle']>[0],
): Promise<Result<Settled<TransferResult>, 'changed'>> {
  const { target, client, history, items, folders, stop } = request;
  if (!sameAccounts(target, history, items, client)) return { ok: false, refusal: changed() };

  // DECISION: nothing was read, so nothing is counted.
  const notRead = (): Result<Settled<TransferResult>, 'changed'> => ({
    ok: true,
    value: {
      state: 'ended',
      end: 'result_unknown',
      counts: { copied: 0, already_there: 0, unclear: 0, not_found: 0, not_written: 0 },
      history_entries: markedEntries(history).length,
      read_back: null,
    },
  });
  if (stop.aborted) return notRead();
  let titles: FileTitles;
  try {
    titles = fileTitles(history, items, folders);
  } catch {
    return notRead();
  }
  // One read is enough: nothing is written, so it is both the matching and the read-back.
  let reading: Reading;
  try {
    reading = await readForResult(client, titles.asked, stop);
  } catch {
    return notRead();
  }
  const matched = match(reading, titles, folders);
  if (!matched.ok) return notRead();
  const found = matched.value;
  const shown = compare(found.expected, reading);
  const read_back = readBack(shown);
  const history_entries = titles.entries.length;
  const end = fullEnd(history_entries, found.expected.size, read_back);
  // DECISION: this matching is not the one the copy went by. A title that was not read, changed or
  // not to be opened, may be one the copy wrote, or may make such a title unclear now. So the copy
  // is clean only if every title that may match was read.
  const all_read = titles.asked.every((title) => reading.live.has(title.Id));
  return {
    ok: true,
    value: {
      state: 'ended',
      end: end === 'clean' && !all_read ? 'copy_incomplete' : end,
      // DECISION: a read cannot tell who set a mark, so what is there counts as `already_there`.
      counts: countTitles(found, reading.live, shown, new Set()),
      history_entries,
      read_back,
    },
  };
}

export const transfer: Transfer = { copy, settle };
