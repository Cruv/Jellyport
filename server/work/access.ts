/**
 * Turning accounts on and off (D, F of docs/rewrite/design/04-architecture.md): the work `turn_on`
 * and `turn_off`, and the step that switches one account on Emby or Jellyfin.
 *
 * Only the accounts that were named are touched, each in a step of its own that waits for no other.
 * Whether it may still be done is asked again directly before each request: the saved plan is never
 * enough, and neither is what was true when the work was written down.
 */
import type {
  Account,
  AccountOutcome,
  Discord,
  MediaGate,
  NotSentCode,
  PeopleInput,
  Person,
  Qualifying,
  RecordsChange,
  RecordsRead,
  RunReading,
  Settled,
  StepKey,
  StepOf,
  SwitchFacts,
  Target,
  Work,
} from '../contracts.js';
import type { AccountId, Refusal, TurnOffBecause } from '../http/answers.js';
import type { WorkCode } from '../http/codes.js';
import {
  accountFact,
  isProtected,
  notCoveredBy,
  smallerPlan,
  whoQualifies,
} from '../people/facts.js';
import { isLastCopy } from '../people/matches.js';
import { hasTwoPlans, isLeft, lossOf, situationOf, worldOf } from '../people/questions.js';
import { refuse } from '../refuse.js';
import {
  endWithCode,
  halt,
  isOvertaken,
  type Ended,
  type Halt,
  type StepRules,
  type WorkPlan,
} from './engine.js';
import { changedAccount, slotsNow } from './make.js';

export interface AccessOptions {
  readonly gate: Pick<MediaGate, 'planSwitch' | 'switchAccount' | 'settleSwitch'>;
  readonly discord: Pick<Discord, 'readMember'>;
  /** From `server/readings.ts` (2.1): a fresh reading of one server, saved. */
  readonly read: RunReading;
  /** For tests. */
  readonly now?: () => number;
}

export interface AccessRules {
  readonly plans: {
    readonly turn_on: WorkPlan<'turn_on'>;
    readonly turn_off: WorkPlan<'turn_off'>;
  };
  /** For work of the kinds `turn_on` and `turn_off` alone. End Emby has its own (2.7). */
  readonly rules: {
    readonly turn_on: StepRules<'turn_on'>;
    readonly turn_off: StepRules<'turn_off'>;
  };
}

type SwitchAction = 'turn_on' | 'turn_off';
type Stop = Extract<Halt, { how: 'stop' }>;

// --- what was asked for --------------------------------------------------------------------------

/**
 * What this work says about one account, or null if it is not work of these two kinds. `because` is
 * null for turning on. Work with an occasion was made by automation, and is always judged as the
 * plan's, whatever it says. DECISION: after "Try again" too, when it is the owner's.
 */
function askedOf(
  work: Work,
  item: number,
): { readonly id: AccountId; readonly because: TurnOffBecause | null } | null {
  if (work.kind !== 'turn_on' && work.kind !== 'turn_off') return null;
  const id = work.facts.asked.accounts[item];
  if (id === undefined) return null;
  if (work.kind === 'turn_on') return { id, because: null };
  return { id, because: work.occasion === null ? work.facts.asked.because : 'plan' };
}

/**
 * The accounts in the order they are switched: Jellyfin first, so that an Emby that hangs does not
 * hold them on. Each step keeps the number of its place in what was asked.
 */
function inOrder(
  accounts: readonly AccountId[],
  records: RecordsRead,
): readonly { readonly n: number; readonly item: number }[] {
  const all = accounts.map((id, item) => ({
    n: item + 1,
    item,
    first: records.account(id)?.server === 'jellyfin',
  }));
  return [...all.filter(({ first }) => first), ...all.filter(({ first }) => !first)];
}

/** The gate does not know our IDs, so its refusals about an account name none. */
function aboutAccount(refusal: Refusal<NotSentCode>, account: Account): Refusal<NotSentCode> {
  switch (refusal.code) {
    case 'changed': {
      const { is_on } = refusal.facts;
      return refuse('changed', { seen: null, account: accountFact(account), is_on });
    }
    case 'account_missing':
      return refuse('account_missing', { account: accountFact(account) });
    case 'protected_account':
      return refuse('protected_account', { account: accountFact(account) });
    default:
      return refusal;
  }
}

