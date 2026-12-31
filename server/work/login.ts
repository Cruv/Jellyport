/**
 * The login of a new account (C, D, G of docs/rewrite/design/04-architecture.md): sent once by
 * private message, shown to the owner as often as he asks, and kept until Discord confirmed the
 * message or the owner says that they have it.
 *
 * Showing and deleting are two functions, and neither calls the other.
 */
import type {
  AccountOn,
  Delivery,
  Discord,
  MediaGate,
  Login,
  MessageTarget,
  NotSentCode,
  Records,
  RecordsRead,
  Result,
  Sent,
  StepRef,
  Target,
  Work,
} from '../contracts.js';
import type { AccountId, LoginShown, PersonId, Refusal } from '../http/answers.js';
import { accountFact, mayBeMessaged, whoQualifies } from '../people/facts.js';
import { refuse } from '../refuse.js';
import {
  halt,
  readFailed,
  type Ended,
  type Halt,
  type NothingToSend,
  type StepRules,
  type WorkPlan,
} from './engine.js';
import {
  aboutAccount,
  changedAccount,
  hasMessages,
  linksOf,
  madeAccount,
  slotsNow,
} from './make.js';

export interface LoginOptions {
  readonly gate: Pick<MediaGate, 'account'>;
  readonly discord: Pick<Discord, 'readMember' | 'sendLogin'>;
}

export interface LoginRules {
  readonly plan: WorkPlan<'send_login'>;
  readonly send_login: StepRules<'send_login'>;
}

const lineOf = ({ name }: Target<'jellyfin'>) => ({ server: 'jellyfin', account: name }) as const;

/** The account whose login a step sends, as it must still be. */
function accountOf(records: RecordsRead, work: Work, item: number) {
  if (work.kind !== 'send_login') return madeAccount(records, work, item);
  const account = records.account(work.facts.asked.account);
  if (!account) return null;
  const { server, server_id, account_id, name } = account;
  return { account, target: { server, server_id, account_id, name } };
}

/** Nothing is sent, and no later pass sends it: only the owner does (D). */
const withheld = (
  target: MessageTarget,
  refusal: Refusal<NotSentCode>,
  stops?: Refusal<'changed'>,
): NothingToSend => ({
  how: 'nothing_to_send',
  write(change, key) {
    change.refuseMessage<'send_login'>(key, target, refusal);
    change.addHistory({
      person_id: target.person_id,
      code: 'login_not_sent',
      facts: { ...lineOf(target.account), state: 'not_done', code: refusal.code },
    });
  },
  ...(stops ? { stops } : {}),
});

/**
 * There is nothing to send, and nothing went wrong, so no history line says that a login was not
 * sent. DECISION: the step needs a code, and `changed` is the one that fits: the login it was for
 * is gone. The work goes on.
 */
const alreadyReceived = (target: MessageTarget, account: AccountOn<'jellyfin'>): NothingToSend => ({
  how: 'nothing_to_send',
  write: (change, key) => change.refuseMessage<'send_login'>(key, target, changedAccount(account)),
});

/** A message never stops the work, so a read that failed for an hour ends only the message (D). */
function messageHalt(target: MessageTarget, refusal: Refusal<NotSentCode>): Halt | NothingToSend {
  const give_up = withheld(target, refusal);
  if (!readFailed(refusal)) return give_up;
  const halted = halt(refusal, 'discord');
  return halted.how === 'wait' ? { ...halted, give_up } : halted;
}

