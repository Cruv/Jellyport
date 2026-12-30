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
  LeftHolds,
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
  ServerAccountId,
  Slot,
  Time,
  WorkId,
  WorkKind,
} from '../http/answers.js';
import type { RouteCode } from '../http/codes.js';
import { validName } from '../names.js';
import { refuse } from '../refuse.js';
import { accountFact, slotsCovered, whoQualifies } from './facts.js';
import {
  isLastCopy,
  isOpen,
  isProtected,
  makeOf,
  matches,
  newcomer,
  unfinishedMakes,
} from './matches.js';
import { seenOfPerson } from './seen.js';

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
   * "Leave it" for one person. `many_new` leaves this person's `accounts_owed` (F). For a group the
   * caller asks once for each person and so has a result for each.
   */
  leave(answer: {
    readonly person_id: PersonId;
    readonly seen: Seen;
    readonly question: LeavableQuestion | 'many_new';
    readonly work_id: WorkId | null;
  }): Answered<null>;
  /** Adds somebody who is not in Discord, with the work that makes their account. */
  addSomeone(
    answer: RouteBodies['POST /api/people'],
  ): Answered<{ readonly person_id: PersonId; readonly work: Work }>;
}

const SLOTS: readonly Slot[] = [1, 2, 3];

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
  /**
   * What `server/main.ts` was told (J). Then nothing that can create work is saved. Links are: they
   * write nothing outside the app.
   */
  readonly observe_only: boolean;
}): Links {
  const { records, now, leftHolds, observe_only } = options;
  const listOf = (from: RecordsRead) => matches(from.view(), now(), templateOf(from));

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
          const refusal = whyNotLink(change, fresh, asked, links.length > 1, now());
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
          const why = whyNotAlone(change, view, id);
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
      // DECISION: saved with a prefix. Nothing else in the record of the work says that free access
      // made it, and "turn on" and "turn off" of single accounts look the same.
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
        const accounts = (keep === 'free' ? turnsOn : turnsOff)(
          view,
          person_id,
          templateOf(change),
        ).map((account) => account.id);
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
                  asked: { accounts, because: 'plan' },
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
        const why = whyNotAsked(view, person_id, seen);
        if (why) return why;
        const question = asked === 'many_new' ? 'accounts_owed' : asked;
        if ((question === 'work_stopped') !== (work_id !== null)) return refuse('bad_request');
        const work = view.work.find((w) => w.id === work_id && w.person_id === person_id);
        if (work_id !== null && !work) return refuse('not_found');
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

type TemplateId = ServerAccountId<'jellyfin'> | null;
/** The template as it was chosen. The view leaves it out while it is off or missing. */
const templateOf = (from: Pick<RecordsRead, 'setting'>): TemplateId =>
  from.setting('jellyfin').template_id;

/**
 * What free access turns on: what their plan had turned off, never what the owner or somebody else
 * did, or what ended with Emby (E; 4.1). Turning on waits for the server, so nothing on one that is
 * not connected is named.
 */
export const turnsOn = (
  view: RecordsView,
  person: PersonId,
  template_id: TemplateId = view.settings.jellyfin.template_id,
): readonly Account[] =>
  changeable(view, person, template_id).filter(
    (account) =>
      !account.is_on && account.off_by === 'plan' && view.settings[account.server].connected,
  );

/**
 * What ending free access turns off: every account that their plan does not cover, on both servers
 * (E, H). That is all of them for somebody who does not qualify.
 *
 * What the last reading said about on or off is no reason to leave one out: it may have been turned
 * on since, by somebody else or by our own request whose answer was lost. Work reads again and
 * passes over what is off. For the same reason an account is named while its server is not
 * connected: the work then stops and says so, and nothing stays on unseen.
 *
 * It goes by the saved plan. While somebody has two plan roles, `keep` does not ask it.
 */
export function turnsOff(
  view: RecordsView,
  person_id: PersonId,
  template_id: TemplateId = view.settings.jellyfin.template_id,
): readonly Account[] {
  const person = personIn(view, person_id);
  if (!person) return [];
  const byPlan = { ...person, keep: 'plan' } as const;
  const { covered } = slotsCovered(byPlan, view.accounts, view.settings.plans);
  return changeable(view, person_id, template_id).filter(
    ({ slot }) => slot !== null && !covered.includes(slot),
  );
}

/**
 * Their accounts without those that are protected or gone from the server: no work changes them. One
 * that is missing now and comes back later was not named, and that stands.
 */
const changeable = (view: RecordsView, person: PersonId, template_id: TemplateId) =>
  view.accounts.filter(
    (account) =>
      account.person_id === person &&
      account.missing_since === null &&
      !isProtected(account, template_id),
  );

function whyNotAsked(view: RecordsView, person_id: PersonId, seen: Seen): No | null {
  const person = personIn(view, person_id);
  if (!person) return refuse('not_found');
  const present = seenOfPerson(view, person);
  return present === seen ? null : changed(present);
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
function whyNotGiven(
  records: Pick<Records, 'setting'>,
  view: RecordsView,
  account: Account | undefined,
): No | null {
  if (!account) return refuse('not_found');
  const { server } = account;
  if (!view.settings[server].connected) return refuse('not_connected', { service: server });
  if (isProtected(account, templateOf(records)))
    return refuse('protected_account', { account: accountFact(account) });
  if (account.missing_since !== null)
    return refuse('account_missing', { account: accountFact(account) });
  const make = makeOf(account, unfinishedMakes(view));
  return make ? refuse('busy', { work_id: make.work_id }) : null;
}

/** Why this account cannot be marked "not in Discord". */
function whyNotAlone(
  records: Pick<Records, 'setting'>,
  view: RecordsView,
  id: AccountId,
): No | null {
  const account = accountIn(view, id);
  const why = whyNotGiven(records, view, account);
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
function whyNotLink(
  records: Pick<Records, 'setting'>,
  view: RecordsView,
  asked: LinkAsked,
  inList: boolean,
  at: Time,
): No | null {
  const person = personIn(view, asked.person_id);
  if (!person) return refuse('not_found');
  const account = accountIn(view, asked.account);
  const why = whyNotGiven(records, view, account);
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
