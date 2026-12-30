/**
 * Whose account is it? (decision H of docs/rewrite/design/04-architecture.md, "Whose account?";
 * safeguard 5). From the records it says which accounts have the very name of one member, which are
 * a guess with its reason, which fit several people, and which are left over.
 *
 * Pure functions. Nothing here links anything, and nothing that is found is saved: only an answer
 * of the owner links an account, in `links.ts`.
 */
import type { Account, Matches, NotTheirs, Person, RecordsView, Work } from '../contracts.js';
import type {
  AccountId,
  Guess,
  MatchesAnswer,
  MediaServer,
  PersonId,
  PlainText,
  ServerAccountId,
  Slot,
  Time,
  WorkId,
} from '../http/answers.js';
import type { GuessCode } from '../http/codes.js';
import { nameKey } from '../identity.js';
import { plainId } from '../names.js';
import { accountFact, slotsCovered } from './facts.js';
import { seenOfMatches } from './seen.js';

const SLOTS: readonly Slot[] = [1, 2, 3];
const DAY = 24 * 60 * 60 * 1000;

// --- open work -------------------------------------------------------------------------------

/** The last copy of End Emby. It holds nobody up (D). */
export const isLastCopy = (work: Work): boolean =>
  work.state === 'waiting' && work.waits_for === 'next_emby_file';

/** Open work as decision H defines it. Held work is not open. */
export const isOpen = (work: Work): boolean =>
  ['waiting', 'running', 'checking'].includes(work.state) && !isLastCopy(work);

/** An account that open work makes and that is not known yet. Always on Jellyfin. */
export interface UnfinishedMake {
  readonly work_id: WorkId;
  readonly person_id: PersonId;
  readonly slot: Slot;
  readonly name: PlainText;
}

/** The name of an account by the rule of decision D, unless the owner typed another. */
const nameInSlot = (name: PlainText, slot: Slot): PlainText =>
  slot === 1 ? name : `${name}_${slot}`;

/**
 * Every unfinished make: what open work was asked to make, also before its request goes out, and
 * the name of every attempt that went out, because a request can still land late (D). At least what
 * `linkAccount` of the records refuses.
 */
export function unfinishedMakes(
  records: Pick<RecordsView, 'people' | 'work' | 'steps'>,
): readonly UnfinishedMake[] {
  return records.work.filter(isOpen).flatMap((work) => {
    const makes = records.steps.filter((step) => step.work_id === work.id);
    const done = new Set<number>();
    const found: UnfinishedMake[] = [];
    const add = (slot: Slot, name: PlainText) =>
      found.push({ work_id: work.id, person_id: work.person_id, slot, name });
    for (const step of makes)
      if (step.action === 'make_account' && step.state === 'done') done.add(step.facts.item);
    const person = records.people.find(({ id }) => id === work.person_id);
    accountsAsked(work).forEach((account, item) => {
      if (account === null || done.has(item)) return;
      const name = account.typed_name ?? (person && nameInSlot(person.name, account.slot));
      if (name !== undefined) add(account.slot, name);
    });
    for (const step of makes)
      if (step.action === 'make_account' && step.target !== null && !done.has(step.facts.item))
        add(step.target.slot, step.target.name);
    return found;
  });
}

/** The new accounts work was asked for, each in its place in the list that `item` counts. */
function accountsAsked(work: Work) {
  if (work.kind === 'make') return work.facts.asked.accounts;
  if (work.kind === 'move')
    return work.facts.asked.pairs.map(({ jellyfin }) =>
      typeof jellyfin === 'object' ? jellyfin : null,
    );
  return [];
}

/** The unfinished make that may be about to give this account its person, if there is one. */
export const makeOf = (
  account: Pick<Account, 'server' | 'name'>,
  makes: readonly UnfinishedMake[],
): UnfinishedMake | undefined =>
  account.server === 'jellyfin'
    ? makes.find((make) => nameKey(make.name) === nameKey(account.name))
    : undefined;

// --- newcomers -------------------------------------------------------------------------------

/**
 * Whether a member is a newcomer (H): joined less than 24 hours ago, or joined, came back or took
 * the present username after the first complete reading of this Discord server. Null means no.
 * `since` is the later of the dates that make them one, and null if none is known.
 *
 * Everybody is a newcomer who is not proved to be none: a missing or unreadable date, and a server
 * that was never read whole, count too.
 */