/** The account as it was named: there, still this person's, and one that may be written to. */
function accountToSwitch(records: RecordsRead, work: Work, item: number): Account | Stop {
  const asked = askedOf(work, item);
  const account: Account | null = asked && records.account(asked.id);
  if (!account || account.person_id !== work.person_id)
    return { how: 'stop', refusal: changedAccount(account) };
  const facts = { account: accountFact(account) };
  if (isProtected(account, records.view().settings))
    return { how: 'stop', refusal: refuse('protected_account', facts) };
  if (account.missing_since !== null)
    return { how: 'stop', refusal: refuse('account_missing', facts) };
  return account;
}

const targetOf = ({ server, server_id, account_id, name }: Account) =>
  ({ server, server_id, account_id, name }) as Target;

// --- whether it may still be done ----------------------------------------------------------------

/** Somebody as Discord has them now. */
async function readRoles(
  records: RecordsRead,
  discord: Pick<Discord, 'readMember'>,
  { discord_id }: Person,
): Promise<{ readonly how: 'read'; readonly member: boolean; readonly now: Qualifying } | Halt> {
  const { settings } = records.view();
  const with_roles = (roles: Person['roles'], in_server: boolean) =>
    ({
      how: 'read',
      member: in_server,
      now: whoQualifies({ in_server, roles }, settings.plans),
    }) as const;
  // Somebody added by name has no roles to lose, and none to pay with.
  if (discord_id === null) return with_roles([], false);
  if (!settings.discord.on || settings.discord.server_id === null)
    return { how: 'stop', refusal: refuse('not_connected', { service: 'discord' }) };
  const read = await discord.readMember(discord_id);
  if (read.state === 'not_known') return halt(read.refusal, 'discord');
  // DECISION: an ID that turns out to be a bot counts like somebody who is not there.
  return read.state === 'member' ? with_roles(read.member.roles, true) : with_roles([], false);
}

/** Why this account is not turned on, or null (F). By hand too. */
async function whyNotOn(
  records: RecordsRead,
  discord: Pick<Discord, 'readMember'>,
  person: Person,
  account: Account,
): Promise<Halt | null> {
  // Free access covers all three slots, whatever Discord says.
  if (person.keep === 'free') return null;
  const read = await readRoles(records, discord, person);
  if (read.how !== 'read') return read;
  if (!read.member && person.discord_id !== null)
    return { how: 'stop', refusal: refuse('not_a_member') };
  // Two plan roles: nobody knows the number.
  if (read.now.state === 'not_known') return { how: 'stop', refusal: changedAccount(account) };
  const plan = read.now.state === 'yes' ? read.now.plan : null;
  const { covered, allowed } = slotsNow(records, person, plan);
  const slot = account.slot!; // Somebody's account is always in a slot.
  if (covered.includes(slot)) return null;
  const facts = { slot, allowed, account: accountFact(account) };
  return { how: 'stop', refusal: refuse('not_allowed_on', facts) };
}

const goesByPlan = (because: TurnOffBecause | null | undefined): because is 'plan' | 'free_ended' =>
  because === 'plan' || because === 'free_ended';
const goneFor = (account: Account): Stop => ({
  how: 'stop',
  refusal: changedAccount(account),
  passed: 'changed',
});

/**
 * Why nobody is turned off because of the plan now, by what our own records say about the last
 * reading of Discord, or null. Asked before the first request, so that work that waits for a whole
 * reading asks no media server meanwhile. With free access the reason is gone, which is told later.
 */
function whyNotByReading(records: RecordsRead, work: Work, account: Account): Halt | null {
  const person = records.person(work.person_id)!;
  if (!goesByPlan(askedOf(work, 0)?.because) || person.keep !== 'plan') return null;
  // Whoever was added by name has nothing to do with Discord.
  if (person.discord_id === null) return null;
  const { settings, readings } = records.view();
  // DECISION: the Discord server or a chosen role was changed and nobody was read since. A fresh
  // answer is then about another server, where everybody would seem to have left.
  if (readings.discord?.baseline_at === null) return goneFor(account);
  const code = readings.discord?.code;
  // A chosen role does not exist, so nobody has it and everybody would seem not to pay.
  // DECISION: this holds for all that goes by the plan, as with the baseline, also asked by hand.
  if (code === 'role_missing')
    return { ...goneFor(account), refusal: refuse('role_missing', { role_ids: [] }) };
  // Discord that is switched off, or has no server, is told by `readRoles`.
  if (!code || !settings.discord.on || settings.discord.server_id === null) return null;
  // Waiting does not mend a refused token or permission.
  if (code === 'discord_refused') return { how: 'stop', refusal: refuse('discord_refused') };
  // Only the last attempt is known. A role can be missing still, so this waits for a whole reading.
  return halt(refuse('discord_offline'), 'discord');
}

