/**
 * Every write that an answer of the owner causes (decision C of
 * docs/rewrite/design/04-architecture.md, "Who writes what"): whose account it is, not theirs, not
 * in Discord, free access, "leave it", and somebody added by name.
 *
 * Nothing here talks to a server or sends anything; only the work created with an answer does so,
 * later. A person is given an account here for an answer of the owner, and nowhere else but for an
 * account this app made (4.1, safeguard 5).
 *
 * Every function looks first and writes then, both in one change, and refuses with a code before
 * it writes. The records refuse the same once more, without a code, as the last line. The first
 * error in a change ends all of it, so `accept`, which has a result for each row, is one change for
 * each row.
 */
import type {
  Account,
  LeftAnswer,
  LeftHolds,
  Person,
  Records,
  RecordsRead,
  RecordsChange,
  RecordsView,
  Work,
} from '../contracts.js';
import type {
  AccountId,
  AccountLine,
  ItemResult,
  LeavableQuestion,
  MatchesAnswer,
  PersonId,
  PlainText,
  Refusal,
  RouteBodies,
  Seen,
  Slot,
  Time,
  WorkId,
  WorkKind,
} from '../http/answers.js';
import type { RouteCode } from '../http/codes.js';
import { nameKey } from '../identity.js';
import { validName } from '../names.js';
import { refuse } from '../refuse.js';
import { accountFact, isMember, isProtected, whoQualifies } from './facts.js';
import { isLastCopy, isOpen, makeOf, matches, newcomer, unfinishedMakes } from './matches.js';
import { leaveFactIn, turnsOff, turnsOn } from './questions.js';
import { seenBeforeLeaving, seenOfPerson, type Leaving } from './seen.js';

/** The body of a route about one person, with the person from its address. */
type AboutPerson<R extends keyof RouteBodies> = RouteBodies[R] & { readonly person_id: PersonId };
type LinkAsked = RouteBodies['POST /api/matches/accept']['links'][number];
type No = Refusal<RouteCode>;
type Answered<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly refusal: No };

/** The owner's answers. After a refusal nothing was written. */
export interface Links {
  /** The list as the answers below compare it. The page and everybody who counts take it here. */
  list(): MatchesAnswer;
  /**
   * These accounts are theirs. The whole list is refused if it is not the one that was shown.
   * After that each row is saved or refused by itself, and a newcomer is refused in a list. A row
   * that the database itself refuses is `unexpected`. `cancelled` are the waiting last copies that
   * the row cancelled.
   */
  accept(answer: RouteBodies['POST /api/matches/accept']): Answered<readonly ItemResult[]>;
  /** This offer is wrong. The account is never offered to them again. */
  no(answer: RouteBodies['POST /api/matches/no']): Answered<MatchesAnswer>;
  /**
   * Nobody in Discord has these accounts: for each a person of its own, with free access. An account
   * that fits several people is answered alone, never with others.
   */
  notInDiscord(answer: RouteBodies['POST /api/matches/not-in-discord']): Answered<MatchesAnswer>;
  /**
   * Unlinks an account, cancels its waiting last copy, and never offers it to them again. The
   * history of the person says which work was cancelled.
   */
  notTheirs(answer: AboutPerson<'POST /api/people/:id/not-theirs'>): Answered<null>;
  /** Gives or ends free access. Null means that there was nothing to turn on or off. */
  keep(answer: AboutPerson<'POST /api/people/:id/keep'>): Answered<Work | null>;
  /**
   * "Leave it" for one person. `many_new` leaves this person's `accounts_owed` (F), and only while
   * work of theirs is held for it. For a group the caller asks once for each person and so has a
   * result for each.
   *
   * It is also done, and saves nothing, if the question is left now for the occasion it is about
   * now, and the page that sent it showed the person as they are now without that answer. That is
   * what the same answer sent again finds. Another old page can find it too, because a `seen` has
   * no memory: one from before the work was held, or one to which the person has come back.
   */
  leave(answer: {
    readonly person_id: PersonId;
    readonly seen: Seen;
    readonly question: LeavableQuestion | 'many_new';
    readonly work_id: WorkId | null;
  }): Answered<null>;
  /**
   * Adds somebody who is not in Discord, with the work that makes their account. A name that the
   * records show to be in use is refused before anything is saved. The name of somebody who is not in
   * Discord is in use while the People list shows them.
   */
  addSomeone(
    answer: RouteBodies['POST /api/people'],
  ): Answered<{ readonly person_id: PersonId; readonly work: Work }>;
}

