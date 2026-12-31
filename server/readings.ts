/**
 * Readings (decision F of docs/rewrite/design/04-architecture.md): the only code that turns what
 * Discord, Emby and Jellyfin answered into records. It asks them only to read. What a reading can
 * cause is that the Discord module connects again, and that module then sends its empty list of
 * commands, as at every connection (G).
 *
 * - Nothing is concluded from an answer that is not whole: only its code is saved.
 * - What is newer wins. The setup and the steps of open work are noted before the first request
 *   and compared in the transaction that saves. So the order of our own commits decides, not a clock.
 * - A change time is set only for a change that was seen: the reading before, with the same Discord
 *   server and the same roles, showed something else. Nothing older crosses a baseline.
 */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type {
  Account,
  AccountRead,
  Discord,
  DiscordMember,
  DiscordReading,
  Fingerprint,
  MediaGate,
  NewHistoryLine,
  Occasion,
  PersonRead,
  Reading,
  Records,
  RecordsChange,
  RecordsRead,
  RecordsView,
  RunReading,
} from './contracts.js';
import type {
  DiscordId,
  MediaServer,
  Named,
  PersonId,
  PlanId,
  Refusal,
  Service,
  Time,
} from './http/answers.js';
import type { ReadingCode } from './http/codes.js';
import { notCoveredBy, requiredRoles, stillUncovered, whoQualifies } from './people/facts.js';
import { refuse } from './refuse.js';
import type { RoleNames } from './role-names.js';

/** From the first event on, so that a stream of events cannot put the reading off for ever. */
const AFTER_EVENT_MS = 5_000;
const EVERY_MS = 5 * 60_000;
const EMBY_EVERY_MS = 60 * 60_000;

export interface ReadingsOptions {
  readonly records: Records;
  readonly gate: Pick<MediaGate, 'accounts'>;
  readonly discord: Pick<Discord, 'readMembers' | 'onChange'>;
  /** Gets the names of the chosen roles, from every whole reading that was saved. */
  readonly role_names: Pick<RoleNames, 'keep'>;
  /**
   * After each complete reading that began here, by an event or the clock. Not after one that was
   * asked for with `run`: whoever asked knows, and automation that asks would go round in circles.
   */
  readonly on_read?: (service: Service) => void | Promise<void>;
}

export interface Readings {
  /** `at` is when the reading began: what it saw is not older than that. */
  readonly run: RunReading;
  /** Reads now, then after each Discord event and by the clock. A second call does nothing. */
  start(): void;
  /**
   * Stops the clock. A reading that still runs saves nothing, and the promise settles when none
   * does. It ends no request: closing the gate and Discord does that.
   */
  close(): Promise<void>;
}

type Outcome = Awaited<ReturnType<RunReading>>;
/** What was read, to be saved in one transaction. */
type Save = (records: RecordsChange) => Outcome;
interface Read {
  readonly save: Save;
  /** The names of the chosen roles, once this was saved as a whole reading. Never in the records. */
  readonly roles?: readonly Named[];
}

