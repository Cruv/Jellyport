/**
 * `seen`: the value that says whether anything changed since the owner looked (decision E of
 * docs/rewrite/design/04-architecture.md). A hash of exactly the facts that an action relies on,
 * and the only maker of a `Seen`.
 *
 * A fact that changes without changing what the owner decides, such as the time of the last
 * reading, is left out on purpose, so that an unchanged page works however long it was open. What
 * only time changes is not in it either: an action still checks that its question exists.
 */
import { createHash } from 'node:crypto';
import type {
  Account,
  LeftAnswer,
  Person,
  RecordsView,
  SettingValues,
  Work,
} from '../contracts.js';
import type {
  AccountFact,
  MatchesAnswer,
  PersonId,
  Seen,
  StateAnswer,
  WorkId,
} from '../http/answers.js';
import { whoQualifies } from './facts.js';

/** The rows of `settings` that a route changes with `seen`. */
export type SeenSetting = 'jellyfin' | 'emby' | 'discord' | 'plans' | 'switches' | 'backups';

/** JSON with the keys of every object in order, so that only values make a difference. */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, part: unknown) =>
    part !== null && typeof part === 'object' && !Array.isArray(part)
      ? Object.fromEntries(Object.entries(part).sort(([a], [b]) => (a < b ? -1 : 1)))
      : part,
  );

/** `about` keeps the value of one kind of thing from fitting another. */
const hash = (about: string, facts: unknown): Seen =>
  createHash('sha256')
    .update(canonical([about, facts]))
    .digest('hex') as Seen;

/** The order in which records arrive is no fact. */
const inOrder = (facts: readonly unknown[]) => facts.map(canonical).sort();

/**
 * Of one person: for every action on them, on their accounts and on their work. One value for all,
 * because it is sent with the person.
 *
 * DECISION: the two nightly files are not in it. Otherwise every night would make every open page
 * out of date, and each copy checks the files itself.
 */
export const seenOfPerson = (records: RecordsView, person: Person): Seen =>
  personSeen(records, person, null);

/** What one "leave it" wrote that `seenOfPerson` holds. */
export interface Leaving {
  readonly answer: LeftAnswer;
  /** The work that it ended, with the state that work had until then. Null if it ended none. */
  readonly ended: { readonly id: WorkId; readonly was: 'held' | 'checking' } | null;
}

/**
 * The value of this person as they are now without this "leave it". If nothing else changed since, it
 * is that of the page that gave the answer. It is also that of any other page that showed them so: a
 * value says what was shown, and not when, nor what was changed and changed back in between.
 */
export const seenBeforeLeaving = (records: RecordsView, person: Person, leaving: Leaving): Seen =>
  personSeen(records, person, leaving);

function personSeen(records: RecordsView, person: Person, without: Leaving | null): Seen {
  const { plans, jellyfin, emby, discord } = records.settings;
  const slotsOf = (id: Person['plan']) => plans.plans.find((plan) => plan.id === id)?.slots ?? null;
  const now = whoQualifies(person, plans);
  const accounts = records.accounts.filter((account) => account.person_id === person.id);
  const ids = new Set<number>(accounts.map((account) => account.id));
  // Finished work shows in the accounts. All other work can be stopped, checked, tried or left.
  const ended = without?.ended;
  const work = records.work.filter(
    (w) => w.person_id === person.id && (w.state !== 'done' || w.id === ended?.id),
  );
  return hash('person', {
    id: person.id,
    discord_id: person.discord_id,
    name: person.name,
    in_server: person.in_server,
    keep: person.keep,
    qualifies: person.qualifies,
    qualifies_changed_at: person.qualifies_changed_at,
    ever_qualified: person.ever_qualified,
    plan: person.plan,
    plan_slots: slotsOf(person.plan),
    plan_was: person.plan_was,
    plan_smaller: person.plan_smaller,
    plan_smaller_accounts: person.plan_smaller_accounts,
    plan_changed_at: person.plan_changed_at,
    // Not the roles themselves: most of them mean nothing here.
    roles_say: now.state === 'not_known' ? now.plans : [now.state, now.plan],
    baseline_at: records.readings.discord?.baseline_at ?? null,
    accounts: inOrder(accounts.map(accountRelied)),
    // With the time: sent again with the same result is not what the owner saw.
    logins: inOrder(
      records.logins
        .filter((login) => ids.has(login.account_id))
        .map((login) => [login.account_id, login.state, login.changed_at]),
    ),
    work: inOrder(
      work.map((item) => ({
        ...workRelied(item, records.steps),
        ...(item.id === ended?.id ? { state: ended.was, stopped: null } : {}),
      })),
    ),
    // Without the time: the same answer saved again is the same answer.
    left: inOrder(
      records.answers
        .filter((answer) => answer.person_id === person.id && answer !== without?.answer)
        .map((answer) => [answer.question, answer.fact]),
    ),
    connected: [jellyfin.connected, emby.connected, discord.on, discord.server_id],
    // The chosen one, because it is protected also while it cannot be used, and whether it can.
    template: [jellyfin.chosen_template_id, jellyfin.template_id],
  });
}

