/**
 * The three lists on a person (decision H of docs/rewrite/design/04-architecture.md): `needs` waits
 * for the owner, `next` carries the person forward, `by_hand` is possible and rarely needed. Empty
 * `needs` and empty `next` mean that there is nothing to do.
 *
 * Pure functions, from the same facts as the questions. A list is a description and never a
 * permission: every request is checked again by the work that carries it out.
 */
import type { AccountOn, PeopleInput, Person } from '../contracts.js';
import type { ByHand, Need, Next, NextFacts, Notice, PersonAnswer, Slot } from '../http/answers.js';
import { accountFact, endEmbyReady, holdsLastDay, pairCopied } from './facts.js';
import {
  couldTurnOn,
  embyOf,
  filesCurrent,
  guessesAbout,
  hasTwoPlans,
  isHeldBack,
  jellyfinOf,
  lastAttempts,
  makingIsOffered,
  mayBeNamed,
  needsOf,
  noticesOf,
  pairFact,
  situationOf,
  slotsAskedAbout,
  toMake,
  toTurnOff,
  turnsOff,
  turnsOn,
  worldOf,
  type Situation,
} from './questions.js';

/** What a person's own page says about them (E, H), and the facts that ask nothing. */
export type Offers = Pick<PersonAnswer, 'needs' | 'next' | 'by_hand'> & {
  readonly notices: readonly Notice[];
};

export function offers(person: Person, ...input: PeopleInput): Offers {
  const it = situationOf(worldOf(...input), person);
  const needs = needsOf(it);
  return {
    needs,
    // While work is open, or a question is, no other step is offered (H).
    next: it.open || needs.length ? [] : nextOf(it),
    by_hand: it.open ? stopWork(it) : byHandOf(it, needs),
    notices: noticesOf(it),
  };
}

/** Both accounts of a pair, never paired by slot: the owner picks (D). */
type Two = readonly [emby: AccountOn<'emby'>, jellyfin: AccountOn<'jellyfin'>];
const fact = ([emby, jellyfin]: Two) => pairFact(emby, jellyfin);

/**
 * The pairs that a copy could be made between now. DECISION: a table of H that offers a copy names
 * only what is special to it; that both accounts can be reached and are not protected, and that the
 * Jellyfin one is on, is part of every check of a copy (D).
 */
const copyPairs = (it: Situation): readonly Two[] =>
  embyOf(it)
    .filter((emby) => mayBeNamed(it, emby))
    .flatMap((emby) =>
      jellyfinOf(it)
        .filter((jellyfin) => jellyfin.is_on && mayBeNamed(it, jellyfin))
        .map((jellyfin): Two => [emby, jellyfin]),
    );

// --- next -------------------------------------------------------------------------------------

function nextOf(it: Situation): readonly Next[] {
  const { world } = it;
  const { history } = world.files;
  const next: Next[] = [];
  const guesses = guessesAbout(it);
  if (guesses.length) next.push({ code: 'say_whose', facts: { guesses } });
  if (!it.entitled || !history.ready || !filesCurrent(world)) return next;
  const history_at = history.made_at;

  const accounts = accountsToMake(it);
  if (accounts.length) next.push({ code: 'make_jellyfin', facts: { accounts, history_at } });

  const counting = embyOf(it).flatMap((emby) =>
    jellyfinOf(it)
      .filter((jellyfin) => pairCopied(emby, jellyfin).counts)
      .map((jellyfin): Two => [emby, jellyfin]),
  );
  const pairs = copyPairs(it);
  const add = (code: 'copy' | 'copy_again' | 'end_emby', which: readonly Two[]) => {
    if (which.length) next.push({ code, facts: { pairs: which.map(fact), history_at } });
  };
  // No further copy is offered while a last one waits: that one has the last days (7, R7).
  if (!it.last_copies.length) {
    add(
      'copy',
      pairs.filter(([emby, jellyfin]) => !counting.some(([e, j]) => e === emby || j === jellyfin)),
    );
    add(
      'copy_again',
      pairs.filter(([emby, jellyfin]) => emby.is_on && pairCopied(emby, jellyfin).counts),
    );
  }
  add(
    'end_emby',
    pairs.filter(
      ([emby, jellyfin]) =>
        emby.is_on &&
        endEmbyReady(emby, jellyfin, world.records.logins, world.files, world.records.settings)
          .ready,
    ),
  );
  return next;
}

/**
 * The Emby accounts that get a Jellyfin account of their own, each with its slot (H).
 *
 * DECISION: only for an Emby account in a slot they may use, and only into such a slot, because
 * making above the plan is refused. An account keeps its own slot if that has no Jellyfin account,
 * and otherwise takes the lowest one that has none. Never more than the Jellyfin accounts that are
 * fewer than the Emby accounts.
 */
