/**
 * What follows from what was read about people (decisions C, D, F and G of
 * docs/rewrite/design/04-architecture.md): who qualifies, which slots a plan covers, who may be
 * messaged, which pair counts as copied, and whether Emby can end for it.
 *
 * Pure functions: records in, facts out. Their results describe the last reading and never permit
 * a write. Work asks them again with what it has just read, and the media gate checks for itself.
 */
import type {
  Account,
  AccountOn,
  EndEmbyReady,
  FilesReady,
  KeptLogin,
  MayBeMessaged,
  PairCopied,
  Person,
  Qualifying,
  RecordsView,
} from '../contracts.js';
import type {
  AccountFact,
  AccountId,
  DiscordId,
  PersonId,
  PlanId,
  PlanSettings,
  Slot,
  SlotsCovered,
  Time,
} from '../http/answers.js';
import type { JellyfinReasonCode } from '../http/codes.js';
import { plainId } from '../names.js';
import { refuse } from '../refuse.js';

const SLOTS: readonly Slot[] = [1, 2, 3];

/** The record of somebody who left may still hold the roles of that time. */
const rolesNow = ({ in_server, roles }: Pick<Person, 'in_server' | 'roles'>) =>
  new Set(in_server ? roles : []);

/**
 * Every required role, in the order of the settings, and whether this person has it. `whoQualifies`
 * asks this, so what a screen shows of the roles is what decided.
 */
export function requiredRoles(
  person: Pick<Person, 'in_server' | 'roles'>,
  settings: Pick<PlanSettings, 'required_role_ids'>,
): readonly { readonly id: DiscordId; readonly has: boolean }[] {
  const roles = rolesNow(person);
  return settings.required_role_ids.map((id) => ({ id, has: roles.has(id) }));
}

/** In the Discord server now. A make may not use their username for anybody else (D). */
export const isMember = ({ discord_id, in_server }: Pick<Person, 'discord_id' | 'in_server'>) =>
  in_server && discord_id !== null;

/**
 * Who qualifies: in the server, with exactly one plan role and every required role (F). For a
 * member just read, pass `{ in_server: true, roles: member.roles }`.
 *
 * `not_known` is two plan roles. It is neither a "yes", so nothing is made, turned on or sent for
 * it, nor a "no", so nothing is turned off for it.
 */
export function whoQualifies(
  person: Pick<Person, 'in_server' | 'roles'>,
  settings: PlanSettings,
): Qualifying {
  const roles = rolesNow(person);
  const plans = settings.plans.filter((plan) => plan.role_id !== null && roles.has(plan.role_id));
  if (plans.length > 1) return { state: 'not_known', plans: plans.map((plan) => plan.id) };
  const plan = plans[0]?.id ?? null;
  const missing_role_ids = requiredRoles(person, settings)
    .filter(({ has }) => !has)
    .map(({ id }) => id);
  if (plan !== null && missing_role_ids.length === 0) return { state: 'yes', plan };
  return { state: 'no', plan, in_server: person.in_server, missing_role_ids };
}

/**
 * Which slots a person may use (F). It looks at the saved `qualifies` and `plan`, which two plan
 * roles leave as they were. Work that has just read the member puts the answer of `whoQualifies` in
 * their place.
 *
 * DECISION: `empty` is every slot without an account, whatever the plan says, because linking an
 * account needs a free slot also for somebody without a plan. By itself it allows nothing: the slots
 * an account may be made for are `room`.
 */
export function slotsCovered(
  person: Pick<Person, 'id' | 'keep' | 'qualifies' | 'plan'>,
  accounts: readonly Account[],
  settings: PlanSettings,
): SlotsCovered {
  const plan = person.qualifies ? settings.plans.find(({ id }) => id === person.plan) : undefined;
  const allowed = person.keep === 'free' ? 3 : (plan?.slots ?? 0);
  const used = new Set(accounts.filter((a) => a.person_id === person.id).map((a) => a.slot));
  const in_use = SLOTS.filter((slot) => used.has(slot));
  const empty = SLOTS.filter((slot) => !used.has(slot));
  return {
    allowed,
    in_use,
    covered: in_use.slice(0, allowed),
    not_covered: in_use.slice(allowed),
    empty,
    // Never below zero: `slice` would count a negative number from the end.
    room: empty.slice(0, Math.max(0, allowed - in_use.length)),
  };
}

/**
 * The accounts on both servers, whatever their state, in the slots that this plan does not cover by
 * its number of now. Whether the person qualifies is not looked at: losing a required role is
 * another loss. A reading saves these with a decrease, and nothing adds to them later (F).
 */
export function notCoveredBy(
  plan: PlanId | null,
  person_id: PersonId,
  accounts: readonly Account[],
  settings: PlanSettings,
): readonly Account[] {
  const payer = { id: person_id, keep: 'plan', qualifies: true, plan } as const;
  const { not_covered } = slotsCovered(payer, accounts, settings);
  return accounts.filter(
    ({ person_id: owner, slot }) =>
      owner === person_id && slot !== null && not_covered.includes(slot),
  );
}