export function createReadings(options: ReadingsOptions): Readings {
  const { records, gate, discord, role_names, on_read } = options;
  let started = false;
  let closed = false;
  const running = new Map<Service, Promise<Outcome>>();
  const next = new Map<Service, Promise<Outcome>>();
  let after_event: NodeJS.Timeout | null = null;
  const clocks: NodeJS.Timeout[] = [];

  /** One at a time for each service. Whoever asks before the next one begins shares it. */
  const run: RunReading = (service) => {
    const waiting = next.get(service);
    if (waiting) return waiting;
    const before: Promise<unknown> = running.get(service) ?? Promise.resolve();
    const reading = before.then(() => {
      next.delete(service);
      running.set(service, reading);
      // Not even the code could be saved.
      return read(service).catch(() => no(refuse('unexpected')));
    });
    next.set(service, reading);
    return reading;
  };

  async function read(service: Service): Promise<Outcome> {
    for (;;) {
      if (closed) return no(offline(service));
      const setup = setupOf(records, service);
      if (!setup) return no(refuse('not_connected', { service }));
      // A mistake in our own code, here or while saving: it stands in the records like any reason.
      const broken: Save = (change) => failed(change, service, refuse('unexpected'));
      const asked = service === 'discord' ? readDiscord(setup) : readMedia(service, setup);
      const { save, roles } = await asked.catch((): Read => ({ save: broken }));
      if (closed) return no(offline(service));
      const commit = (what: Save) =>
        records.change((change) =>
          isDeepStrictEqual(setupOf(change, service), setup) ? what(change) : null,
        );
      let outcome: Outcome | null;
      try {
        outcome = commit(save);
      } catch {
        outcome = commit(broken);
      }
      if (outcome?.ok && roles) role_names.keep(roles);
      if (outcome) return outcome;
      // Read with a connection or roles that are no longer the chosen ones: dropped, and read again.
    }
  }

  async function readDiscord(setup: Setup): Promise<Read> {
    const reading = await discord.readMembers(setup.roles);
    const save: Save = (change) => {
      if (reading.state !== 'whole') return failed(change, 'discord', reading.refusal);
      // Saved already, but the connection is still the one to the server before.
      if (reading.server_id !== setup.server_id)
        return failed(change, 'discord', refuse('discord_offline'));
      return saveMembers(change, setup.scope, reading);
    };
    return reading.state === 'whole' ? { save, roles: reading.roles } : { save };
  }

  async function readMedia(server: MediaServer, setup: Setup): Promise<Read> {
    const before = records.view();
    const list = await gate.accounts(server);
    return {
      save: (change) =>
        list.whole
          ? saveAccounts(change, setup.scope, list, before)
          : failed(change, server, list.refusal),
    };
  }

  /**
   * A reading that nobody waits for. `run` never fails, so the last line is only for `on_read`: what
   * it starts says for itself what went wrong, and must not take the app with it.
   */
  const byItself = (service: Service) =>
    void run(service)
      .then(async (outcome) => {
        if (outcome.ok && !closed) await on_read?.(service);
      })
      .catch(() => {});

  /** An event is a reason to read. Discord can be read only a moment after it says it is there. */
  function onEvent() {
    if (closed || after_event) return;
    after_event = setTimeout(() => {
      after_event = null;
      byItself('discord');
    }, AFTER_EVENT_MS);
  }

  return {
    run,
    start() {
      if (started || closed) return;
      started = true;
      discord.onChange(onEvent);
      // DECISION: a start counts as connecting. Discord may be connected already, without an event.
      onEvent();
      byItself('jellyfin');
      byItself('emby');
      clocks.push(
        setInterval(() => {
          byItself('discord');
          byItself('jellyfin');
        }, EVERY_MS),
        setInterval(() => byItself('emby'), EMBY_EVERY_MS),
      );
    },
    async close() {
      closed = true;
      if (after_event) clearTimeout(after_event);
      clocks.forEach(clearInterval);
      await Promise.all([...running.values(), ...next.values()]);
    },
  };
}

// --- what a reading depends on ---------------------------------------------------------------

/** What a reading is made with. `using` holds keys: it is compared in memory and never saved. */
interface Setup {
  readonly scope: Fingerprint;
  readonly server_id: string;
  /** Discord only: every chosen role. */
  readonly roles: readonly DiscordId[];
  readonly using: unknown;
}

/** Null if the service is not connected, or switched off. */
function setupOf(records: RecordsRead, service: Service): Setup | null {
  if (service === 'discord') {
    const { on, token, server_id } = records.setting('discord');
    if (!on || !token || !server_id) return null;
    const { required_role_ids, plans } = records.setting('plans');
    // Which role stands for which plan, but not the plan's name or number: those change nobody.
    const of_plans = plans.flatMap(({ id, role_id }) => (role_id ? [[id, role_id] as const] : []));
    const chosen = [[...required_role_ids].sort(), of_plans.map((pair) => pair.join(' ')).sort()];
    return {
      // DECISION: two fingerprints, the server's first. `first_at` belongs to the server alone, so
      // it must be possible to see that only the roles are different.
      scope: `${fingerprint(server_id)}.${fingerprint(chosen)}`,
      server_id,
      roles: [...new Set([...required_role_ids, ...of_plans.map(([, role]) => role)])],
      using: token,
    };
  }
  const { state, url, key, server_id } = records.setting(service);
  if (state !== 'connected') return null;
  // The template is protected, so a list read with another one says something else.
  const template = service === 'jellyfin' ? records.setting(service).template_id : null;
  return { scope: fingerprint(server_id), server_id, roles: [], using: [url, key, template] };
}

const fingerprint = (value: unknown): Fingerprint =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