/**
 * Why this account is not turned off, or null. What the owner asked for by hand needs no reason and
 * no Discord. Because of the plan, the member read at this moment must show the loss too (F), and
 * the account must still be one that the loss leaves uncovered, also after "Try again". When free
 * access ended no decrease was seen, so there the plan's number of today decides.
 */
async function whyNotOff(
  records: RecordsRead,
  discord: Pick<Discord, 'readMember'>,
  work: Work,
  person: Person,
  account: Account,
): Promise<Halt | null> {
  const because = askedOf(work, 0)?.because;
  if (!goesByPlan(because)) return null;
  const gone = goneFor(account);
  if (person.keep !== 'plan') return gone;
  const { settings, accounts } = records.view();
  const has = (list: readonly Account[]) => list.some(({ id }) => id === account.id);

  // The others of this work can still have their reason, so it is not passed over as a whole.
  if (
    because === 'plan' &&
    person.qualifies &&
    !has(smallerPlan(person, accounts, settings.plans).accounts)
  )
    return { how: 'stop', refusal: gone.refusal };
  const read = await readRoles(records, discord, person);
  if (read.how !== 'read') return read;
  if (read.now.state === 'no') return null;
  // Two plan roles are neither a yes nor a no.
  if (read.now.state === 'not_known') return gone;
  const { plan } = read.now;
  if (because === 'free_ended')
    return has(notCoveredBy(plan, person.id, accounts, settings.plans)) ? null : gone;
  // They pay. Only the decrease that was seen counts, and only while its plan is the one they have.
  return person.qualifies && plan === person.plan ? null : gone;
}

/**
 * What `lossOf` and `isLeft` want besides the records and do not look at.
 * CONTRACT: both take a whole `Situation`. A narrower type there would make this unnecessary.
 */
const NOTHING_ELSE = (() => {
  const no_file = { ready: false, reason: 'no_file', last_good_at: null } as const;
  const nightly = {
    at: { hour: 0, minute: 0 },
    next_run_at: null,
    running: false,
    last_good_at: null,
    code: null,
  } as const;
  const jellyfin = {
    ...nightly,
    last_made_at: null,
    last_read_at: null,
    attempt: null,
    cleans_up: false,
    left_over: 0,
  };
  return [
    { same_name: [], guesses: [], fits_several: [], rest: [] },
    { history: no_file, known_history: [], items: no_file },
    { helper: false, folder: false, jellyfin, emby_history: nightly, own_copy: null },
  ] as const satisfies readonly [PeopleInput[1], PeopleInput[2], PeopleInput[3]];
})();

/** What automation may turn off for this work now, by our own records, or why nothing any more. */
function lossStillThere(
  records: RecordsRead,
  { person_id, occasion }: Work,
  now: string,
): readonly Account[] | 'changed' | 'left_alone' {
  const view = records.view();
  const { on_since } = view.settings.switches.turn_off;
  if (occasion === null || on_since === null || on_since >= occasion) return 'changed';
  const it = situationOf(worldOf(view, ...NOTHING_ELSE, now), records.person(person_id)!);
  const loss = lossOf(it);
  // `confirmed` is false for `roles_changed`, and as long as a changed Discord server was not read.
  if (!loss?.confirmed || loss.since !== occasion || hasTwoPlans(it)) return 'changed';
  return isLeft(it, 'lost_plan') ? 'left_alone' : loss.accounts;
}

// --- what is written with a result ---------------------------------------------------------------

/**
 * Turning Emby on again ends the wait for the last copy (D), once no Emby account of that work is
 * off any more. As long as one is, the work stays and copies all its pairs (7, "2.7 reviews").
 * `is_on` is the account that this commit finds or makes on.
 */
