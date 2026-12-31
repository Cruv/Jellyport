/**
 * The owner's taps on one person (decision E of docs/rewrite/design/04-architecture.md). Every tap
 * that needs work saves it and is answered with it, 202; the engine does it and checks everything
 * again (D).
 *
 * The order of the checks is the same everywhere: what was sent; an observe-only start; whether the
 * person exists; whether this very request was answered before; whether the page is out of date;
 * whether other work is open; and whether what is asked for is offered now. A question can go away
 * through time alone, so an old page can pass `seen` and still ask for something that is no longer
 * offered.
 */
import { isDeepStrictEqual } from 'node:util';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Account, NewWork, Work, WorkAsked } from '../../contracts.js';
import { validName } from '../../names.js';
import { accountFact } from '../../people/facts.js';
import { refuse } from '../../refuse.js';
import { loginReceived, showLogin } from '../../work/login.js';
import { pairsFit } from '../../work/move.js';
import {
  KEEP,
  type AccountFact,
  type AccountId,
  type AnswerOf,
  type ByHandFacts,
  type LeavableQuestion,
  type MediaServer,
  type MovePair,
  type Need,
  type NewAccount,
  type NextFacts,
  type Pair,
  type PairFact,
  type PersonId,
  type PlainText,
  type RouteAnswers,
  type RouteBodies,
  type Seen,
  type Slot,
  type WorkFact,
  type WorkKind,
} from '../answers.js';
import type { ByHandCode, NextCode, QuestionCode } from '../codes.js';
import { valueOrRefuse } from '../errors.js';
import {
  accountId,
  either,
  embyAccountId,
  fields,
  jellyfinAccountId,
  list,
  nullable,
  object,
  oneOf,
  pathId,
  personId,
  seen,
  slot,
  text,
  workId,
} from '../input.js';
import {
  askedAbout,
  changed,
  no,
  refuseOld,
  requestId,
  type Asked,
  type Look,
  type RouteParts,
} from './parts.js';
import { personAnswer, workFact, workNow } from './shapes.js';

// --- what is offered now ----------------------------------------------------------------------

/** The question, if it is asked about this person now. */
export const needOf = <C extends QuestionCode>(needs: readonly Need[], code: C) =>
  needs.filter((need): need is Extract<Need, { code: C }> => need.code === code);

/** The question while it has this answer. */
const answered = <C extends QuestionCode>({ offers }: Asked, code: C, answer: AnswerOf<C>) =>
  needOf(offers.needs, code).find(({ answers }) =>
    (answers as readonly unknown[]).includes(answer),
  );
function next<C extends NextCode>({ offers }: Asked, code: C): NextFacts[C] | null {
  return (offers.next.find((one) => one.code === code)?.facts ?? null) as NextFacts[C] | null;
}
function byHand<C extends ByHandCode>({ offers }: Asked, code: C): ByHandFacts[C] | null {
  return (offers.by_hand.find((one) => one.code === code)?.facts ?? null) as ByHandFacts[C] | null;
}

/** Every one that is asked for is offered. */
function refuseUnlessOffered<T>(asked: Asked, wanted: readonly T[], offered: readonly T[]): void {
  if (!wanted.every((one) => offered.includes(one))) no(changed(asked.seen));
}
const idsOf = (accounts: readonly AccountFact[] | undefined) =>
  (accounts ?? []).map((account): AccountId => account.id);

// --- what was sent --------------------------------------------------------------------------------

const MOST_ACCOUNTS = 20;
const newAccount = object({ slot, typed_name: nullable(text(256)) });
const pair = object({ emby: embyAccountId, jellyfin: jellyfinAccountId });
const movePair = object({ emby: embyAccountId, jellyfin: either(jellyfinAccountId, newAccount) });
const makesWork = { seen, request_id: requestId };

function refuseRepeats(values: readonly unknown[]): void {
  if (values.length === 0 || new Set(values).size !== values.length) no(refuse('bad_request'));
}