const sameServer = (one: Fingerprint, other: Fingerprint) =>
  one.split('.')[0] === other.split('.')[0];

// --- a reading that is not whole -------------------------------------------------------------

const no = (refusal: Refusal<ReadingCode | 'not_connected'>): Outcome => ({ ok: false, refusal });

const offline = (service: Service) =>
  service === 'discord' ? refuse('discord_offline') : refuse('media_offline', { server: service });

/** Nothing changes but the code. The last good facts keep their time. */
function failed(
  change: RecordsChange,
  service: Service,
  refusal: Refusal<ReadingCode | 'not_connected'>,
): Outcome {
  // DECISION: the settings say that it is connected, so a part that is not there yet is offline.
  const why = refusal.code === 'not_connected' ? offline(service) : refusal;
  const never = { scope: null, started_at: null, finished_at: null };
  const last = change.view().readings[service] ?? { ...never, baseline_at: null, first_at: null };
  change.saveReading({ ...last, service, code: why.code });
  return no(why);
}

// --- Discord ---------------------------------------------------------------------------------

function saveMembers(
  change: RecordsChange,
  scope: Fingerprint,
  reading: Extract<DiscordReading, { state: 'whole' }>,
): Outcome {
  const { people, accounts, readings, settings } = change.view();
  const last = readings.discord;
  const at = reading.started_at;
  // Settings (2.4) erase scope and baseline in the save that changes a role, and `first_at` too in
  // one that changes the server. So a `first_at` without a scope is that of this server. Another
  // scope is found here also if nobody erased it.
  const first_at = !last || (last.scope && !sameServer(last.scope, scope)) ? null : last.first_at;
  const baseline_at = last?.scope === scope ? last.baseline_at : null;
  // DECISION: a change is dated with the beginning of the reading that saw it. A switch turned on
  // while it ran is then later, and does not act on it.
  // The one place where this proof of a change that was seen is made (section 5).
  const seen_at = baseline_at === null ? null : (at as Occasion);
  const role_names = new Map(reading.roles.map(({ id, name }) => [id, name]));

  /** `known_id` is null for somebody new, who has no accounts. */
  const save = (known: PersonRead, member: DiscordMember | null, known_id: PersonId | null) => {
    const uncovered = (plan: PlanId | null) =>
      known_id === null ? [] : notCoveredBy(plan, known_id, accounts, settings.plans);
    const now = nextFacts(known, member, settings.plans, at, seen_at, uncovered);
    if (known_id !== null && isDeepStrictEqual(now, known)) return;
    const person_id = change.readPerson(now);
    // The first reading of a server has nothing to compare with (C).
    if (first_at === null) return;
    const { name } = now;
    const lines: NewHistoryLine[] = [];
    if (now.in_server && !known.in_server)
      lines.push({ person_id, code: 'person_joined', facts: { name } });
    if (known.in_server && !now.in_server)
      lines.push({ person_id, code: 'person_left', facts: { name } });
    if (name !== known.name)
      lines.push({ person_id, code: 'person_renamed', facts: { was: known.name, name } });
    // DECISION: no line at a baseline. There it is the choice of roles that changed, not the person.
    if (seen_at && (now.qualifies !== known.qualifies || now.plan !== known.plan)) {
      const named = (id: PlanId | null) =>
        settings.plans.plans.find((plan) => plan.id === id)?.name ?? null;
      const lacks = now.in_server
        ? requiredRoles(now, settings.plans).filter(({ has }) => !has)
        : [];
      const facts = {
        qualifies: now.qualifies,
        was: named(known.plan),
        plan: named(now.plan),
        missing: lacks.map(({ id }) => role_names.get(id) ?? null),
      };
      lines.push({ person_id, code: 'plan_changed', facts });
    }
    lines.forEach((line) => change.addHistory(line));
  };

  const members = new Map(reading.members.map((member) => [member.discord_id, member]));
  for (const person of people) {
    const { discord_id } = person;
    // Somebody whom the owner added by name is not in Discord, and no reading is about them.
    if (discord_id === null) continue;
    save(person, members.get(discord_id) ?? null, person.id);
    members.delete(discord_id);
  }
  for (const member of members.values()) save(neverSeen(member), member, null);

  change.saveReading({
    service: 'discord',
    scope,
    started_at: at,
    finished_at: reading.finished_at,
    baseline_at: baseline_at ?? at,
    first_at: first_at ?? at,
    code: null,
  });
  return { ok: true, value: { at } };
}