function accountsToMake(it: Situation): NextFacts['make_jellyfin']['accounts'] {
  if (!makingIsOffered(it)) return [];
  const jellyfin = jellyfinOf(it);
  const mayUse = [...it.slots.covered, ...it.slots.room].sort();
  const free = mayUse.filter((slot) => !jellyfin.some((account) => account.slot === slot));
  const never = embyOf(it).filter(
    (emby) =>
      mayBeNamed(it, emby) &&
      emby.is_on &&
      emby.slot !== null &&
      mayUse.includes(emby.slot) &&
      jellyfin.every((to) => {
        const { last, copied_at } = pairCopied(emby, to);
        return last === null && copied_at === null;
      }),
  );
  const ownIsFree = (emby: AccountOn<'emby'>) => free.includes(emby.slot as Slot);
  const taken = new Set(never.filter(ownIsFree).map((emby) => emby.slot));
  const others = free.filter((slot) => !taken.has(slot));
  return [...never.filter(ownIsFree), ...never.filter((emby) => !ownIsFree(emby))]
    .flatMap((emby) => {
      const slot = ownIsFree(emby) ? emby.slot : others.shift();
      const [to_make] = slot ? toMake(it.person, [slot]) : [];
      return to_make ? [{ emby: accountFact(emby), to_make }] : [];
    })
    .slice(0, Math.max(0, embyOf(it).length - jellyfin.length));
}

// --- by hand ----------------------------------------------------------------------------------

function byHandOf(it: Situation, needs: readonly Need[]): readonly ByHand[] {
  const { world, person, accounts, slots } = it;
  const { history } = world.files;
  const asks = (code: Need['code']) => needs.some((need) => need.code === code);
  const by_hand: ByHand[] = [];

  if (makingIsOffered(it)) {
    const jellyfin = jellyfinOf(it);
    // `make_jellyfin` cannot be offered without the files, so the account can be made without a copy.
    const onlyEmby = filesCurrent(world)
      ? []
      : slots.covered.filter((slot) => !jellyfin.some((account) => account.slot === slot));
    const about = slotsAskedAbout(it);
    const fill = [...(asks('accounts_owed') ? [] : slots.room), ...onlyEmby]
      .filter((slot) => !about.includes(slot))
      .sort();
    if (fill.length)
      by_hand.push({ code: 'make_accounts', facts: { to_make: toMake(person, fill) } });
  }

  // DECISION: only for somebody with a plan or free access, because any other copy is refused (E).
  if (it.entitled && !it.last_copies.length && history.ready && filesCurrent(world)) {
    // From an older file it could not bring the last day (7, "A2").
    const pairs = copyPairs(it).filter(
      ([emby, to]) =>
        emby.off_by === 'emby_ended' &&
        holdsLastDay(emby, history.made_at, null) &&
        pairCopied(emby, to).counts,
    );
    if (pairs.length)
      by_hand.push({
        code: 'copy_once_more',
        facts: { pairs: pairs.map(fact), history_at: history.made_at },
      });
  }

  const asked = new Set(
    needs.flatMap((need) =>
      need.code === 'qualifies_again' || need.code === 'paid_but_off'
        ? need.facts.accounts.map((account) => account.id)
        : [],
    ),
  );
  // Without a plan or free access no slot is covered, and there is no room. With two plan roles the
  // plan's number is not known, so nothing is turned on, as nothing is made (7, "2.2 second
  // review"): only free access, which needs no plan, leaves it.
  const off = isHeldBack(it) ? [] : couldTurnOn(it, slots).filter(({ id }) => !asked.has(id));
  if (off.length)
    by_hand.push({ code: 'turn_on', facts: { accounts: off.map((a) => accountFact(a)) } });

  const ends = toTurnOff(accounts, world.records.settings);
  // While nobody knows who pays, `lost_plan` cannot turn off, and the owner still can (F).
  const asksToEnd = needs.some(
    (need) => need.code === 'lost_plan' && need.answers.includes('turn_off'),
  );
  if (ends.some((account) => account.is_on) && !asksToEnd)
    by_hand.push({ code: 'turn_off', facts: { accounts: ends.map((a) => accountFact(a)) } });

  if (person.keep === 'free') {
    // With two plan roles nobody knows what the plan covers, so it is not offered.
    if (!hasTwoPlans(it))
      by_hand.push({
        code: 'end_free',
        facts: { turns_off: turnsOff(world.records, person.id).map((a) => accountFact(a)) },
      });
  } else {
    const facts = { turns_on: turnsOn(world.records, person.id).map((a) => accountFact(a)) };
    if (person.qualifies) by_hand.push({ code: 'keep_if_plan_ends', facts });
    else if (!asks('lost_plan')) by_hand.push({ code: 'give_free', facts });
  }

  if (accounts.length)
    by_hand.push({ code: 'not_theirs', facts: { accounts: accounts.map((a) => accountFact(a)) } });
  return by_hand;
}

/** Only waiting work that has sent nothing, or a copy while it runs, can be stopped (D). */
function stopWork(it: Situation): readonly ByHand[] {
  const work = it.open;
  if (!work) return [];
  const steps = lastAttempts(it.world, work);
  const sentNothing = (it.world.steps.get(work.id) ?? []).every((step) => step.sent_at === null);
  const copying =
    work.kind === 'copy' || steps.some((step) => step.action === 'copy' && step.state === 'sent');
  const can = (work.state === 'waiting' && sentNothing) || (work.state === 'running' && copying);
  return can ? [{ code: 'stop_work', facts: { work_id: work.id, kind: work.kind } }] : [];
}