/** Each slot once, and only names that an account can have. A name is never repeated (E). */
function checkNew(accounts: readonly NewAccount[]): void {
  if (accounts.length > 0) refuseRepeats(accounts.map((account) => account.slot));
  for (const { slot, typed_name } of accounts)
    if (typed_name !== null && !validName(typed_name)) no(refuse('name_not_valid', { slot }));
}

/** Theirs, and on the server that the body says. */
function theirs(look: Look, person: PersonId, id: AccountId, server?: MediaServer): Account {
  const account = look.view.accounts.find((one) => one.id === id);
  if (account && account.person_id === person && (!server || account.server === server))
    return account;
  return no(refuse('not_linked', { account: account ? accountFact(account) : null }));
}

// --- making work ----------------------------------------------------------------------------------

export function refuseObserving({ observe_only }: Pick<RouteParts, 'observe_only'>): void {
  if (observe_only) no(refuse('observe_only'));
}

type NewWorkOf<K extends WorkKind> = K extends WorkKind
  ? { readonly kind: K; readonly asked: WorkAsked[K] }
  : never;
type Wanted = NewWorkOf<WorkKind>;

/** Whether work was made for this very request. Why accounts go off is not said by the browser. */
function isFor(work: Work, wanted: Wanted): boolean {
  if (work.kind === 'turn_off' && wanted.kind === 'turn_off')
    return isDeepStrictEqual(work.facts.asked.accounts, wanted.asked.accounts);
  return work.kind === wanted.kind && isDeepStrictEqual(work.facts.asked, wanted.asked);
}

/** The work of the first request with this ID, or null if there was none (D). */
export function earlierWork(
  { it }: Pick<Asked, 'it'>,
  request_id: PlainText,
  is_same: (work: Work) => boolean,
): Work | null {
  const earlier = it.work.find((work) => work.request_id === request_id);
  if (!earlier) return null;
  return is_same(earlier) ? earlier : no(refuse('different_request', { work_id: earlier.id }));
}

/** Saves the work. The records look once more for a repeat and for open work. */
export function saveWork({ records }: Pick<RouteParts, 'records'>, work: NewWork): Work {
  const created = records.change((change) => change.createWork(work));
  switch (created.how) {
    case 'created':
    case 'same_request':
      return created.work;
    case 'different_request':
      return no(refuse('different_request', { work_id: created.work.id }));
    case 'observe_only':
      return no(refuse('observe_only'));
    default:
      return no(refuse('busy', { work_id: created.work.id }));
  }
}

/**
 * One tap that makes work. `first` is what the body alone says, to know the same request again;
 * `decide` refuses what is not offered, and gives what is saved.
 */
async function makeWork(
  parts: RouteParts,
  reply: FastifyReply,
  person_id: PersonId,
  { seen: sent, request_id }: { readonly seen: Seen; readonly request_id: PlainText },
  first: Wanted,
  decide: (asked: Asked, look: Look) => Wanted | void,
): Promise<WorkFact> {
  refuseObserving(parts);
  const look = await parts.looks.look();
  const asked = askedAbout(look, person_id);
  reply.code(202);
  const earlier = earlierWork(asked, request_id, (work) => isFor(work, first));
  if (earlier) return workFact(look.world, earlier);
  refuseOld(asked, sent);
  if (asked.it.open) no(refuse('busy', { work_id: asked.it.open.id }));
  const wanted = decide(asked, look) ?? first;
  const work = saveWork(parts, { ...wanted, person_id, by: 'owner', request_id } as NewWork);
  parts.engine.run();
  return workNow(look.after(), work.id);
}

// --- copies ---------------------------------------------------------------------------------------

const isNew = (jellyfin: MovePair['jellyfin']): jellyfin is NewAccount =>
  typeof jellyfin === 'object';