/** The facts of one person after this reading. `member` is null for somebody who is not there. */
function nextFacts(
  known: PersonRead,
  member: DiscordMember | null,
  settings: RecordsView['settings']['plans'],
  at: Time,
  /** Null at a baseline: then nothing about an earlier change stays but `ever_qualified` (F). */
  seen_at: Occasion | null,
  /** Their accounts that a plan does not cover at this moment. */
  uncovered: (plan: PlanId | null) => readonly Account[],
): PersonRead & { readonly discord_id: DiscordId } {
  const in_server = member !== null;
  const found = whoQualifies({ in_server, roles: member?.roles ?? [] }, settings);
  // Two plan roles change nothing, except at a baseline: what was true before it does not count.
  // DECISION: so a reading with two plan roles between two without a plan leaves no trace, and does
  // not count as showing otherwise.
  const { qualifies, plan } =
    found.state !== 'not_known'
      ? { qualifies: found.state === 'yes', plan: found.plan }
      : seen_at
        ? known
        : { qualifies: false, plan: null };
  const other_plan = plan !== known.plan;
  const plan_was = seen_at && (other_plan ? (known.plan ?? known.plan_was) : known.plan_was);
  const slots = (id: PlanId | null) => settings.plans.find((one) => one.id === id)?.slots ?? null;
  const [before, after] = [slots(plan_was), slots(plan)];
  // DECISION: a decrease that was seen is forgotten after one reading without a plan. That errs to
  // the side where nobody loses access.
  const decrease = before !== null && after !== null && after < before;
  // Which accounts it leaves uncovered is fixed here. While the plan stays, nothing is added, and
  // what the plan covers by now leaves the list.
  const list = known.plan_smaller_accounts;
  const same_plan = list && stillUncovered(list, uncovered(plan));
  const new_plan = decrease ? uncovered(plan).map(({ id }) => id) : null;
  const plan_smaller_accounts = seen_at && (other_plan ? new_plan : same_plan);
  return {
    ...known,
    // The roles of somebody who left stay as they were last read.
    ...member,
    discord_id: (member ?? known).discord_id!,
    name_changed_at: member && member.name !== known.name ? at : known.name_changed_at,
    in_server,
    qualifies,
    qualifies_changed_at:
      qualifies !== known.qualifies ? seen_at : seen_at && known.qualifies_changed_at,
    ever_qualified: known.ever_qualified || qualifies,
    plan,
    plan_was,
    plan_smaller: plan_smaller_accounts !== null,
    plan_smaller_accounts,
    plan_changed_at: other_plan ? seen_at : seen_at && known.plan_changed_at,
  };
}

/** Before they were seen, a new member was not in the server and had no plan. */
const neverSeen = (member: DiscordMember): PersonRead => ({
  ...member,
  name_changed_at: null,
  in_server: false,
  plan: null,
  plan_was: null,
  plan_smaller: false,
  plan_smaller_accounts: null,
  plan_changed_at: null,
  qualifies: false,
  qualifies_changed_at: null,
  ever_qualified: false,
});

// --- Emby and Jellyfin -----------------------------------------------------------------------

type WholeList = Extract<Awaited<ReturnType<MediaGate['accounts']>>, { whole: true }>;