function endLastCopy(change: RecordsChange, { person_id }: Work, is_on: AccountId): void {
  for (const waiting of change.view().work) {
    if (waiting.kind !== 'end_emby' || waiting.person_id !== person_id || !isLastCopy(waiting))
      continue;
    const emby = waiting.facts.asked.pairs.map((pair): AccountId => pair.emby);
    if (!emby.includes(is_on)) continue;
    if (emby.every((id) => id === is_on || change.account(id)?.is_on))
      endWithCode(change, waiting, {
        state: 'stopped',
        refusal: refuse('stopped_by_owner', { copy: null }),
      });
  }
}

type SwitchStep = StepOf<'turn_on'> | StepOf<'turn_off'>;

/** Our own request switched this account: the account and its line in the history. */
function saveSwitched(change: RecordsChange, key: StepKey, at: string): void {
  const work = change.work(key.work_id)!;
  const step = change
    .steps(work.id)
    .find((each): each is SwitchStep => each.n === key.n && each.attempt === key.attempt)!;
  const asked = askedOf(work, step.facts.item);
  const account: Account | null = asked && change.account(asked.id);
  if (!asked || !account) return;
  const { person_id } = work;
  const facts = { server: account.server, account: account.name };
  if (asked.because === null) {
    change.setAccountOn(account.id, { is_on: true, off_by: null, off_at: null });
    change.addHistory({ person_id, code: 'account_turned_on', facts });
  } else {
    const off_by = asked.because === 'owner' ? 'owner' : 'plan';
    // DECISION: an account that is somebody else's by now is off without a reason of ours.
    const theirs = account.person_id === person_id ? off_by : null;
    change.setAccountOn(account.id, { is_on: false, off_by: theirs, off_at: at });
    change.addHistory({ person_id, code: 'account_turned_off', facts: { ...facts, off_by } });
  }
}

// --- the work and its steps ----------------------------------------------------------------------

