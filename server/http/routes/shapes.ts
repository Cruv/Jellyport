/**
 * The records as the interface sees them (decisions E and H of
 * docs/rewrite/design/04-architecture.md): a person, a piece of work, the state of a service. Every
 * field is named here one by one, so that nothing of a record reaches an answer by itself.
 */
import type { HistoryId, PersonId, PlainText, Refusal, Service } from '../answers.js';
import type {
  Person,
  Reading,
  Records,
  RecordsView,
  SettingValues,
  Step,
  Work,
} from '../../contracts.js';
import type {
  HistoryLine,
  PersonAnswer,
  PersonSummary,
  ServiceStatus,
  StateAnswer,
  WorkFact,
} from '../answers.js';
import type { ReadingCode, WorkCode } from '../codes.js';
import { accountFact, requiredRoles, slotsCovered } from '../../people/facts.js';
import {
  lastAttempts,
  noticesOf,
  questions,
  situationOf,
  type World,
} from '../../people/questions.js';
import { seenOfPerson, seenOfState } from '../../people/seen.js';
import { refuse } from '../../refuse.js';
import { askedAbout, no, type Look } from './parts.js';

// --- work --------------------------------------------------------------------------------------

/** The account a step is about, by the name it had. A step that was never begun names none. */
function accountOf({ target }: Step): PlainText | null {
  if (target === null) return null;
  if ('to' in target) return target.to.name;
  return 'account' in target ? target.account.name : target.name;
}

/**
 * CONTRACT: a step keeps its code without the facts, and what puts them together again is private
 * to `server/work/engine.ts`. A code whose facts the step does not name is `unexpected` here too.
 */
function stepRefusal(view: RecordsView, { code, target, facts }: Step): Refusal<WorkCode> | null {
  if (code === null) return null;
  if (target === null) return refuse('unexpected');
  const about = 'to' in target ? target.to : 'account' in target ? target.account : target;
  const { server } = about;
  const id = 'account_id' in about ? about.account_id : null;
  const known = view.accounts.find(
    (account) =>
      account.server === server &&
      account.server_id === about.server_id &&
      account.account_id === id,
  );
  const account = known ? accountFact(known) : null;
  switch (code) {
    case 'name_appeared':
    case 'account_not_new':
      if (!('slot' in target)) return refuse('unexpected');
      return code === 'name_appeared'
        ? refuse('name_appeared', { slot: target.slot, name: target.name })
        : refuse('account_not_new', { slot: target.slot, name: target.name });
    case 'changed':
      return refuse('changed', {
        seen: null,
        account,
        is_on: 'is_on' in facts ? facts.is_on : null,
      });
    case 'media_refused':
      return refuse('media_refused', { server });
    case 'media_offline':
      return refuse('media_offline', { server });
    case 'media_busy':
      return refuse('media_busy', { server });
    case 'wrong_server':
      return refuse('wrong_server', { server });
    case 'account_missing':
      return refuse('account_missing', { account });
    case 'protected_account':
      return refuse('protected_account', { account });
    case 'not_linked':
      return refuse('not_linked', { account });
    case 'not_set_up':
      return account ? refuse('not_set_up', { account }) : refuse('unexpected');
    case 'not_connected':
      return refuse('not_connected', { service: 'account' in target ? 'discord' : server });
    case 'no_effect':
      return refuse('no_effect');
    case 'message_refused':
      return refuse('message_refused');
    case 'result_unknown':
      return refuse('result_unknown');
    case 'discord_offline':
      return refuse('discord_offline');
    case 'discord_refused':
      return refuse('discord_refused');
    case 'not_a_member':
      return refuse('not_a_member');
    default:
      return refuse('unexpected');
  }
}

function workRefusal(work: Work): Refusal<WorkCode> | null {
  if (work.state === 'stopped') return work.facts.stopped ?? refuse('unexpected');
  // Work that was passed over: finished, nothing was sent, and the code says why (F).
  switch (work.state === 'done' ? work.code : null) {
    case 'left_alone':
      return refuse('left_alone');
    case 'changed':
      return refuse('changed', { seen: null, account: null, is_on: null });
    case 'matching_open':
      // How many it was then is not kept, and the present number would say something else.
      return refuse('matching_open', { unanswered: 0 });
    default:
      return null;
  }
}

export function workFact(world: World, work: Work): WorkFact {
  return {
    id: work.id,
    person_id: work.person_id,
    kind: work.kind,
    by: work.by,
    state: work.state,
    waits_for: work.waits_for,
    refusal: workRefusal(work),
    created_at: work.created_at,
    finished_at: work.finished_at,
    steps: lastAttempts(world, work).map((step) => ({
      action: step.action,
      state: step.state,
      account: accountOf(step),
      refusal: stepRefusal(world.records, step),
    })),
  };
}

const newestFirst = (work: readonly Work[]) => [...work].sort((a, b) => b.id - a.id);

// --- people --------------------------------------------------------------------------------------