/** Whether these pairs are what the page offers now, whichever button it was. */
function copyIsOffered(asked: Asked, pairs: readonly MovePair[]): boolean {
  const same = (one: MovePair, { emby, jellyfin }: Pick<PairFact, 'emby' | 'jellyfin'>) =>
    one.emby === emby.id && one.jellyfin === jellyfin.id;
  const making = next(asked, 'make_jellyfin')?.accounts ?? [];
  const copying = [
    ...(next(asked, 'copy')?.pairs ?? []),
    ...(next(asked, 'copy_again')?.pairs ?? []),
    ...(byHand(asked, 'copy_once_more')?.pairs ?? []),
  ];
  const offered = pairs.every((one) => {
    const { emby, jellyfin } = one;
    return isNew(jellyfin)
      ? making.some((offer) => offer.emby.id === emby && offer.to_make.slot === jellyfin.slot)
      : copying.some((offer) => same(one, offer));
  });
  // The answer `copy` of a question copies exactly the pairs that the question names for it.
  return (
    offered ||
    needOf(asked.offers.needs, 'work_stopped').some(
      ({ answers, facts: { to_copy } }) =>
        answers.includes('copy') &&
        to_copy.length === pairs.length &&
        to_copy.every((offer) => pairs.some((one) => same(one, offer))),
    )
  );
}

function wantedCopy(pairs: readonly MovePair[]): Wanted {
  const existing = pairs.flatMap(({ emby, jellyfin }): Pair[] =>
    isNew(jellyfin) ? [] : [{ emby, jellyfin }],
  );
  return existing.length === pairs.length
    ? { kind: 'copy', asked: { pairs: existing } }
    : { kind: 'move', asked: { pairs } };
}

// --- turning off ----------------------------------------------------------------------------------

/**
 * Which accounts may be turned off now, and who is then said to have done it (F). While `lost_plan`
 * is asked and can be answered with it, it is the plan, and only for the accounts it names. The
 * browser does not say it.
 */
export function mayTurnOff(asked: Asked) {
  const lost = answered(asked, 'lost_plan', 'turn_off');
  return lost
    ? { accounts: idsOf(lost.facts.accounts), because: 'plan' as const }
    : { accounts: idsOf(byHand(asked, 'turn_off')?.accounts), because: 'owner' as const };
}

// --- the routes -----------------------------------------------------------------------------------

type Body<R extends keyof RouteBodies> = RouteBodies[R];
type AnswerTo<R extends keyof RouteAnswers> = Promise<RouteAnswers[R]>;

const LEAVABLE = [
  'qualifies_again',
  'paid_but_off',
  'lost_plan',
  'accounts_owed',
] as const satisfies readonly LeavableQuestion[];
const leaveBody = either(
  object({ seen, question: oneOf(LEAVABLE) }),
  object({ seen, question: oneOf(['work_stopped']), work_id: workId }),
);

