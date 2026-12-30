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
import type { AccountFact, PlanSettings, Slot, SlotsCovered } from '../http/answers.js';
import type { JellyfinReasonCode } from '../http/codes.js';
import { refuse } from '../refuse.js';

const SLOTS: readonly Slot[] = [1, 2, 3];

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
  // The record of somebody who left may still hold the roles of that time.
  const roles = new Set(person.in_server ? person.roles : []);
  const plans = settings.plans.filter((plan) => plan.role_id !== null && roles.has(plan.role_id));
  if (plans.length > 1) return { state: 'not_known', plans: plans.map((plan) => plan.id) };
  const plan = plans[0]?.id ?? null;
  const missing_role_ids = settings.required_role_ids.filter((id) => !roles.has(id));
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

/** Whether somebody's plan became smaller, and what that leaves uncovered (F). */
export interface SmallerPlan {
  readonly smaller: boolean;
  /** The slots in use that the present plan does not cover. None unless it is smaller. */
  readonly not_covered: readonly Slot[];
}

/**
 * Whether somebody's plan became smaller (F, "Smaller plan"): the decrease that was recorded when
 * the plan last changed, `plan_smaller`. Never today's numbers of the two plans, because a number
 * changed in Setup would make an old upgrade look like a decrease. Losing the plan or a required
 * role is the other kind of loss, and free access covers three whatever the plan. When it happened
 * is `plan_changed_at`.
 *
 * DECISION: `not_covered` is every slot the present plan does not cover today, as F says, also one
 * that the plan before did not cover.
 */
export function smallerPlan(
  person: Pick<Person, 'id' | 'keep' | 'qualifies' | 'plan' | 'plan_smaller'>,
  accounts: readonly Account[],
  settings: PlanSettings,
): SmallerPlan {
  const smaller = person.keep === 'plan' && person.qualifies && person.plan_smaller;
  return {
    smaller,
    not_covered: smaller ? slotsCovered(person, accounts, settings).not_covered : [],
  };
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
): EndEmbyReady {
  const both = [emby, jellyfin];
  if (emby.person_id === null || emby.person_id !== jellyfin.person_id) {
    const nobodys = both.find((account) => account.person_id === null);
    const facts = { account: nobodys ? accountFact(nobodys) : null };
    return { ready: false, refusal: refuse('not_linked', facts) };
  }
  const barred = both.find((account) => account.protected);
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
    protected: account.protected,
    missing_since: account.missing_since,
    set_up: account.set_up_at !== null,
  } as const;
  return account.server === 'emby'
    ? { id: account.id, server: account.server, ...facts }
    : { id: account.id, server: account.server, ...facts };
}