/**
 * What stays on the saved list of a decrease, `now` being what the plan does not cover at this
 * moment. What it covers again leaves the list for good, so that a number raised and lowered later,
 * or a slot emptied and filled again, never brings an old decrease back (F). A reading asks this,
 * and the save that changes a plan's number. It only ever shortens.
 */
export const stillUncovered = (list: readonly AccountId[], now: readonly Account[]) =>
  list.filter((id) => now.some((account) => account.id === id));

/** Whether somebody's plan became smaller, and what that leaves uncovered (F). */
export interface SmallerPlan {
  readonly smaller: boolean;
  /** Those the decrease left uncovered that are still theirs and are not covered today either. */
  readonly accounts: readonly Account[];
}

/**
 * Whether somebody's plan became smaller (F, "Smaller plan"): the decrease that was recorded when
 * the plan last changed, `plan_smaller`. Never today's numbers of the two plans, because a number
 * changed in Setup would make an old upgrade look like a decrease. Losing the plan or a required
 * role is the other kind of loss, and free access covers three whatever the plan. When it happened
 * is `plan_changed_at`.
 *
 * What it leaves uncovered was fixed when it was seen, `plan_smaller_accounts`, and that list only
 * gets shorter. So neither a number
 * changed in Setup nor an account made or linked later adds anything to an old decrease, and an
 * account that is unlinked leaves the list for good. Today's
 * number only takes away: what it covers is left alone.
 *
 * DECISION: an account that the plan before did not cover either is among them.
 */
export function smallerPlan(
  person: Pick<
    Person,
    'id' | 'keep' | 'qualifies' | 'plan' | 'plan_smaller' | 'plan_smaller_accounts'
  >,
  accounts: readonly Account[],
  settings: PlanSettings,
): SmallerPlan {
  const smaller = person.keep === 'plan' && person.qualifies && person.plan_smaller;
  if (!smaller) return { smaller, accounts: [] };
  const today = notCoveredBy(person.plan, person.id, accounts, settings);
  const then = person.plan_smaller_accounts ?? [];
  return { smaller, accounts: today.filter(({ id }) => then.includes(id)) };
}

/**
 * Whether this app leaves the account alone: an administrator, an account whose flag is missing, or
 * the template (4.1, safeguard 8). The template by its ID as it was chosen, because the stored fact
 * is as old as the last reading, and also while it is off or missing. The one place that says so
 * from the records; the media gate looks for itself.
 */
export function isProtected(
  account: Account,
  { jellyfin: { chosen_template_id } }: Pick<RecordsView['settings'], 'jellyfin'>,
): boolean {
  return (
    account.protected ||
    (account.server === 'jellyfin' &&
      chosen_template_id !== null &&
      plainId(account.account_id) === plainId(chosen_template_id))
  );
}

/**
 * Whether a private message may go to this person (G): in the server, and with a plan or free
 * access. It works from the roles, not from the saved `qualifies`, so that nothing is sent to
 * somebody with two plan roles. Whether the plan covers the account the message is about is
 * `slotsCovered`.
 */
export function mayBeMessaged(
  person: Pick<Person, 'discord_id' | 'in_server' | 'roles' | 'keep'>,
  settings: PlanSettings,
  discord: RecordsView['settings']['discord'],
): MayBeMessaged {
  if (person.discord_id === null) return { may: false, why: 'not_in_discord' };
  // DECISION: before `left_discord`, because while Discord is off that is old news.
  if (!discord.on || discord.server_id === null) return { may: false, why: 'discord_off' };
  if (!person.in_server) return { may: false, why: 'left_discord' };
  if (person.keep !== 'free' && whoQualifies(person, settings).state !== 'yes')
    return { may: false, why: 'no_access' };
  return { may: true, discord_id: person.discord_id };
}

/**
 * Whether a pair counts as copied: the last copy into this Jellyfin account came from this Emby
 * account and was clean (C). A later copy from another Emby account takes that away, because the
 * record holds only the last one.
 */
export function pairCopied(emby: AccountOn<'emby'>, jellyfin: AccountOn<'jellyfin'>): PairCopied {
  const isFrom = (from: { server_id: string; account_id: string } | undefined | null) =>
    from?.server_id === emby.server_id && from.account_id === emby.account_id;
  const last = isFrom(jellyfin.copy_facts?.from) ? jellyfin.copy_facts : null;
  const copied_at = isFrom(jellyfin.copied_from) ? jellyfin.copied_at : null;
  return {
    pair: { emby: emby.id, jellyfin: jellyfin.id },
    counts: last?.end === 'clean' && copied_at !== null,
    copied_at,
    last,
  };
}