const SLOTS: readonly Slot[] = [1, 2, 3];

/** Whom the People list shows, by the rule of the list itself (`listed` in `questions.ts`). */
export type Listed = (records: RecordsView) => readonly Person[];

/** The question that held work of each kind waits behind (F). */
const HELD_FOR: Partial<Record<WorkKind, LeavableQuestion>> = {
  make: 'accounts_owed',
  turn_off: 'lost_plan',
};

const yes = <T>(value: T): Answered<T> => ({ ok: true, value });
const no = (refusal: No): { readonly ok: false; readonly refusal: No } => ({ ok: false, refusal });

/** `seen` is the present version, `account` what stands in the way. */
const changed = (seen: Seen | null, account: Account | null = null): No =>
  refuse('changed', { seen, account: account && accountFact(account), is_on: null });

const lineOf = (account: Account): AccountLine => ({
  server: account.server,
  account: account.name,
});

export function createLinks(options: {
  readonly records: Records;
  readonly now: () => Time;
  readonly leftHolds: LeftHolds;
  readonly listed: Listed;
  /**
   * What `server/main.ts` was told (J). Then nothing that can create work is saved. Links are: they
   * write nothing outside the app.
   */
  readonly observe_only: boolean;
}): Links {
  const { records, now, leftHolds, listed, observe_only } = options;
  const listOf = (from: RecordsRead) => matches(from.view(), now());

  return {
    list: () => listOf(records),

    accept({ seen, links }) {
      const view = records.view();
      const present = listOf(records).seen;
      if (present !== seen) return no(changed(present));
      if (!isWellFormed(view, links)) return no(refuse('bad_request'));
      const save = (asked: LinkAsked): Pick<ItemResult, 'refusal' | 'cancelled'> =>
        records.change((change) => {
          const fresh = change.view();
          const refusal = whyNotLink(fresh, asked, links.length > 1, now());
          return { refusal, cancelled: refusal ? [] : link(change, fresh, asked) };
        });
      const results = links.map((asked): ItemResult => {
        const row = { person_id: asked.person_id, account: asked.account, work: null };
        try {
          return { ...row, ...save(asked) };
        } catch {
          // Outside the change, so nothing of this row is saved. The rows before it are, and their
          // results must not be lost with it. No line is logged: what names the module of an error
          // for the log is not exported by `server/http/errors.ts`.
          return { ...row, refusal: refuse('unexpected'), cancelled: [] };
        }
      });
      return yes(results);
    },

    no({ seen, account: id, person_id }) {
      const refusal = records.change((change) => {
        const view = change.view();
        const list = listOf(change);
        if (list.seen !== seen) return changed(list.seen);
        const account = accountIn(view, id);
        if (!account || !personIn(view, person_id)) return refuse('not_found');
        // Only an offer can be refused. A link is ended by `notTheirs`.
        const offered = [...list.same_name, ...list.guesses].some(
          (offer) => offer.account.id === id && offer.person_id === person_id,
        );
        if (!offered) return changed(list.seen, account);
        change.addNotTheirs({ account_id: id, person_id });
        change.addHistory({ person_id, code: 'guess_refused', facts: lineOf(account) });
        return null;
      });
      return refusal ? no(refusal) : yes(listOf(records));
    },

    notInDiscord({ seen, accounts }) {
      // One change for the whole list: the answer has no place for the result of a row, so one
      // wrong row refuses it, and an error half-way saves none of it.
      const refusal = records.change((change) => {
        const view = change.view();
        const list = listOf(change);
        if (list.seen !== seen) return changed(list.seen);
        const several = new Set(list.fits_several.map(({ account }) => account.id));
        if (accounts.length === 0 || new Set(accounts).size !== accounts.length)
          return refuse('bad_request');
        for (const id of accounts) {
          const why = whyNotAlone(view, id);
          if (why) return why;
          if (accounts.length > 1 && several.has(id)) return changed(seen, accountIn(view, id));
        }
        for (const id of accounts) {
          const { name } = accountIn(view, id)!;
          const { person: person_id } = change.addPerson(name, null);
          change.addHistory({ person_id, code: 'person_added', facts: { name } });
          link(change, view, { account: id, person_id, slot: 1 });
        }
        return null;
      });
      return refusal ? no(refusal) : yes(listOf(records));
    },

    notTheirs({ person_id, seen, account: id }) {
      return records.change((change): Answered<null> => {
        const view = change.view();
        const why = whyNotAsked(view, person_id, seen);
        if (why) return no(why);
        const account = accountIn(view, id);
        if (account?.person_id !== person_id)
          return no(refuse('not_linked', { account: account ? accountFact(account) : null }));
        const held = whyNotUnlink(view, person_id, id);
        if (held) return no(held);
        unlink(change, view, account, person_id);
        change.addNotTheirs({ account_id: id, person_id });
        return yes(null);
      });
    },

    keep({ person_id, seen, request_id: given, keep }) {
      if (observe_only) return no(refuse('observe_only'));
      // DECISION: saved with a prefix, so that a repeat of this answer finds its own work and not
      // that of another request with the same ID. Nothing reads the prefix as a reason: a turn-off
      // says `free_ended` in what it asks (7, "2.6 reviews").
      const request_id = `keep:${given}`;
      return records.change((change): Answered<Work | null> => {
        const view = change.view();
        const person = personIn(view, person_id);
        if (!person) return no(refuse('not_found'));
        // Before `seen`: the first answer changed it, and a repeat gets that answer again (D).
        const earlier = workOf(view, person_id, request_id);
        if (earlier?.kind === (keep === 'free' ? 'turn_on' : 'turn_off')) return yes(earlier);
        const other = earlier ?? workOf(view, person_id, given);
        if (other) return no(refuse('different_request', { work_id: other.id }));
        // With two plan roles nobody knows what the plan covers, so nothing is ended until Discord is
        // put right (F).
        const present = seenOfPerson(view, person);
        const { state } = whoQualifies(person, view.settings.plans);
        if (keep === 'plan' && state === 'not_known') return no(changed(present));
        const accounts = (keep === 'free' ? turnsOn : turnsOff)(view, person_id).map(
          (account) => account.id,
        );
        // DECISION: a repeat of an answer that needed no work is known by its result, because the
        // records keep a `request_id` only with work. One that arrives after a later answer took the
        // first one back is therefore carried out again, if the page still fits. That stands.
        // What is already as asked never creates work: a payer without free access may have accounts
        // on that the plan does not cover, and the owner lets them keep those (F).
        if (person.keep === keep) return accounts.length === 0 ? yes(null) : no(changed(present));
        if (present !== seen) return no(changed(present));
        const open = openWork(view, person_id);
        if (open) return no(refuse('busy', { work_id: open.id }));

        let work: Work | null = null;
        if (accounts.length > 0) {
          // Before `keep` is written, because this is the one part that can still refuse.
          const created = change.createWork(
            keep === 'free'
              ? { person_id, kind: 'turn_on', asked: { accounts }, by: 'owner', request_id }
              : {
                  person_id,
                  kind: 'turn_off',
                  asked: { accounts, because: 'free_ended' },
                  by: 'owner',
                  request_id,
                },
          );
          if (created.how === 'observe_only') return no(refuse('observe_only'));
          if (created.how !== 'created') return no(refuse('busy', { work_id: created.work.id }));
          work = created.work;
        } else {
          // Creating work ends the held work of this person by itself. Without work it is done here.
          for (const held of heldWork(view, person_id))
            end(change, held, {
              state: 'stopped',
              refusal: refuse('stopped_by_owner', { copy: null }),
            });
        }
        change.setKeep(person_id, keep);
        change.addHistory({ person_id, code: 'keep_changed', facts: { keep } });
        return yes(work);
      });
    },

    leave({ person_id, seen, question: asked, work_id }) {
      const refusal = records.change((change) => {
        const view = change.view();
        const person = personIn(view, person_id);
        if (!person) return refuse('not_found');
        const question = asked === 'many_new' ? 'accounts_owed' : asked;
        const is_whole = (question === 'work_stopped') === (work_id !== null);
        const left = is_whole && leftAlready(view, person, question, work_id);
        const present = seenOfPerson(view, person);
        if (present !== seen)
          return left && wasSeen(view, person, left, seen, asked === 'many_new')
            ? null
            : changed(present);
        if (!is_whole) return refuse('bad_request');
        const work = view.work.find((w) => w.id === work_id && w.person_id === person_id);
        if (work_id !== null && !work) return refuse('not_found');
        if (left) return null;
        // "Many new people" is about held work. Somebody without it is asked about on their own.
        if (asked === 'many_new' && !heldWork(view, person_id).some(({ kind }) => kind === 'make'))
          return changed(seen);
        const fact = leftHolds(view, { person_id, question, work_id });
        if (fact === null) return changed(seen);
        // Only work that has stopped, or whose result is being looked for, can be left.
        if (work && (!['stopped', 'checking'].includes(work.state) || hasSentStep(view, work)))
          return changed(seen);

        change.saveAnswer({ person_id, question, fact, at: now() });
        change.addHistory({ person_id, code: 'question_left', facts: { question: asked } });
        // "Leave it" also ends the work: a check that never settles (D), and the held work that
        // this question is about (F).
        if (work && work.finished_at === null)
          end(change, work, { state: 'stopped', refusal: refuse('result_unknown') });
        for (const held of heldWork(view, person_id))
          if (HELD_FOR[held.kind] === question)
            end(change, held, { state: 'done', code: 'left_alone' });
        return null;
      });
      return refusal ? no(refusal) : yes(null);
    },

    addSomeone({ request_id, name }) {
      if (observe_only) return no(refuse('observe_only'));
      const view = records.view();
      const known = view.people.find((person) => person.request_id === request_id);
      if (known) {
        const work = workOf(view, known.id, request_id);
        return work && known.name === name
          ? yes({ person_id: known.id, work })
          : no(refuse('different_request', { work_id: work?.id ?? null }));
      }
      if (!validName(name)) return no(refuse('name_not_valid', { slot: 1 }));
      const in_use = whyNotNamed(view, listed(view), name);
      if (in_use) return no(in_use);
      return yes(
        records.change((change) => {
          const { person: person_id } = change.addPerson(name, request_id);
          const created = change.createWork({
            person_id,
            kind: 'make',
            asked: { accounts: [{ slot: 1, typed_name: null }] },
            by: 'owner',
            request_id,
          });
          // Cannot be: somebody new has no other work. The error takes the person back.
          if (created.how !== 'created') throw new Error('The work of a new person was refused.');
          change.addHistory({ person_id, code: 'person_added', facts: { name } });
          return { person_id, work: created.work };
        }),
      );
    },
  };
}

