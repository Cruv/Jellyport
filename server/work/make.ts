/**
 * Making Jellyfin accounts (D, F of docs/rewrite/design/04-architecture.md): the work `make`, and
 * the two steps `make_account` and `apply_template`, which a move uses too. For each account in
 * turn: make it, give it the template, send its login (`login.ts`).
 *
 * Who may have an account, and under which name, is read again directly before each one is made.
 * The saved plan is never enough for that.
 */
import { isDeepStrictEqual } from 'node:util';
import type {
  Account,
  AccountOutcome,
  AccountOn,
  Discord,
  MakeOutcome,
  MediaGate,
  NotSentCode,
  Person,
  RecordsRead,
  RunReading,
  Sent,
  Step,
  StepFacts,
  StepKey,
  StepOf,
  Target,
  Work,
  WorkOf,
} from '../contracts.js';
import { generatePassword } from '../credentials.js';
import type {
  MediaServer,
  NewAccount,
  PlainText,
  PlanId,
  Refusal,
  Secret,
  Slot,
  Time,
} from '../http/answers.js';
import { nameKey } from '../identity.js';
import { accountFact, mayBeMessaged, slotsCovered, whoQualifies } from '../people/facts.js';
import { refuse } from '../refuse.js';
import { halt, type Ended, type Halt, type StepRules, type WorkPlan } from './engine.js';

export interface MakeOptions {
  readonly gate: Pick<
    MediaGate,
    | 'account'
    | 'accounts'
    | 'nameFree'
    | 'makeAccount'
    | 'settleMake'
    | 'planTemplate'
    | 'applyTemplate'
    | 'settleTemplate'
  >;
  readonly discord: Pick<Discord, 'readMember'>;
  /** From `server/readings.ts` (2.1): a fresh reading of one server, saved. */
  readonly read: RunReading;
  /** How many accounts in "Whose account?" are unanswered now (2.3, handed over by 3.2). */
  readonly unanswered: () => number;
  /** For tests. */
  readonly now?: () => number;
}

// --- what was asked for --------------------------------------------------------------------------

export interface AccountToMake extends NewAccount {
  /** Its place in the list that was asked for. */
  readonly item: number;
}

/** The new accounts that a make or a move asks for (D). */
export function accountsToMake(work: Work): readonly AccountToMake[] {
  if (work.kind === 'make')
    return work.facts.asked.accounts.map((account, item) => ({ ...account, item }));
  if (work.kind === 'move')
    return work.facts.asked.pairs.flatMap(({ jellyfin }, item) =>
      typeof jellyfin === 'object' ? [{ ...jellyfin, item }] : [],
    );
  return [];
}

/** The make of this item that is done, if it is. */
const madeStep = (steps: readonly Step[], item: number) =>
  steps.find(
    (step): step is StepOf<'make_account'> & { readonly state: 'done' } =>
      step.action === 'make_account' && step.state === 'done' && step.facts.item === item,
  );

/** Whether somebody can be sent a message at all (D, G). Without that there is no message step. */
export function hasMessages(records: RecordsRead, person: Person): boolean {
  const may = mayBeMessaged(person, records.setting('plans'), records.setting('discord'));
  return may.may || (may.why !== 'not_in_discord' && may.why !== 'discord_off');
}

/**
 * What is typed for accounts that are not made yet, put in the place of what was asked. Null if a
 * name is for a slot that was not asked for, or whose account is there already.
 */
export function renamed(
  accounts: readonly AccountToMake[],
  names: readonly NewAccount[],
  steps: readonly Step[],
): readonly AccountToMake[] | null {
  const open = accounts.filter(({ item }) => !madeStep(steps, item));
  const slots = new Set(names.map(({ slot }) => slot));
  if (!names.length || slots.size !== names.length) return null;
  if (names.some(({ slot }) => !open.some((account) => account.slot === slot))) return null;
  return accounts.map((account) => ({
    ...account,
    typed_name: names.find(({ slot }) => slot === account.slot)?.typed_name ?? account.typed_name,
  }));
}