export function loginRules({ gate, discord }: LoginOptions): LoginRules {
  function ended(
    step: StepRef<'send_login'>,
    item: number,
    account: AccountId<'jellyfin'>,
    outcome: Sent<Delivery>,
  ): Ended<'send_login'> {
    const line = lineOf(step.target.account);
    const { person_id } = step.target;
    if (outcome.state === 'done') {
      const { message_id } = outcome.value;
      return {
        how: 'ended',
        outcome: { state: 'done', value: { item, message_id } },
        write(change) {
          change.deleteLogin(account, { how: 'delivered', step, message_id });
          change.addHistory({ person_id, code: 'login_sent', facts: line });
        },
      };
    }
    return {
      how: 'ended',
      outcome,
      write(change) {
        change.setLoginState(account, outcome.state === 'refused' ? 'refused' : 'unknown');
        const facts =
          outcome.state === 'refused'
            ? ({ ...line, state: 'refused', code: outcome.refusal.code } as const)
            : ({ ...line, state: 'unknown', code: outcome.refusal.code } as const);
        change.addHistory({ person_id, code: 'login_not_sent', facts });
      },
    };
  }

  const send_login: StepRules<'send_login'> = {
    lane: 'other',
    first_facts: (item) => ({ item, message_id: null }),
    relies_on: (records, work) => ({
      jellyfin: records.setting('jellyfin'),
      discord: records.setting('discord'),
      plans: records.setting('plans'),
      person: records.person(work.person_id),
      links: linksOf(records, work),
      logins: records.view().logins,
    }),

    async check({ records, work, item }) {
      const person = records.person(work.person_id)!;
      const found = accountOf(records, work, item);
      if (!found) return { how: 'stop', refusal: changedAccount(null) };
      const { account } = found;
      if (person.discord_id === null) return { how: 'stop', refusal: refuse('not_a_member') };
      const target: MessageTarget = {
        person_id: person.id,
        discord_id: person.discord_id,
        account: found.target,
      };
      const not = (refusal: Refusal<NotSentCode>) => messageHalt(target, refusal);
      /** Not about delivery: it is no longer the account that this login belongs to (D). */
      const changed = () => withheld(target, changedAccount(account), changedAccount(account));

      const login = records.login(account.id);
      if (account.person_id !== person.id || account.name !== target.account.name) return changed();
      if (login && login.name !== account.name) return changed();
      // What the owner asked to be sent is not there any more.
      if (!login && work.kind === 'send_login') return changed();
      if (account.set_up_at === null)
        return not(refuse('not_set_up', { account: accountFact(account) }));
      if (!hasMessages(records, person))
        return not(refuse('not_connected', { service: 'discord' }));

      const read = await gate.account(target.account);
      if (!read.ok) {
        const { code } = read.refusal;
        if (code === 'account_missing' || code === 'changed') return changed();
        return not(aboutAccount(read.refusal, account));
      }
      // It is still that account, and the owner said that they have its login.
      if (!login) return alreadyReceived(target, account);
      // DECISION: D names only the name, the ID and the person. A login of an account that is off, or
      // that became an administrator or the template, is not sent either, and the work goes on.
      if (read.value.protected)
        return not(refuse('protected_account', { account: accountFact(account) }));
      if (!read.value.is_on)
        return not(refuse('jellyfin_not_ready', { pair: null, reason: 'jellyfin_off' }));

      // The last look is at the person: their roles are what changes most often.
      const reading = await discord.readMember(person.discord_id);
      if (reading.state === 'not_known') return not(reading.refusal);
      if (reading.state !== 'member') return not(refuse('not_a_member'));
      const plans = records.setting('plans');
      const { roles } = reading.member;
      const as_read = { ...person, in_server: true, roles };
      const may = mayBeMessaged(as_read, plans, records.setting('discord'));
      const qualifying = whoQualifies(as_read, plans);
      const plan = qualifying.state === 'yes' ? qualifying.plan : null;
      const { covered, allowed } = slotsNow(records, person, plan);
      if (account.slot === null) return changed();
      if (!may.may || !covered.includes(account.slot)) {
        const facts = { slot: account.slot, allowed, account: accountFact(account) };
        return not(refuse('not_allowed_on', facts));
      }

      const { state } = records.view().logins.find(({ account_id }) => account_id === account.id)!;
      const { public_url } = records.setting('jellyfin');
      return {
        how: 'send',
        target,
        facts: { item, message_id: null },
        login: null,
        mark: (change) => change.setLoginState(account.id, 'sending'),
        unmark: (change) => change.setLoginState(account.id, state),
        async send(step) {
          const outcome = await discord.sendLogin(step, login, public_url);
          return outcome.state === 'not_sent'
            ? { how: 'not_sent', because: outcome, then: not(outcome.refusal) }
            : ended(step, item, account.id, outcome);
        },
      };
    },

    give_up({ records, work, item }, refusal) {
      const { discord_id } = records.person(work.person_id)!;
      const found = accountOf(records, work, item);
      if (!found || discord_id === null) return null;
      return withheld({ person_id: work.person_id, discord_id, account: found.target }, refusal);
    },

    // No `settle`: nobody can read whether a message arrived (D).

    lost(change, { work_id, target }) {
      if (!target) return;
      const { server_id, account_id } = target.account;
      const account = change
        .view()
        .accounts.find((each) => each.server_id === server_id && each.account_id === account_id);
      if (account?.server === 'jellyfin' && change.login(account.id))
        change.setLoginState(account.id, 'unknown');
      const facts = {
        ...lineOf(target.account),
        state: 'unknown',
        code: 'result_unknown',
      } as const;
      const { person_id } = change.work(work_id)!;
      change.addHistory({ person_id, code: 'login_not_sent', facts });
    },
  };

  /** The owner sends a kept login (E). */
  const plan: WorkPlan<'send_login'> = {
    steps: () => [{ n: 1, action: 'send_login', item: 0 }],
    reason_gone: () => null, // Automation never makes this work.
    may_try_again: () => true,
  };
  return { plan, send_login };
}