/**
 * Whether an Emby file made at this time holds the last day of an Emby account that is off (D; 7,
 * "A2"): it was made after the account went off. When End Emby turned it off, that is `off_at`. When
 * anything else did, it is the later of `off_at` and `passed_at`, as far as they are known.
 *
 * `passed_at` is when the work that is asked about found the account off already; null if it did
 * not, or if no work is asked about. An account that is on has no last day.
 */
export function holdsLastDay(
  { is_on, off_by, off_at }: Pick<AccountOn<'emby'>, 'is_on' | 'off_by' | 'off_at'>,
  file_made_at: Time,
  passed_at: Time | null,
): boolean {
  if (is_on) return false;
  const moments = [off_at, off_by === 'emby_ended' ? null : passed_at].filter((at) => at !== null);
  return moments.length > 0 && moments.every((at) => file_made_at > at);
}

/**
 * Whether the last day of this pair is on Jellyfin (D): the last copy into this Jellyfin account
 * came from this Emby account, was clean, and was made from a file that holds the last day. A pair
 * can count as copied without this.
 */
export function lastDayIsIn(
  emby: AccountOn<'emby'>,
  jellyfin: AccountOn<'jellyfin'>,
  passed_at: Time | null,
): boolean {
  const { last } = pairCopied(emby, jellyfin);
  return last?.end === 'clean' && holdsLastDay(emby, last.history_at, passed_at);
}

/**
 * Whether End Emby passes its check for this pair (D). DECISION: the first reason found is the
 * answer, in the order not linked to one person, protected, missing, Jellyfin account, Emby file,
 * Jellyfin file. `not_linked` names the account that is linked to nobody, and none when the two are
 * linked to two people.
 *
 * Not looked at, because only a live read knows it: whether this Emby account is in the file, and
 * whether Jellyfin can change single marks safely. Whether the Emby account is on is the caller's.
 */
export function endEmbyReady(
  emby: AccountOn<'emby'>,
  jellyfin: AccountOn<'jellyfin'>,
  logins: readonly KeptLogin[],
  files: Pick<FilesReady, 'history' | 'items'>,
  settings: Pick<RecordsView['settings'], 'jellyfin'>,
): EndEmbyReady {
  const both = [emby, jellyfin];
  if (emby.person_id === null || emby.person_id !== jellyfin.person_id) {
    const nobodys = both.find((account) => account.person_id === null);
    const facts = { account: nobodys ? accountFact(nobodys) : null };
    return { ready: false, refusal: refuse('not_linked', facts) };
  }
  const barred = both.find((account) => isProtected(account, settings));
  if (barred) {
    const facts = { account: accountFact(barred) };
    return { ready: false, refusal: refuse('protected_account', facts) };
  }
  // Before `jellyfin_off`: what else is known of a missing account is old.
  const missing = both.find((account) => account.missing_since !== null);
  if (missing) {
    const facts = { account: accountFact(missing) };
    return { ready: false, refusal: refuse('account_missing', facts) };
  }
  const { pair, counts, last } = pairCopied(emby, jellyfin);
  const reason = ((): JellyfinReasonCode | null => {
    if (!jellyfin.is_on) return 'jellyfin_off';
    if (jellyfin.set_up_at === null) return 'not_set_up';
    // A row is there until the login is delivered or received, whatever its state.
    if (logins.some((login) => login.account_id === jellyfin.id)) return 'login_undelivered';
    if (counts) return null;
    return last?.end === 'nothing_copied' ? 'nothing_copied' : 'not_copied';
  })();
  if (reason) return { ready: false, refusal: refuse('jellyfin_not_ready', { pair, reason }) };
  const { history, items } = files;
  if (!history.ready) {
    const facts = { reason: history.reason, made_at: history.last_good_at };
    return { ready: false, refusal: refuse('history_not_ready', facts) };
  }
  if (!items.ready) {
    const facts = { reason: items.reason, made_at: items.last_good_at };
    return { ready: false, refusal: refuse('items_not_ready', facts) };
  }
  return { ready: true };
}

/** An account as an answer or a refusal names it (H). */
export function accountFact(account: AccountOn<'emby'>): AccountFact<'emby'>;
export function accountFact(account: AccountOn<'jellyfin'>): AccountFact<'jellyfin'>;
export function accountFact(account: Account): AccountFact;
export function accountFact(account: Account): AccountFact {
  const facts = {
    name: account.name,
    slot: account.slot,
    is_on: account.is_on,
    off: account.is_on ? null : (account.off_by ?? 'somebody_else'),
    off_since: account.is_on || account.off_by === null ? null : account.off_at,
    protected: account.protected,
    missing_since: account.missing_since,
    set_up: account.set_up_at !== null,
  } as const;
  return account.server === 'emby'
    ? { id: account.id, server: account.server, ...facts }
    : { id: account.id, server: account.server, ...facts };
}