export function newcomer(
  person: Pick<Person, 'discord_id' | 'joined_at' | 'name_changed_at'>,
  readings: RecordsView['readings'],
  now: Time,
): { readonly since: Time | null } | null {
  if (person.discord_id === null) return null;
  const { joined_at, name_changed_at } = person;
  const first = Date.parse(readings.discord?.first_at ?? '');
  const joined = Date.parse(joined_at ?? '');
  const knownThen = joined <= first && joined <= Date.parse(now) - DAY;
  const sameName = name_changed_at === null || Date.parse(name_changed_at) <= first;
  if (knownThen && sameName) return null;
  const dates = [knownThen ? null : joined_at, sameName ? null : name_changed_at]
    .filter((date) => date !== null && !Number.isNaN(Date.parse(date)))
    .sort((a, b) => Date.parse(b!) - Date.parse(a!));
  return { since: dates[0] ?? null };
}

// --- comparing names -------------------------------------------------------------------------

/** A name as it is compared, worked out once: every account meets every member. */
interface Key {
  /** Without letter case, and the same for names that only look the same in Unicode. */
  readonly name: string;
  /** Also without punctuation (H). Only for a guess, and empty for a name that is all signs. */
  readonly letters: string;
}

/** Names equal by `nameKey` stay equal, so nothing that a server takes for one name is two here. */
const twinKey = (name: string): string =>
  nameKey(nameKey(name).normalize('NFKC')).normalize('NFKC');

const keyOf = (text: string): Key => {
  const name = twinKey(text);
  return { name, letters: name.replace(/[^\p{L}\p{M}\p{N}]/gu, '') };
};

const alike = (a: Key | null, b: Key): boolean =>
  a !== null && (a.name === b.name || (a.letters !== '' && a.letters === b.letters));

/** Somebody with the names an account is compared with. */
interface Member {
  readonly person: Person;
  readonly username: Key;
  readonly nickname: Key | null;
  readonly display_name: Key | null;
  /** The numbered names of the slots they may have (H, `numbered_name`). */
  readonly numbered: ReadonlyMap<string, Slot>;
}

function memberOf(person: Person, allowed: number): Member {
  const numbered = SLOTS.filter((slot) => slot > 1 && slot <= allowed);
  return {
    person,
    username: keyOf(person.name),
    nickname: person.nickname === null ? null : keyOf(person.nickname),
    display_name: person.display_name === null ? null : keyOf(person.display_name),
    numbered: new Map(numbered.map((slot) => [twinKey(nameInSlot(person.name, slot)), slot])),
  };
}

// --- the list --------------------------------------------------------------------------------

function grouping<T>(items: readonly T[], keyFor: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const group = groups.get(keyFor(item));
    if (group) group.push(item);
    else groups.set(keyFor(item), [item]);
  }
  return groups;
}

/** The slots of each person that are taken on one server, and those given out while listing. */
class TakenSlots {
  private readonly taken = new Set<string>();
  add(person: PersonId, server: MediaServer, slot: Slot): void {
    this.taken.add(`${person}/${server}/${slot}`);
  }
  has(person: PersonId, server: MediaServer, slot: Slot): boolean {
    return this.taken.has(`${person}/${server}/${slot}`);
  }
}

/**
 * The four groups of "Whose account?" (H), each unanswered account in exactly one of them, and the
 * accounts that can be picked.
 *
 * *Same name*: letter for letter the present username of one member who is no newcomer, in slot 1,
 * and like no name of anybody else.
 * *Guesses*: one possible owner. *Fits several*: more than one, all of them named. *The rest*: what
 * is left over.
 *
 * `template_id` is the template as it was chosen, from the setting. The view leaves it out
 * while it is off or missing, and until the next reading such an account is not saved as protected.
 * Task 3.2 must take the list from `list` of `links.ts`, which hands it in: whoever leaves it out can
 * get another `seen`, and then every answer is refused.
 */