export function personActions(app: FastifyInstance, parts: RouteParts): void {
  const { records, looks, links, engine } = parts;
  const about = (params: unknown) => pathId(params, personId);

  app.post(
    '/api/people/:id/make-accounts',
    async ({ params, body }, reply): AnswerTo<'POST /api/people/:id/make-accounts'> => {
      const id = about(params);
      const sent: Body<'POST /api/people/:id/make-accounts'> = fields(body, {
        ...makesWork,
        accounts: list(newAccount, MOST_ACCOUNTS),
      });
      const { accounts } = sent;
      if (accounts.length === 0) no(refuse('bad_request'));
      checkNew(accounts);
      return makeWork(parts, reply, id, sent, { kind: 'make', asked: { accounts } }, (asked) => {
        const offered = [
          ...(answered(asked, 'accounts_owed', 'make_accounts')?.facts.to_make ?? []),
          ...(byHand(asked, 'make_accounts')?.to_make ?? []),
        ];
        refuseUnlessOffered<Slot>(
          asked,
          accounts.map((account) => account.slot),
          offered.map((account) => account.slot),
        );
      });
    },
  );

  app.post(
    '/api/people/:id/move',
    async ({ params, body }, reply): AnswerTo<'POST /api/people/:id/move'> => {
      const id = about(params);
      const sent: Body<'POST /api/people/:id/move'> = fields(body, {
        ...makesWork,
        pairs: list(movePair, MOST_ACCOUNTS),
      });
      const { pairs } = sent;
      if (!pairsFit(pairs)) no(refuse('bad_request'));
      checkNew(pairs.flatMap(({ jellyfin }) => (isNew(jellyfin) ? [jellyfin] : [])));
      return makeWork(parts, reply, id, sent, wantedCopy(pairs), (asked, look) => {
        for (const { emby, jellyfin } of pairs) {
          theirs(look, id, emby, 'emby');
          if (!isNew(jellyfin)) theirs(look, id, jellyfin, 'jellyfin');
        }
        if (!copyIsOffered(asked, pairs)) no(changed(asked.seen));
      });
    },
  );

  app.post(
    '/api/people/:id/end-emby',
    async ({ params, body }, reply): AnswerTo<'POST /api/people/:id/end-emby'> => {
      const id = about(params);
      const sent: Body<'POST /api/people/:id/end-emby'> = fields(body, {
        ...makesWork,
        pairs: list(pair, MOST_ACCOUNTS),
      });
      const { pairs } = sent;
      if (!pairsFit(pairs)) no(refuse('bad_request'));
      const wanted: Wanted = { kind: 'end_emby', asked: { pairs } };
      return makeWork(parts, reply, id, sent, wanted, (asked, look) => {
        const offered = next(asked, 'end_emby')?.pairs ?? [];
        for (const { emby, jellyfin } of pairs) {
          // It must still be on: ending it again writes nothing, and would tell the person twice.
          // The offer names only accounts that are on, so this is a second lock behind it.
          const account = theirs(look, id, emby, 'emby');
          theirs(look, id, jellyfin, 'jellyfin');
          const is_offered = offered.some((o) => o.emby.id === emby && o.jellyfin.id === jellyfin);
          if (!account.is_on || !is_offered) no(changed(asked.seen));
        }
      });
    },
  );

  const accountsBody = { ...makesWork, accounts: list(accountId, MOST_ACCOUNTS) };
  app.post(
    '/api/people/:id/turn-off',
    async ({ params, body }, reply): AnswerTo<'POST /api/people/:id/turn-off'> => {
      const id = about(params);
      const sent: Body<'POST /api/people/:id/turn-off'> = fields(body, accountsBody);
      const { accounts } = sent;
      refuseRepeats(accounts);
      const first: Wanted = { kind: 'turn_off', asked: { accounts, because: 'owner' } };
      return makeWork(parts, reply, id, sent, first, (asked, look) => {
        accounts.forEach((account) => theirs(look, id, account));
        const may = mayTurnOff(asked);
        refuseUnlessOffered(asked, accounts, may.accounts);
        return { kind: 'turn_off', asked: { accounts, because: may.because } };
      });
    },
  );

  app.post(
    '/api/people/:id/turn-on',
    async ({ params, body }, reply): AnswerTo<'POST /api/people/:id/turn-on'> => {
      const id = about(params);
      const sent: Body<'POST /api/people/:id/turn-on'> = fields(body, accountsBody);
      const { accounts } = sent;
      refuseRepeats(accounts);
      const wanted: Wanted = { kind: 'turn_on', asked: { accounts } };
      return makeWork(parts, reply, id, sent, wanted, (asked, look) => {
        accounts.forEach((account) => theirs(look, id, account));
        refuseUnlessOffered(asked, accounts, [
          ...idsOf(answered(asked, 'qualifies_again', 'turn_on')?.facts.accounts),
          ...idsOf(answered(asked, 'paid_but_off', 'turn_on')?.facts.accounts),
          ...idsOf(byHand(asked, 'turn_on')?.accounts),
        ]);
      });
    },
  );

  /** The links look at everything themselves: the request, `seen`, and whether there is work. */
  app.post(
    '/api/people/:id/keep',
    async ({ params, body }, reply): AnswerTo<'POST /api/people/:id/keep'> => {
      const person_id = about(params);
      const sent = fields(body, { ...makesWork, keep: oneOf(KEEP) });
      refuseObserving(parts);
      const look = await looks.look();
      const work = valueOrRefuse(links.keep({ ...sent, person_id }));
      engine.run();
      reply.code(202);
      const now = look.after();
      return {
        person: personAnswer(records, now, person_id),
        work: work && workNow(now, work.id),
      };
    },
  );

  app.post(
    '/api/people/:id/leave',
    async ({ params, body }): AnswerTo<'POST /api/people/:id/leave'> => {
      const person_id = about(params);
      const sent: Body<'POST /api/people/:id/leave'> = leaveBody(body);
      const work_id = sent.question === 'work_stopped' ? sent.work_id : null;
      const look = await looks.look();
      const { question, seen: was } = sent;
      valueOrRefuse(links.leave({ person_id, seen: was, question, work_id }));
      return personAnswer(records, look.after(), person_id);
    },
  );

  app.post(
    '/api/people/:id/not-theirs',
    async ({ params, body }): AnswerTo<'POST /api/people/:id/not-theirs'> => {
      const person_id = about(params);
      const sent = fields(body, { seen, account: accountId });
      const look = await looks.look();
      valueOrRefuse(links.notTheirs({ ...sent, person_id }));
      return personAnswer(records, look.after(), person_id);
    },
  );

  // --- a kept login ---

  const isAsked = (asked: Asked, id: AccountId, answer: AnswerOf<'login_undelivered'>) =>
    needOf(asked.offers.needs, 'login_undelivered').some(
      ({ facts, answers }) => facts.account.id === id && answers.includes(answer),
    );

  app.post(
    '/api/people/:id/login/send',
    async ({ params, body }, reply): AnswerTo<'POST /api/people/:id/login/send'> => {
      const id = about(params);
      const sent = fields(body, { ...makesWork, account: jellyfinAccountId });
      const { account } = sent;
      const wanted: Wanted = { kind: 'send_login', asked: { account } };
      return makeWork(parts, reply, id, sent, wanted, (asked, look) => {
        theirs(look, id, account, 'jellyfin');
        if (!isAsked(asked, account, 'send')) no(changed(asked.seen));
      });
    },
  );

  const loginBody = { seen, account: jellyfinAccountId };
  /** Refuses unless the login of this account is asked about and has this answer. */
  async function aboutLogin(
    id: PersonId,
    sent: Body<'POST /api/people/:id/login/show'>,
    answer: 'show' | 'received',
  ): Promise<Look> {
    const look = await looks.look();
    const asked = askedAbout(look, id);
    refuseOld(asked, sent.seen);
    theirs(look, id, sent.account, 'jellyfin');
    if (!isAsked(asked, sent.account, answer)) no(changed(asked.seen));
    return look;
  }
  app.post(
    '/api/people/:id/login/show',
    async ({ params, body }): AnswerTo<'POST /api/people/:id/login/show'> => {
      const id = about(params);
      const sent = fields(body, loginBody);
      await aboutLogin(id, sent, 'show');
      return valueOrRefuse(showLogin(records, id, sent.account));
    },
  );
  app.post(
    '/api/people/:id/login/received',
    async ({ params, body }): AnswerTo<'POST /api/people/:id/login/received'> => {
      const id = about(params);
      const sent = fields(body, loginBody);
      const look = await aboutLogin(id, sent, 'received');
      valueOrRefuse(loginReceived(records, id, sent.account));
      return personAnswer(records, look.after(), id);
    },
  );
}