export function accessRules({ gate, discord, read, ...options }: AccessOptions): AccessRules {
  const now = () => new Date((options.now ?? Date.now)()).toISOString();

  /** What came of one request. `already`: it did not go out, and nothing is said about who did it. */
  function endedAs<A extends SwitchAction>(
    action: A,
    facts: SwitchFacts,
    outcome:
      | Exclude<AccountOutcome, { state: 'not_sent' }>
      | Settled<AccountOutcome>
      | { readonly state: 'already'; readonly target: Target },
  ): Ended<A> {
    const came = outcome.state === 'done' ? { ...outcome, value: facts } : outcome;
    return {
      how: 'ended',
      outcome: came as Ended<A>['outcome'],
      write(change, key) {
        if (outcome.state === 'done') {
          // "Check" can settle a request that the owner had left, after newer work was done. Such a
          // result says nothing about the account, and is not told.
          if (isOvertaken(change, key)) return;
          saveSwitched(change, key, now());
        }
        if (outcome.state === 'done' || outcome.state === 'already')
          isOnNow(change, key, action, facts.item);
      },
    };
  }

  function isOnNow(change: RecordsChange, key: StepKey, action: SwitchAction, item: number) {
    const work = change.work(key.work_id)!;
    const asked = askedOf(work, item);
    if (action === 'turn_on' && asked) endLastCopy(change, work, asked.id);
  }

  const rulesOf = <A extends SwitchAction>(action: A): StepRules<A> => ({
    lane: 'other',
    // With Emby down, the Jellyfin account goes off at once.
    independent: true,
    first_facts: (item): SwitchFacts => ({ item, planned: null, is_on: null }),

    relies_on(records, work, item) {
      const { settings, accounts, readings } = records.view();
      const asked = askedOf(work, item);
      const account: Account | null = asked && records.account(asked.id);
      return {
        work: work.facts.asked,
        account: account && {
          ...targetOf(account),
          person_id: account.person_id,
          slot: account.slot,
          is_protected: isProtected(account, settings),
          is_missing: account.missing_since !== null,
        },
        connected: account && settings[account.server].connected,
        person: records.person(work.person_id),
        slots: accounts
          .filter(({ person_id }) => person_id === work.person_id)
          .map(({ id, slot }) => ({ id, slot })),
        plans: settings.plans,
        discord: settings.discord,
        baseline_at: readings.discord?.baseline_at,
        discord_code: readings.discord?.code,
      };
    },

    async check({ records, work, item }) {
      let account = accountToSwitch(records, work, item);
      if ('how' in account) return account;
      const no_reading = whyNotByReading(records, work, account);
      if (no_reading) return no_reading;
      if (account.server === 'emby') {
        // Its list is read only once an hour, so what we know can be old (F).
        const list = await read('emby');
        if (!list.ok) return halt(list.refusal, 'emby');
        account = accountToSwitch(records, work, item);
        if ('how' in account) return account;
      }
      const named = account;
      const { server } = named;
      const target = targetOf(named);
      const planned = await gate.planSwitch(target, action === 'turn_on');
      if (!planned.ok) return halt(aboutAccount(planned.refusal, named), server);
      if ('already' in planned.value)
        return {
          how: 'nothing_to_send',
          write(change, key) {
            // Nothing about the account: it was not this app, so `off_by` stays (D).
            change.settleStep<SwitchAction>(key, { state: 'already', target });
            isOnNow(change, key, action, item);
          },
        };
      const { before, after } = planned.value;
      // Last, because it changes most often.
      const person = records.person(work.person_id)!;
      const why_not =
        action === 'turn_on'
          ? await whyNotOn(records, discord, person, named)
          : await whyNotOff(records, discord, work, person, named);
      if (why_not) return why_not;
      const facts: SwitchFacts = { item, planned: { before, after }, is_on: null };
      return {
        how: 'send',
        target,
        facts,
        login: null as never,
        async send(step) {
          const outcome = await gate.switchAccount(step, { before, after });
          if (outcome.state !== 'not_sent') return endedAs(action, facts, outcome);
          const refusal: Refusal<WorkCode> = aboutAccount(outcome.refusal, named);
          return { how: 'not_sent', because: outcome, then: halt(refusal, server) };
        },
      };
    },

    async settle(step) {
      const { target, facts, sent_at } = step as SwitchStep & { readonly state: 'unknown' };
      const { item, planned } = facts;
      const outcome: Settled<AccountOutcome> =
        planned === null
          ? { state: 'unknown', refusal: refuse('result_unknown') }
          : await gate.settleSwitch(target, planned, sent_at);
      return endedAs(action, { item, planned, is_on: null }, outcome);
    },
  });

  return {
    plans: {
      turn_on: {
        steps: ({ facts }, records) =>
          inOrder(facts.asked.accounts, records).map(({ n, item }) => ({
            n,
            action: 'turn_on',
            item,
          })),
        // Turning on is never automatic (F).
        reason_gone: () => null,
        may_try_again: () => true,
      },
      turn_off: {
        steps: ({ facts }, records) =>
          inOrder(facts.asked.accounts, records).map(({ n, item }) => ({
            n,
            action: 'turn_off',
            item,
          })),
        reason_gone(work, records, { item }) {
          const loss = lossStillThere(records, work, now());
          const { accounts: asked } = work.facts.asked;
          if (loss === 'left_alone')
            return { how: 'stop', refusal: refuse('left_alone'), passed: 'left_alone' };
          const account: Account | null = records.account(asked[item]!);
          const refusal = changedAccount(account);
          if (loss === 'changed') return { how: 'stop', refusal, passed: 'changed' };
          if (loss.some(({ id }) => id === asked[item])) return null;
          // Not among them, because this app leaves it alone: the owner is told which one it is.
          const why_not = accountToSwitch(records, work, item);
          if ('how' in why_not && why_not.refusal.code !== 'changed') return why_not;
          // The decrease no longer claims it. In this pass the others still go off, as far as their
          // server answers. A step that stopped ends the work, so those that would have to wait stay
          // on until "Try again". If there is none left, the reason for the whole work is gone.
          return loss.some(({ id }) => asked.includes(id))
            ? { how: 'stop', refusal }
            : { how: 'stop', refusal, passed: 'changed' };
        },
        may_try_again: () => true,
      },
    },
    rules: { turn_on: rulesOf('turn_on'), turn_off: rulesOf('turn_off') },
  };
}