// --- looking ---------------------------------------------------------------------------------

const personIn = (view: RecordsView, id: PersonId) =>
  view.people.find((person) => person.id === id);
const accountIn = (view: RecordsView, id: AccountId) =>
  view.accounts.find((account) => account.id === id);
const workOf = (view: RecordsView, person: PersonId, request_id: PlainText) =>
  view.work.find((work) => work.person_id === person && work.request_id === request_id);
const openWork = (view: RecordsView, person: PersonId) =>
  view.work.find((work) => work.person_id === person && isOpen(work));
const heldWork = (view: RecordsView, person: PersonId) =>
  view.work.filter((work) => work.person_id === person && work.state === 'held');
const hasSentStep = (view: RecordsView, work: Work) =>
  view.steps.some((step) => step.work_id === work.id && step.state === 'sent');

function whyNotAsked(view: RecordsView, person_id: PersonId, seen: Seen): No | null {
  const person = personIn(view, person_id);
  if (!person) return refuse('not_found');
  const present = seenOfPerson(view, person);
  return present === seen ? null : changed(present);
}

/** The row that leaves this question for the very occasion it is about now, if there is one. */
function leftAlready(
  view: RecordsView,
  person: Person,
  question: LeavableQuestion,
  work_id: WorkId | null,
): LeftAnswer | undefined {
  const fact = leaveFactIn(view, person, question, work_id);
  return view.answers.find(
    (one) => one.person_id === person.id && one.question === question && one.fact === fact,
  );
}