function summary({ world, role_name }: Look, person: Person): PersonSummary {
  const it = situationOf(world, person);
  const { plans } = world.records.settings;
  const plan = plans.plans.find(({ id }) => id === person.plan);
  return {
    id: person.id,
    name: person.name,
    nickname: person.nickname,
    display_name: person.display_name,
    in_discord: person.discord_id !== null,
    in_server: person.in_server,
    keep: person.keep,
    plan: plan?.name ?? null,
    qualifies: person.qualifies,
    required_roles:
      person.discord_id === null
        ? []
        : requiredRoles(person, plans).map(({ id, has }) => ({ id, name: role_name(id), has })),
    accounts: it.accounts.map((account) => accountFact(account)),
    notices: noticesOf(it),
    seen: seenOfPerson(world.records, person),
  };
}

/** How many lines one answer has. The rest is read on from the last one. */
export const LINES = 50;
/** DECISION: a person's page shows so much finished work. `history` tells of all of it. */
const FINISHED = 20;

/**
 * CONTRACT: a copy whose end is not known has counts of zero in its history line, which stand for
 * "not known"; the shape has no null. The interface must not show them as numbers (4.1). The same
 * goes for `unanswered` of work that was passed over with `matching_open`.
 */
export function historyPage(
  records: Records,
  query: {
    readonly before: HistoryId | null;
    readonly person_id: PersonId | null;
    readonly find: PlainText | null;
  },
): { readonly history: readonly HistoryLine[]; readonly more: boolean } {
  const lines = records.history({ ...query, limit: LINES + 1 });
  return { history: lines.slice(0, LINES), more: lines.length > LINES };
}

export function personAnswer(records: Records, look: Look, id: PersonId): PersonAnswer {
  const { person, it, offers } = askedAbout(look, id);
  const { accounts, settings } = look.view;
  const work = newestFirst(it.work);
  return {
    person: summary(look, person),
    slots: slotsCovered(person, accounts, settings.plans),
    history: historyPage(records, { before: null, person_id: id, find: null }).history,
    work: [
      ...work.filter(({ finished_at }) => finished_at === null),
      ...work.filter(({ finished_at }) => finished_at !== null).slice(0, FINISHED),
    ].map((each) => workFact(look.world, each)),
    needs: offers.needs,
    next: offers.next,
    by_hand: offers.by_hand,
  };
}

// --- services -----------------------------------------------------------------------------------

/** CONTRACT: the same words as `server/settings-service.ts`, which does not export them. */
function readingRefusal(service: Service, code: ReadingCode): Refusal<ReadingCode> {
  if (code === 'discord_offline') return refuse(code);
  if (code === 'discord_refused') return refuse(code);
  // Which role it is stands on no reading. Setup says the same.
  if (code === 'role_missing') return refuse(code, { role_ids: [] });
  if (code === 'unexpected' || service === 'discord') return refuse('unexpected');
  if (code === 'media_offline') return refuse(code, { server: service });
  if (code === 'media_refused') return refuse(code, { server: service });
  return refuse(code, { server: service });
}

function serviceStatus(
  service: Service,
  connected: boolean,
  reading: Reading | null,
): ServiceStatus {
  const last_read_at = reading?.finished_at ?? null;
  if (!connected) return { connected, last_read_at, refusal: null };
  const code = reading?.code ?? null;
  return { connected, last_read_at, refusal: code && readingRefusal(service, code) };
}

function services(
  { settings, readings }: RecordsView,
  discord: SettingValues['discord'],
): Readonly<Record<Service, ServiceStatus>> {
  const discord_is = discord.on && discord.token !== null && discord.server_id !== null;
  return {
    discord: serviceStatus('discord', discord_is, readings.discord),
    emby: serviceStatus('emby', settings.emby.connected, readings.emby),
    jellyfin: serviceStatus('jellyfin', settings.jellyfin.connected, readings.jellyfin),
  };
}

// --- the whole state ------------------------------------------------------------------------------

/** From saved facts alone: no server is asked, however often a page asks this (3.2-X7). */
export function stateAnswer(
  records: Records,
  look: Look,
): Extract<StateAnswer, { unchanged: false }> {
  const { world, view, input } = look;
  const needs = questions(...input);
  const open = view.work.filter(({ finished_at }) => finished_at === null);
  const asked = new Set<PersonId>(open.map(({ person_id }) => person_id));
  for (const { about } of needs)
    if (about.kind === 'person') asked.add(about.person_id);
    else if (about.kind === 'people') about.people.forEach((id) => asked.add(id));
  // DECISION: somebody who is not in Discord and has no account, no work and no question is left
  // out. That is what stays when the account of a person made from it is given to somebody else.
  const shown = view.people.filter(
    ({ id, discord_id }) => discord_id !== null || world.accounts.has(id) || asked.has(id),
  );
  const state = {
    people: shown.map((person) => summary(look, person)),
    needs,
    // DECISION: all unfinished work, held work and a last copy that waits included. Finished work
    // is on the person's page, and what stopped is a question.
    work: newestFirst(open).map((work) => workFact(world, work)),
    services: services(view, records.setting('discord')),
    backups: input[3],
  };
  return { unchanged: false, seen: seenOfState(state), ...state };
}

/** A piece of work as it is now. */
export function workNow(look: Look, id: Work['id']): WorkFact {
  const work = look.view.work.find((each) => each.id === id) ?? no(refuse('not_found'));
  return workFact(look.world, work);
}