const accountRelied = (account: Account) => ({
  id: account.id,
  server: account.server,
  server_id: account.server_id,
  account_id: account.account_id,
  name: account.name,
  slot: account.slot,
  set_up: account.set_up_at !== null,
  is_on: account.is_on,
  off_by: account.off_by,
  // Which Emby files hold the last day goes by it (D).
  off_at: account.off_at,
  protected: account.protected,
  missing: account.missing_since !== null,
  copied_from: account.copied_from,
  copied_at: account.copied_at,
  copy_facts: account.copy_facts,
});

const workRelied = (work: Work, steps: RecordsView['steps']) => ({
  id: work.id,
  state: work.state,
  waits_for: work.waits_for,
  stopped: work.facts.stopped,
  steps: inOrder(
    steps
      .filter((step) => step.work_id === work.id)
      .map((step) => [step.n, step.attempt, step.state, step.code]),
  ),
});

/**
 * Of the whole matching list: for accepting, saying no, and the bulk answer (E, H). `people` gives
 * the present names of those the list offers an account to, or takes one from.
 */
export function seenOfMatches(
  matches: Omit<MatchesAnswer, 'seen'>,
  people: readonly Pick<Person, 'id' | 'name'>[],
): Seen {
  const named = new Set<PersonId | null>([
    ...[...matches.same_name, ...matches.guesses, ...matches.can_be_picked].map((m) => m.person_id),
    ...matches.fits_several.flatMap((m) => m.people),
  ]);
  // `protected_no_move` is left out: no answer is about those accounts.
  return hash('matches', {
    same_name: inOrder(
      matches.same_name.map((m) => [accountShown(m.account), m.person_id, m.slot]),
    ),
    guesses: inOrder(
      matches.guesses.map((guess) => [
        accountShown(guess.account),
        guess.person_id,
        guess.slot,
        inOrder(guess.reasons),
        guess.newcomer_since,
      ]),
    ),
    fits_several: inOrder(
      matches.fits_several.map((m) => [accountShown(m.account), inOrder(m.people)]),
    ),
    rest: inOrder(matches.rest.map(accountShown)),
    can_be_picked: inOrder(
      matches.can_be_picked.map((m) => [accountShown(m.account), m.person_id]),
    ),
    names: inOrder(people.filter((p) => named.has(p.id)).map((p) => [p.id, p.name])),
  });
}

/** Without `off_since`, which decides nothing here: whether it is off, and by whom, is in it. */
const accountShown = ({ missing_since, off_since: _since, ...account }: AccountFact) => ({
  ...account,
  missing: missing_since !== null,
});

/**
 * Of one row of `settings`: for saving that group, for disconnecting and for forgetting (E).
 *
 * DECISION: a saved key or token is part of it. Otherwise two pages that each save a new key would
 * both win, the later one unseen. Only the hash of the whole row leaves the server, and a key that
 * a server made cannot be guessed from it.
 */
export function seenOfSetting<N extends SeenSetting>(name: N, value: SettingValues[N]): Seen {
  return hash(`setting ${name}`, value);
}

/** Of `GET /api/state`: everything it answers, so that `unchanged` is true of all of it (E). */
export function seenOfState(
  state: Omit<Extract<StateAnswer, { unchanged: false }>, 'unchanged' | 'seen'>,
): Seen {
  const { people, needs, work, services, backups } = state;
  return hash('state', { people, needs, work, services, backups });
}