/**
 * Whether a page showed this person as they are now without this answer (E): without its row, and
 * with the work that it ended as it was before, or without that work. It does not say that the
 * answer came from that page: what was changed and changed back leaves no trace in a `seen`.
 *
 * `had_held`: the page must have shown held work, because "many new people" is asked about nothing
 * else.
 */
function wasSeen(
  view: RecordsView,
  person: Person,
  answer: LeftAnswer,
  seen: Seen,
  had_held: boolean,
): boolean {
  const ended = view.work.findLast((work) =>
    answer.question === 'work_stopped'
      ? String(work.id) === answer.fact && work.code === 'result_unknown'
      : work.person_id === person.id &&
        HELD_FOR[work.kind] === answer.question &&
        work.code === 'left_alone',
  );
  const was = answer.question === 'work_stopped' ? 'checking' : 'held';
  const before = (work: Leaving['ended']) =>
    seenBeforeLeaving(view, person, { answer, ended: work }) === seen;
  // The answer may have ended nothing, and the page may be older than the work: both are looked at.
  return (!had_held && before(null)) || (ended !== undefined && before({ id: ended.id, was }));
}

/**
 * Why nobody new can be added by this name, with the code that their make would stop with (D). It
 * compares as the make does, and like the make for the owner it does not look at Emby. `shown` is
 * whom the People list shows: nobody else who is not in Discord is in the way, because the owner
 * could neither see nor change why the name is refused.
 *
 * DECISION: an account that was gone from Jellyfin at the last reading is not in the way, because the
 * make would find the name free.
 */