export const matches = ((
  records: RecordsView,
  now: Time,
  template_id: ServerAccountId<'jellyfin'> | null = records.settings.jellyfin.template_id,
): MatchesAnswer => {
  const { people, accounts, settings } = records;
  const makes = unfinishedMakes(records);
  const barred = (account: Account) => isProtected(account, template_id);
  const here = accounts.filter(
    (account) => settings[account.server].connected && account.missing_since === null,
  );
  const answerable = here.filter((account) => !barred(account) && !makeOf(account, makes));
  const unanswered = answerable.filter((account) => account.person_id === null);

  const taken = new TakenSlots();
  for (const account of accounts)
    if (account.person_id !== null) taken.add(account.person_id, account.server, account.slot);
  for (const make of makes) taken.add(make.person_id, 'jellyfin', make.slot);

  const refused = new Set(records.not_theirs.map(refusedKey));
  const saidNo = (account: AccountId, person: PersonId) =>
    refused.has(refusedKey({ account_id: account, person_id: person }));
  // Everybody the records know: a likeness that two of them share is none, whether they are in the
  // server, have left, or were never in Discord. Without Discord and without an account somebody is
  // no longer shown (H), and does not count.
  const holders = new Set([...accounts, ...makes].map(({ person_id }) => person_id));
  const known = people
    .filter((person) => person.discord_id !== null || holders.has(person.id))
    .map((person) => memberOf(person, slotsCovered(person, accounts, settings.plans).allowed));
  const present = known.filter(({ person }) => person.in_server);
  const usernames = grouping(known, (member) => member.username.name);
  const keys = new Map(accounts.map((account) => [account.id, keyOf(account.name)]));
  const sameNames = grouping(accounts, (account) => keys.get(account.id)!.name);
  const isHere = new Set(here);

  // A make that ended without a result may still have made its account, with a password that nobody
  // was given and without a template (D). An equal name says less about such an account.
  const ended = new Set(
    records.work.filter((work) => work.finished_at !== null).map((work) => work.id),
  );
  const givenUp = new Set(
    records.steps.flatMap((step) =>
      step.action === 'make_account' && step.state === 'unknown' && ended.has(step.work_id)
        ? [twinKey(step.target.name)]
        : [],
    ),
  );

  /** DECISION: what makes even the very same name only a guess, because it speaks for another. */
  const speaksForAnother = (account: Account, { id }: Person): boolean => {
    const key = keys.get(account.id)!.name;
    const sameName = sameNames.get(key) ?? [];
    return (
      (account.server === 'jellyfin' && givenUp.has(key)) ||
      // Two accounts, or two people, with this name whatever its letter case. Who left counts.
      sameName.some((o) => o !== account && o.server === account.server && isHere.has(o)) ||
      (usernames.get(key) ?? []).some((member) => member.person.id !== id) ||
      // The owner said no to it, or the one on the other server is somebody else's, or not theirs.
      sameName.some((o) => (o.person_id !== null && o.person_id !== id) || saidNo(o.id, id))
    );
  };

  /** The slot that a numbered name means, if this member may have it and it is free (H). */
  const numberedSlot = (account: Account, { person, numbered }: Member): Slot | null => {
    const key = keys.get(account.id)!.name;
    const slot = numbered.get(key);
    // The username of a member, also of one who left, is a name of its own and no number.
    if (slot === undefined || usernames.has(key)) return null;
    return taken.has(person.id, account.server, slot) ? null : slot;
  };

  /** Why this account may be theirs. */
  const reasons = (account: Account, member: Member): readonly GuessCode[] => {
    const key = keys.get(account.id)!;
    const found: GuessCode[] = [];
    if (alike(member.username, key)) found.push('username_alike');
    if (alike(member.nickname, key)) found.push('nickname_alike');
    if (alike(member.display_name, key)) found.push('display_name_alike');
    if (numberedSlot(account, member) !== null) found.push('numbered_name');
    return found;
  };

  /** Everybody an account fits, by whatever likeness, without those the owner said no to. */
  const fitting = (account: Account): readonly Member[] =>
    known.filter(
      (member) => !saidNo(account.id, member.person.id) && reasons(account, member).length > 0,
    );
  /**
   * The one person an account may belong to. Two are none: the very username is no better than a
   * nickname, because a newcomer can take the one that somebody gave up (H).
   *
   * DECISION: somebody who is not in Discord is offered nothing, but counts as one of the two.
   */
  const onlyOne = (fits: readonly Member[]): Member | null =>
    fits.length === 1 && fits[0]!.person.discord_id !== null ? fits[0]! : null;

  const same_name = unanswered.flatMap((account): MatchesAnswer['same_name'][number][] => {
    const person = present.find((member) => member.person.name === account.name)?.person;
    if (
      !person ||
      // As for a guess: a name that also fits somebody else, by whatever likeness, is not certain.
      onlyOne(fitting(account))?.person.id !== person.id ||
      newcomer(person, records.readings, now) !== null ||
      taken.has(person.id, account.server, 1) ||
      speaksForAnother(account, person)
    )
      return [];
    taken.add(person.id, account.server, 1);
    return [{ account: accountFact(account), person_id: person.id, slot: 1 }];
  });
  const grouped = new Set(same_name.map(({ account }) => account.id));

  const others = unanswered
    .filter((account) => !grouped.has(account.id))
    .map((account) => ({ account, fits: fitting(account) }));
  const fits_several = others
    .filter(({ fits }) => fits.length > 1)
    .map(({ account, fits }) => ({
      account: accountFact(account),
      people: fits.map(({ person }) => person.id),
    }));
  const owners = others.map(({ account, fits }) => ({ account, member: onlyOne(fits) }));
  const guesses: Guess[] = [];
  const guess = (account: Account, member: Member, why: readonly GuessCode[], slot: Slot) => {
    const { person } = member;
    const isNew = newcomer(person, records.readings, now);
    taken.add(person.id, account.server, slot);
    guesses.push({
      account: accountFact(account),
      person_id: person.id,
      slot,
      reasons: isNew ? [...why, 'newcomer'] : why,
      newcomer_since: isNew?.since ?? null,
    });
  };
  // The numbered names first: their slot is in the name, the others take the lowest free one.
  const unnumbered = owners.filter(({ account, member }) => {
    const slot = member && numberedSlot(account, member);
    if (!member || slot === null) return true;
    guess(account, member, reasons(account, member), slot);
    return false;
  });
  for (const { account, member } of unnumbered) {
    if (!member) continue;
    const why = reasons(account, member);
    const slot = SLOTS.find((n) => !taken.has(member.person.id, account.server, n));
    // Without a free slot, or with a numbered one that went to another account, it is left over.
    if (slot !== undefined && why.length > 0) guess(account, member, why, slot);
  }
  const listed = new Set(
    [...same_name, ...guesses, ...fits_several].map(({ account }) => account.id),
  );

  const notInDiscord = new Set<PersonId | null>(
    people.filter((person) => person.discord_id === null).map((person) => person.id),
  );
  const answer: Omit<MatchesAnswer, 'seen'> = {
    same_name,
    guesses,
    fits_several,
    rest: unanswered
      .filter((account) => !listed.has(account.id))
      .map((account) => accountFact(account)),
    can_be_picked: answerable
      .filter((account) => account.person_id === null || notInDiscord.has(account.person_id))
      .map((account) => ({ account: accountFact(account), person_id: account.person_id })),
    protected_no_move: here
      .filter((account) => account.person_id === null && barred(account))
      .map((account) => accountFact(account)),
  };
  return { seen: seenOfMatches(answer, people), ...answer };
}) satisfies Matches;

/**
 * How many accounts in "Whose account?" have no answer yet. This number is what settings and
 * automation are given (F, "Make accounts"): while it is not zero, switch 1 makes nothing.
 */
export const unansweredAccounts = (
  list: Pick<MatchesAnswer, 'same_name' | 'guesses' | 'fits_several' | 'rest'>,
): number =>
  list.same_name.length + list.guesses.length + list.fits_several.length + list.rest.length;

/**
 * An administrator, an account whose flag is missing, or the template (4.1, safeguard 8). The
 * template also by its ID, because the stored fact is as old as the last reading.
 */
export const isProtected = (
  account: Account,
  template_id: ServerAccountId<'jellyfin'> | null,
): boolean =>
  account.protected ||
  (account.server === 'jellyfin' &&
    template_id !== null &&
    plainId(account.account_id) === plainId(template_id));

const refusedKey = ({ account_id, person_id }: NotTheirs): string => `${account_id}/${person_id}`;