/** `name`, `name_2` and `name_3` (D). Never shortened: the gate refuses a name that is too long. */
const nameForSlot = (name: PlainText, slot: Slot): PlainText =>
  slot === 1 ? name : `${name}_${slot}`;

// --- the account that was made -------------------------------------------------------------------

/**
 * The account that this work made for one item, as it was made. Only the make says which one that
 * is: it is never looked for by its name or by a kept login, because later work can have made
 * another one with the same name. Null if there is none, or the make does not say.
 */
export function madeAccount(
  records: RecordsRead,
  work: Work,
  item: number,
): { readonly target: Target<'jellyfin'>; readonly account: AccountOn<'jellyfin'> } | null {
  const step = madeStep(records.steps(work.id), item);
  if (!step || step.facts.made === null) return null;
  const { server_id, name } = step.target;
  const account_id = step.facts.made;
  const account = records
    .view()
    .accounts.find(
      (each): each is AccountOn<'jellyfin'> =>
        each.server === 'jellyfin' &&
        each.server_id === server_id &&
        each.account_id === account_id,
    );
  return account ? { target: { server: 'jellyfin', server_id, account_id, name }, account } : null;
}

/** `changed` with the account as we have it now. */
export const changedAccount = (account: Account | null) =>
  refuse('changed', {
    seen: null,
    account: account && accountFact(account),
    is_on: null,
  });

/** The gate does not know our IDs, so its refusals about an account name none. */
export function aboutAccount(
  refusal: Refusal<NotSentCode>,
  account: AccountOn<'jellyfin'>,
): Refusal<NotSentCode> {
  if (refusal.code === 'changed') return changedAccount(account);
  if (refusal.code === 'account_missing')
    return refuse('account_missing', { account: accountFact(account) });
  if (refusal.code === 'protected_account')
    return refuse('protected_account', { account: accountFact(account) });
  return refusal;
}

/** What a check relies on about somebody's accounts, whatever a reading adds to them. */
export const linksOf = (records: RecordsRead, work: Work) =>
  records
    .view()
    .accounts.filter(({ person_id }) => person_id === work.person_id)
    .map(({ id, name, slot, set_up_at }) => ({ id, name, slot, set_up_at }));

// --- who may have one ----------------------------------------------------------------------------

/** Somebody as just read. `plan` is null for somebody who does not qualify now. */
interface Subject {
  readonly how: 'known';
  /** The present Discord username, or the name of somebody who is not in Discord. */
  readonly name: PlainText;
  readonly plan: PlanId | null;
}

/**
 * Reads somebody again (F, G). Only a member with exactly one plan role and every required role, or
 * somebody with free access, may have anything.
 *
 * DECISION: with free access an account can also be made while Discord is off, and for somebody who
 * left the server. Its name is then the last username that was read, and its login stays `held`. For
 * anybody else a member that was not read means that nothing is made.
 */
async function readSubject(
  records: RecordsRead,
  discord: Pick<Discord, 'readMember'>,
  person: Person,
): Promise<Subject | Halt> {
  const free = person.keep === 'free';
  const as_saved: Subject = { how: 'known', name: person.name, plan: null };
  if (person.discord_id === null) return as_saved;
  if (!hasMessages(records, person))
    return free
      ? as_saved
      : { how: 'stop', refusal: refuse('not_connected', { service: 'discord' }) };
  const read = await discord.readMember(person.discord_id);
  if (read.state === 'not_known') return halt(read.refusal, 'discord');
  if (read.state === 'not_a_member' && free) return as_saved;
  if (read.state !== 'member')
    return { how: 'stop', refusal: refuse('not_a_member'), passed: 'changed' };
  const { name, roles } = read.member;
  const qualifying = whoQualifies({ in_server: true, roles }, records.setting('plans'));
  return { how: 'known', name, plan: qualifying.state === 'yes' ? qualifying.plan : null };
}