function whyNotNamed(
  { people, accounts }: RecordsView,
  shown: readonly Person[],
  name: PlainText,
): No | null {
  const is_it = (one: { readonly name: PlainText }) => nameKey(one.name) === nameKey(name);
  if (people.some((person) => isMember(person) && is_it(person)))
    return refuse('name_is_member', { slot: 1, name });
  const taken =
    shown.some((person) => person.discord_id === null && is_it(person)) ||
    accounts.some(
      (account) =>
        account.server === 'jellyfin' && account.missing_since === null && is_it(account),
    );
  return taken ? refuse('name_taken', { slot: 1, name, server: 'jellyfin' }) : null;
}

/** No account twice, no place twice, and only the three slots. Whether they fit is asked later. */
function isWellFormed(view: RecordsView, links: readonly LinkAsked[]): boolean {
  const accounts = new Set(links.map((asked) => asked.account));
  const places = new Set(
    links.map(({ account, person_id, slot }) => {
      const server = accountIn(view, account)?.server ?? `unknown ${account}`;
      return `${person_id}/${server}/${slot}`;
    }),
  );
  return (
    links.length > 0 &&
    accounts.size === links.length &&
    places.size === links.length &&
    links.every(({ slot }) => SLOTS.includes(slot))
  );
}

/** Why nobody can be given this account now, whoever it is. */
function whyNotGiven(view: RecordsView, account: Account | undefined): No | null {
  if (!account) return refuse('not_found');
  const { server } = account;
  if (!view.settings[server].connected) return refuse('not_connected', { service: server });
  if (isProtected(account, view.settings))
    return refuse('protected_account', { account: accountFact(account) });
  if (account.missing_since !== null)
    return refuse('account_missing', { account: accountFact(account) });
  const make = makeOf(account, unfinishedMakes(view));
  return make ? refuse('busy', { work_id: make.work_id }) : null;
}

/** Why this account cannot be marked "not in Discord". */
function whyNotAlone(view: RecordsView, id: AccountId): No | null {
  const account = accountIn(view, id);
  const why = whyNotGiven(view, account);
  if (why) return why;
  return account!.person_id === null ? null : changed(null, account);
}