// --- the owner's two other answers ---------------------------------------------------------------

type KeptCode = 'not_linked' | 'not_set_up' | 'changed';
type Kept = Result<{ readonly account: AccountOn<'jellyfin'>; readonly login: Login }, KeptCode>;

/** The kept login of an account of this person, if it may be used at all (C, E). */
function keptLogin(records: RecordsRead, person: PersonId, id: AccountId<'jellyfin'>): Kept {
  const account = records.account(id);
  if (!account || account.person_id !== person)
    return {
      ok: false,
      refusal: refuse('not_linked', { account: account && accountFact(account) }),
    };
  if (account.set_up_at === null)
    return { ok: false, refusal: refuse('not_set_up', { account: accountFact(account) }) };
  const login = records.login(id);
  return login
    ? { ok: true, value: { account, login } }
    : { ok: false, refusal: changedAccount(account) };
}

/**
 * Shows a kept login (E). It stays kept, however often it is shown. DECISION: the name is the one
 * the account has now, because somebody can have renamed it since it was made.
 */
export function showLogin(
  records: Records,
  person: PersonId,
  account: AccountId<'jellyfin'>,
): Result<LoginShown, KeptCode> {
  const kept = keptLogin(records, person, account);
  if (!kept.ok) return kept;
  const { name } = kept.value.account;
  const facts = { server: 'jellyfin', account: name } as const;
  records.change((change) => change.addHistory({ person_id: person, code: 'login_shown', facts }));
  return {
    ok: true,
    value: {
      name,
      password: kept.value.login.password,
      public_url: records.setting('jellyfin').public_url,
      still_kept: true,
    },
  };
}

/** The owner says that they have it (E). `busy` while open work may still send it. */
export function loginReceived(
  records: Records,
  person: PersonId,
  account: AccountId<'jellyfin'>,
): Result<void, KeptCode | 'busy'> {
  const kept = keptLogin(records, person, account);
  if (!kept.ok) return kept;
  const open = records
    .view()
    .work.find(
      ({ person_id, state, kind }) =>
        person_id === person &&
        ['waiting', 'running', 'checking'].includes(state) &&
        ['make', 'move', 'send_login'].includes(kind),
    );
  if (open) return { ok: false, refusal: refuse('busy', { work_id: open.id }) };
  const facts = { server: 'jellyfin', account: kept.value.account.name } as const;
  records.change((change) => {
    change.deleteLogin(account, { how: 'received' });
    change.addHistory({ person_id: person, code: 'login_received', facts });
  });
  return { ok: true, value: undefined };
}