/** Which slots somebody may use, with the plan that was just read (F). */
export const slotsNow = (records: RecordsRead, person: Person, plan: PlanId | null) =>
  slotsCovered(
    { id: person.id, keep: person.keep, qualifies: plan !== null, plan },
    records.view().accounts,
    records.setting('plans'),
  );

// --- the work and its steps ----------------------------------------------------------------------

export interface MakeRules {
  readonly plan: WorkPlan<'make'>;
  readonly make_account: StepRules<'make_account'>;
  readonly apply_template: StepRules<'apply_template'>;
  /** Every plan with a `make_account` needs it, or a late account stops the work each time. */
  readonly tried_again: (work: Work) => void;
}

export function makeRules(options: MakeOptions): MakeRules {
  const { gate, discord } = options;
  const now = options.now ?? Date.now;
  /**
   * Late accounts that the owner was told of before he tried again. DECISION: the records have no
   * place for this, so it is not saved. After a restart such an account can be told once more, and
   * never less than once.
   */
  const seen = new Map<Work['id'], Set<string>>();
  function tried_again({ id, facts: { stopped } }: Work): void {
    if (stopped?.code !== 'name_appeared') return;
    seen.set(id, (seen.get(id) ?? new Set()).add(nameKey(stopped.facts.name)));
  }

  const plan: WorkPlan<'make'> = {
    steps: (work, records) => {
      const person = records.person(work.person_id)!;
      return accountsToMake(work).flatMap(({ item }) => [
        { n: item * 3 + 1, action: 'make_account', item },
        { n: item * 3 + 2, action: 'apply_template', item },
        // Without Discord the login stays `held` (D).
        ...(hasMessages(records, person)
          ? [{ n: item * 3 + 3, action: 'send_login', item } as const]
          : []),
      ]);
    },

    /**
     * Whether automation's reason still holds (F, "Make accounts"). An account that is there gets its
     * template and its login all the same: without them it would stay wide open.
     */
    reason_gone(work, records, { action }) {
      if (action !== 'make_account') return null;
      const { settings, accounts, answers } = records.view();
      const person = records.person(work.person_id)!;
      const gone = { how: 'stop', refusal: changedAccount(null), passed: 'changed' } as const;
      const { on_since } = settings.switches.make;
      const { occasion } = work;
      if (on_since === null || occasion === null || on_since >= occasion) return gone;
      if (person.qualifies_changed_at !== occasion) return gone;
      // From here on it is about somebody who has nothing yet.
      if (records.steps(work.id).some(({ state }) => state === 'done')) return null;
      if (accounts.some(({ person_id }) => person_id === person.id)) return gone;
      const { allowed } = slotsCovered(person, accounts, settings.plans);
      const left = answers.some(
        ({ person_id, question, fact }) =>
          person_id === person.id && question === 'accounts_owed' && fact === String(allowed),
      );
      if (left) return { how: 'stop', refusal: refuse('left_alone'), passed: 'left_alone' };
      const unanswered = options.unanswered();
      if (unanswered === 0) return null;
      const refusal = refuse('matching_open', { unanswered });
      return { how: 'stop', refusal, passed: 'matching_open' };
    },

    /** Automation acts only on fresh lists (F). `reason_gone` then looks at what they hold. */
    async check(work, records) {
      if (work.by !== 'automatic') return null;
      const servers: MediaServer[] = ['emby', 'jellyfin'];
      for (const server of servers) {
        if (server === 'emby' && records.setting('emby').state !== 'connected') continue;
        const read = await options.read(server);
        if (!read.ok) return halt(read.refusal, server);
      }
      return null;
    },

    may_try_again: () => true,

    tried_again,

    rename(work, names, steps) {
      const accounts = renamed(accountsToMake(work), names, steps);
      return (
        accounts && { accounts: accounts.map(({ slot, typed_name }) => ({ slot, typed_name })) }
      );
    },
  };

  // --- make_account ------------------------------------------------------------------------------

  /** The first reason why these accounts cannot be made for this person now. */
  function notAllowed(
    records: RecordsRead,
    person: Person,
    subject: Subject,
    wanted: readonly AccountToMake[],
  ): Halt | null {
    const { allowed, covered, room } = slotsNow(records, person, subject.plan);
    for (const { slot } of wanted) {
      const there = records
        .view()
        .accounts.find(
          (account) =>
            account.server === 'jellyfin' &&
            account.person_id === person.id &&
            account.slot === slot,
        );
      if (there) return { how: 'stop', refusal: changedAccount(there), passed: 'changed' };
      // An Emby account can already be in the slot.
      if (!covered.includes(slot) && !room.includes(slot)) {
        const refusal = refuse('not_allowed_on', { slot, allowed, account: null });
        return { how: 'stop', refusal, passed: 'changed' };
      }
    }
    return null;
  }

  async function templateIsUsable(records: RecordsRead): Promise<Halt | null> {
    const { template_id } = records.setting('jellyfin');
    if (template_id === null) return { how: 'stop', refusal: refuse('no_template') };
    const list = await gate.accounts('jellyfin');
    if (!list.whole) return halt(list.refusal, 'jellyfin');
    const template = list.accounts.find(({ account_id }) => account_id === template_id);
    return template?.usable_as_template
      ? null
      : { how: 'stop', refusal: refuse('template_unusable') };
  }

  /** A name that is another member's username, or that this work needs twice (D). */
  function nameIsWrong(
    records: RecordsRead,
    person: Person,
    names: readonly { readonly slot: Slot; readonly name: PlainText }[],
  ): Refusal<'name_is_member' | 'name_taken'> | null {
    const members = new Set(
      records
        .view()
        .people.filter(({ id, discord_id, in_server }) => {
          return in_server && discord_id !== null && id !== person.id;
        })
        .map(({ name }) => nameKey(name)),
    );
    const own = new Set<string>();
    for (const { slot, name } of names) {
      const key = nameKey(name);
      if (members.has(key)) return refuse('name_is_member', { slot, name });
      if (own.has(key)) return refuse('name_taken', { slot, name, server: 'jellyfin' });
      own.add(key);
    }
    return null;
  }

  /** What earlier attempts for this account were sent with. After a clear no nothing can land. */
  const sentFor = (steps: readonly Step[], item: number) =>
    steps.flatMap((step) =>
      step.action === 'make_account' &&
      step.facts.item === item &&
      step.sent_at !== null &&
      step.state !== 'refused'
        ? [step]
        : [],
    );

  /**
   * An account that is there now under a name that we sent a make with: that request can have landed
   * late, so the account can be ours, and open. The owner is told so and looks at it, whatever the
   * name is that is wanted now, and before anything is said about another name (D).
   */
  async function lateAccount(
    work: Work,
    steps: readonly Step[],
    item: number,
  ): Promise<Halt | null> {
    const names = sentFor(steps, item)
      // The proof already said that this one is not ours, and the work stopped with that.
      .filter(({ code }) => code !== 'name_appeared')
      .map(({ target }) => target);
    if (!names.length) return null;
    const list = await gate.accounts('jellyfin');
    if (!list.whole) return halt(list.refusal, 'jellyfin');
    const made = new Set(
      steps.map((step) => (step.action === 'make_account' ? step.facts.made : null)),
    );
    const there = new Set(
      list.accounts
        .filter(({ account_id }) => !made.has(account_id))
        .map(({ name }) => nameKey(name)),
    );
    // Once that account is gone, another one with its name is one that nobody was told of.
    const told = seen.get(work.id) ?? new Set<string>();
    for (const name of told) if (!there.has(name)) told.delete(name);
    const late = names.find(({ name }) => there.has(nameKey(name)) && !told.has(nameKey(name)));
    if (!late) return null;
    const { slot, name } = late;
    return { how: 'stop', refusal: refuse('name_appeared', { slot, name }) };
  }

  /**
   * The same for the name that is wanted now, which cannot be used while that account is there.
   * DECISION: so it stays `name_appeared`, also when the owner tries again without another name.
   */
  function appeared(
    steps: readonly Step[],
    item: number,
    refusal: Refusal<NotSentCode>,
  ): Refusal<NotSentCode | 'name_appeared'> {
    if (refusal.code !== 'name_taken' || refusal.facts.server !== 'jellyfin') return refusal;
    const { slot, name } = refusal.facts;
    const was_sent = sentFor(steps, item).some(
      ({ target }) => nameKey(target.name) === nameKey(name),
    );
    return was_sent ? refuse('name_appeared', { slot, name }) : refusal;
  }

  /** A new attempt uses the same password, so that an earlier request can still be proved ours. */
  function passwordFor(records: RecordsRead, key: StepKey): Secret {
    for (const { n, attempt } of records.steps(key.work_id)) {
      const earlier = n === key.n ? records.stepLogin({ ...key, attempt }) : null;
      if (earlier) return earlier.password;
    }
    // The one place where a generated password becomes a secret (section 5).
    return generatePassword() as Secret;
  }

  function madeOrNot(
    work_id: Work['id'],
    item: number,
    outcome: Sent<MakeOutcome>,
    absent_at: Time | null,
  ): Ended<'make_account'> {
    if (outcome.state !== 'done')
      return {
        how: 'ended',
        outcome,
        write: (change, key) =>
          change.saveStepFacts<'make_account'>(key, { item, absent_at, made: null }),
      };
    const made = outcome.value;
    return {
      how: 'ended',
      // Which account it is, for the later steps of this work. Nothing else says so (D).
      outcome: { state: 'done', value: { item, absent_at: null, made: made.account_id } },
      // The account, its login and the end of the step are one commit (D).
      write(change, key) {
        const id = change.adoptMadeAccount(key, made);
        const { slot } = change.account(id)!;
        const { person_id } = change.work(work_id)!;
        const facts = { server: made.server, account: made.name, slot: slot! };
        change.addHistory({ person_id, code: 'account_made', facts });
      },
    };
  }

  const make_account: StepRules<'make_account'> = {
    lane: 'other',
    first_facts: (item) => ({ item, absent_at: null, made: null }),
    relies_on: (records, work) => {
      const { people } = records.view();
      return {
        connections: records.connections(),
        template: records.setting('jellyfin').template_id,
        plans: records.setting('plans'),
        person: records.person(work.person_id),
        members: people.filter(({ in_server }) => in_server).map(({ name }) => name),
        links: linksOf(records, work),
      };
    },

    async check({ records, work, key, item }) {
      const person = records.person(work.person_id)!;
      const steps = records.steps(work.id);
      // Every account that is still to come, so that a name that is taken stops the work now and
      // not after the first account (D).
      const wanted = accountsToMake(work).filter((account) => !madeStep(steps, account.item));
      const subject = await readSubject(records, discord, person);
      if (subject.how !== 'known') return subject;
      const refused = notAllowed(records, person, subject, wanted);
      if (refused) return refused;
      const template = await templateIsUsable(records);
      if (template) return template;

      const late = await lateAccount(work, steps, item);
      if (late) return late;

      const names = wanted.map(({ slot, typed_name, item }) => {
        return { slot, item, name: typed_name ?? nameForSlot(subject.name, slot) };
      });
      const wrong = nameIsWrong(records, person, names);
      if (wrong) return { how: 'stop', refusal: wrong };
      const emby_too = work.by === 'automatic' && records.setting('emby').state === 'connected';
      for (const other of names.filter((each) => each.item !== item)) {
        const free = await gate.nameFree(other.slot, other.name, emby_too);
        if (!free.ok) return halt(free.refusal, 'jellyfin');
      }
      const { slot, name } = names.find((own) => own.item === item)!;
      const free = await gate.nameFree(slot, name, emby_too);
      if (!free.ok) return halt(appeared(steps, item, free.refusal), 'jellyfin');

      // The lists took a while. The last look is at the person.
      const still = await readSubject(records, discord, person);
      if (still.how !== 'known') return still;
      if (!isDeepStrictEqual(still, subject)) return { how: 'look_again' };

      const login = { name, password: passwordFor(records, key) };
      return {
        how: 'send',
        target: { server: 'jellyfin', server_id: free.value.server_id, slot, name },
        facts: { item, absent_at: null, made: null },
        login,
        async send(step) {
          const outcome = await gate.makeAccount(step, free.value, login);
          if (outcome.state !== 'not_sent') return madeOrNot(work.id, item, outcome, null);
          const then = halt(appeared(steps, item, outcome.refusal), 'jellyfin');
          return { how: 'not_sent', because: outcome, then };
        },
      };
    },

    async settle(step, records) {
      const { item, absent_at } = step.facts;
      // After a restart this is all that proves the account is ours. It throws if it cannot be read.
      const login = records.stepLogin(step);
      if (!login) {
        const outcome = { state: 'unknown', refusal: refuse('result_unknown') } as const;
        return { how: 'ended', outcome };
      }
      const settled = await gate.settleMake(step.target, login, step.sent_at, absent_at);
      return madeOrNot(step.work_id, item, settled.outcome, settled.absent_at);
    },
  };

  // --- apply_template ----------------------------------------------------------------------------

  const templateEnded = (
    { item, planned }: StepFacts['apply_template'],
    target: Target<'jellyfin'>,
    outcome: Sent<AccountOutcome>,
  ): Ended<'apply_template'> =>
    outcome.state !== 'done'
      ? { how: 'ended', outcome }
      : {
          how: 'ended',
          outcome: { state: 'done', value: { item, planned } },
          // Until this is set no login is sent or shown (C).
          write(change) {
            const account = change
              .view()
              .accounts.find(
                (each): each is AccountOn<'jellyfin'> =>
                  each.server === 'jellyfin' &&
                  each.server_id === target.server_id &&
                  each.account_id === target.account_id,
              );
            if (!account) throw new Error('The account of this template is not known.');
            change.setAccountSetUp(account.id, new Date(now()).toISOString());
          },
        };

  const apply_template: StepRules<'apply_template'> = {
    lane: 'other',
    first_facts: (item) => ({ item, planned: null }),
    relies_on: (records, work) => ({
      jellyfin: records.setting('jellyfin'),
      links: linksOf(records, work),
    }),

    /** Not whether they still qualify: without the template the account would stay wide open. */
    async check({ records, work, item }) {
      const made = madeAccount(records, work, item);
      if (!made) return { how: 'stop', refusal: changedAccount(null) };
      const { account, target } = made;
      if (account.person_id !== work.person_id || account.name !== target.name)
        return { how: 'stop', refusal: changedAccount(account) };
      // First, because the gate reads more of an account that is gone, and cannot say that it is.
      const there = await gate.account(target);
      if (!there.ok) return halt(aboutAccount(there.refusal, account), 'jellyfin');
      const planned = await gate.planTemplate(target);
      if (!planned.ok) return halt(aboutAccount(planned.refusal, account), 'jellyfin');
      const facts = { item, planned: planned.value };
      return {
        how: 'send',
        target,
        facts,
        login: null,
        async send(step) {
          const outcome = await gate.applyTemplate(step, planned.value);
          if (outcome.state !== 'not_sent') return templateEnded(facts, target, outcome);
          const then = halt(aboutAccount(outcome.refusal, account), 'jellyfin');
          return { how: 'not_sent', because: outcome, then };
        },
      };
    },

    async settle({ facts, target, sent_at }) {
      if (!facts.planned) throw new Error('A template that was sent has its plan.');
      const outcome = await gate.settleTemplate(target, facts.planned, sent_at);
      return templateEnded(facts, target, outcome);
    },
  };

  return { plan, make_account, apply_template, tried_again };
}