/**
 * Why this account cannot be linked to this person in this slot. What their plan allows is not
 * asked: a link gives no access (E, `not_allowed_on`). Two things follow, and stand. An account that
 * is given to somebody whose free access ends at the same moment is not in that turn-off. And the
 * `seen` of the list does not hold the name of a member who was picked freely, so one who was renamed
 * since is still linked: by ID, to the person the owner picked.
 */
function whyNotLink(view: RecordsView, asked: LinkAsked, inList: boolean, at: Time): No | null {
  const person = personIn(view, asked.person_id);
  if (!person) return refuse('not_found');
  const account = accountIn(view, asked.account);
  const why = whyNotGiven(view, account);
  if (why || !account) return why;
  // A member keeps what is theirs. Only from somebody not in Discord can it be picked (H).
  const holder = account.person_id === null ? undefined : personIn(view, account.person_id);
  if (holder && holder.discord_id !== null) return changed(null, account);
  const isNew = inList ? newcomer(person, view.readings, at) : null;
  if (isNew) return refuse('newcomer', { person_id: person.id, since: isNew.since });
  const inPlace = view.accounts.find(
    (other) =>
      other.id !== account.id &&
      other.person_id === person.id &&
      other.server === account.server &&
      other.slot === asked.slot,
  );
  if (inPlace) return changed(null, inPlace);
  const make = unfinishedMakes(view).find(
    ({ person_id, slot }) => person_id === person.id && slot === asked.slot,
  );
  if (make && account.server === 'jellyfin') return refuse('busy', { work_id: make.work_id });
  return holder && holder.id !== person.id ? whyNotUnlink(view, holder.id, account.id) : null;
}

/** An account is not taken from somebody with open work. A waiting last copy is not open (D). */
function whyNotUnlink(view: RecordsView, person: PersonId, account: AccountId): No | null {
  const inTheWay =
    openWork(view, person) ??
    lastCopies(view, person, account).find((work) => hasSentStep(view, work));
  return inTheWay ? refuse('busy', { work_id: inTheWay.id }) : null;
}

const lastCopies = (view: RecordsView, person: PersonId, account: AccountId) =>
  view.work.filter(
    (work) =>
      work.person_id === person &&
      isLastCopy(work) &&
      work.kind === 'end_emby' &&
      work.facts.asked.pairs.some(({ emby, jellyfin }) => emby === account || jellyfin === account),
  );

// --- writing, after everything was looked at -------------------------------------------------

/** Returns the last copies that this cancelled. */
function link(change: RecordsChange, view: RecordsView, asked: LinkAsked): readonly WorkId[] {
  const account = accountIn(view, asked.account)!;
  const holder = account.person_id;
  if (holder === asked.person_id && account.slot === asked.slot) return [];
  const cancelled =
    holder === null || holder === asked.person_id ? [] : unlink(change, view, account, holder);
  change.linkAccount(account.id, asked.person_id, asked.slot);
  change.addHistory({
    person_id: asked.person_id,
    code: 'account_linked',
    facts: { ...lineOf(account), slot: asked.slot },
  });
  return cancelled;
}

/**
 * DECISION: a last copy for several pairs is cancelled whole, because work has one end. For the
 * other pairs `copy_once_more` stays possible. Its end is in the history of the person.
 */
function unlink(
  change: RecordsChange,
  view: RecordsView,
  account: Account,
  person_id: PersonId,
): readonly WorkId[] {
  const copies = lastCopies(view, person_id, account.id);
  for (const work of copies)
    end(change, work, { state: 'stopped', refusal: refuse('stopped_by_owner', { copy: null }) });
  change.unlinkAccount(account.id);
  change.addHistory({ person_id, code: 'account_unlinked', facts: lineOf(account) });
  return copies.map((work) => work.id);
}

function end(
  change: RecordsChange,
  { id, person_id, kind }: Work,
  how:
    | { readonly state: 'done'; readonly code: 'left_alone' }
    | {
        readonly state: 'stopped';
        readonly refusal: Refusal<'stopped_by_owner'> | Refusal<'result_unknown'>;
      },
): void {
  change.endWork(id, how);
  const code = how.state === 'done' ? how.code : how.refusal.code;
  change.addHistory({ person_id, code: 'work_ended', facts: { kind, state: how.state, code } });
}