/** `before` are the records as they were just before the list was asked for. */
function saveAccounts(
  change: RecordsChange,
  scope: Fingerprint,
  list: WholeList,
  before: RecordsView,
): Outcome {
  const { server, server_id, read_at } = list;
  const view = change.view();
  const last = view.readings[server];
  const first = last?.scope !== scope || last.finished_at === null;
  const ofServer = (account: Account) =>
    account.server === server && account.server_id === server_id;
  const known_accounts = view.accounts.filter(ofServer);
  const known_before = new Set(before.accounts.map((account) => account.id));
  const switched_before = switchesOf(before, list);
  const switched = switchesOf(view, list);
  const settledMeanwhile = (id: string) =>
    switched.get(id)?.steps !== switched_before.get(id)?.steps;

  const save = (
    known: Account | undefined,
    read: Omit<AccountRead, 'server' | 'server_id'>,
    lines: readonly NewHistoryLine[],
  ) => {
    change.readAccount({ ...read, server, server_id } as AccountRead);
    if (known && !first) lines.forEach((line) => change.addHistory(line));
  };

  const accounts = new Map(
    known_accounts.map((account) => [account.account_id as string, account]),
  );
  for (const { account_id, name, ...read } of list.accounts) {
    const known = accounts.get(account_id);
    accounts.delete(account_id);
    // Work made it, turned it on or off or set it up after this list was asked for. What work
    // recorded is newer. Only a make and a reading add a row, and there is one reading at a time.
    if ((known && !known_before.has(known.id)) || settledMeanwhile(account_id)) continue;
    // Its request is out, or its result is still being looked for. The value may be our own doing,
    // which only settling can say, so it is neither saved nor called somebody else's.
    // The same if the answer did not say. DECISION: an account that was never seen before has to have
    // a value, and gets off. It is protected, so nothing is done to it either way.
    const mine = switched.get(account_id);
    const is_on =
      known && (mine?.open || read.is_on === null) ? known.is_on : (read.is_on ?? false);
    const lines: NewHistoryLine[] = [];
    if (known) {
      const { person_id } = known;
      const facts = { server, account: name };
      if (known.missing_since !== null) lines.push({ person_id, code: 'account_back', facts });
      if (name !== known.name)
        lines.push({ person_id, code: 'account_renamed', facts: { ...facts, was: known.name } });
      if (read.protected && !known.protected)
        lines.push({ person_id, code: 'account_protected', facts });
      // Just what our own request wanted whose result was never known: it may have done it, so
      // nobody is named.
      if (is_on !== known.is_on && mine?.lost !== is_on) {
        const code = is_on ? 'account_on_by_others' : 'account_off_by_others';
        lines.push({ person_id, code, facts });
      }
    }
    save(
      known,
      {
        account_id,
        name,
        is_on,
        protected: read.protected,
        last_seen_at: read_at,
        missing_since: null,
      },
      lines,
    );
  }
  for (const known of accounts.values()) {
    // Made while the list was on its way, or missing already.
    if (!known_before.has(known.id) || known.missing_since !== null) continue;
    if (settledMeanwhile(known.account_id)) continue;
    const facts = { server, account: known.name };
    save(known, { ...known, missing_since: read_at }, [
      { person_id: known.person_id, code: 'account_gone', facts },
    ]);
  }

  const none: Pick<Reading, 'baseline_at' | 'first_at' | 'code'> = {
    baseline_at: null,
    first_at: null,
    code: null,
  };
  change.saveReading({
    ...none,
    service: server,
    scope,
    started_at: read_at,
    finished_at: new Date().toISOString(),
  });
  return { ok: true, value: { at: read_at } };
}

interface Switches {
  steps: string;
  open: boolean;
  lost: boolean | null;
}

/**
 * What work has done to the permissions of each account: its steps with their states; whether one
 * of them has no known result yet (`open`); and what the last request to turn it on or off wanted,
 * if its result was never known and no later one is known to have worked (`lost`). Work that ended
 * is no longer looked at by anybody, so a step that stayed `unknown` in it does not keep the
 * readings out.
 */
function switchesOf(
  { steps, work }: RecordsView,
  { server, server_id }: Pick<WholeList, 'server' | 'server_id'>,
): ReadonlyMap<string, Readonly<Switches>> {
  const ended = new Set(work.filter((one) => one.finished_at !== null).map((one) => one.id));
  const found = new Map<string, Switches>();
  // Work that is tried again sends after newer work, so the numbers do not say which was the last.
  // What was never sent comes first: a step that found the account as wanted already says nothing
  // about a lost request, which may be what had done it.
  const by_time = [...steps].sort((a, b) => (a.sent_at ?? '').localeCompare(b.sent_at ?? ''));
  for (const step of by_time) {
    if (step.action !== 'turn_on' && step.action !== 'turn_off' && step.action !== 'apply_template')
      continue;
    const { target, state, action } = step;
    if (target?.server !== server || target.server_id !== server_id) continue;
    const so_far = found.get(target.account_id);
    let lost = so_far?.lost ?? null;
    if (action !== 'apply_template') {
      if (state === 'unknown') lost = action === 'turn_on';
      else if (state === 'done') lost = null;
    }
    const open = (state === 'sent' || state === 'unknown') && !ended.has(step.work_id);
    found.set(target.account_id, {
      steps: `${so_far?.steps ?? ''} ${step.work_id}/${step.n}/${step.attempt}:${state}`,
      open: open || (so_far?.open ?? false),
      lost,
    });
  }
  return found;
}
