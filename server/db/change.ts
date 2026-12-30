import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type {
  Account,
  AccountRead,
  CreatedWork,
  LeftAnswer,
  Login,
  LoginSettled,
  MessageAction,
  NewHistoryLine,
  NewWork,
  NothingSent,
  NotSentCode,
  NotTheirs,
  OnState,
  Outcome,
  PersonRead,
  Reading,
  RecordsChange,
  Result,
  Sent,
  SettingValues,
  Step,
  StepFacts,
  StepKey,
  StepRef,
  StepTargets,
  StoredCopy,
  Target,
  Work,
  WorkAsked,
  WorkEnd,
  WorkFacts,
  WorkProgress,
} from '../contracts.js';
import type {
  AccountId,
  DiscordId,
  Keep,
  LoginState,
  MediaServer,
  PersonId,
  PlainText,
  Refusal,
  ServerId,
  SettingName,
  Slot,
  StepAction,
  Time,
  WorkId,
  WorkKind,
  WorkState,
} from '../http/answers.js';
import { nameKey } from '../identity.js';
import { refuse } from '../refuse.js';
import { RecordsReader } from './read.js';
import { STEPS, stepFrom, WORK, workFrom } from './rows.js';
import { place, readableJson, RecordsError, type Vault } from './vault.js';

/** `waiting` for the next Emby file is the last copy of End Emby. It makes nobody busy (D). */
const LAST_COPY = "(state = 'waiting' AND waits_for IS 'next_emby_file')";
const OPEN = `(state IN ('waiting', 'running', 'checking') AND NOT ${LAST_COPY})`;
const OPEN_STATES: readonly WorkState[] = ['waiting', 'running', 'checking'];
const STEP = 'work_id = ? AND n = ? AND attempt = ?';
const MESSAGES: readonly StepAction[] = ['send_login', 'send_emby_off'];

const now = (): Time => new Date().toISOString();
const keyOf = (key: StepKey) => [key.work_id, key.n, key.attempt] as const;
const nameOf = (key: StepKey) => keyOf(key).join('/');
const yesNo = (value: boolean) => (value ? 1 : 0);

/**
 * Every write of the records (C, "Who writes what"), for one transaction. What the types cannot see
 * is checked here: a step in the wrong state, a result nobody may record, a row that is not there.
 */
export class RecordsChanger extends RecordsReader implements RecordsChange {
  private readonly adopted: StepKey[] = [];
  /** The makes that became `done` in this change. */
  private readonly made: StepKey[] = [];

  constructor(
    db: DatabaseSync,
    vault: Vault,
    private readonly observeOnly: boolean,
    /** The present `sent` reference of each step. Belongs to this transaction until it is saved. */
    private readonly committed: Map<string, StepRef>,
  ) {
    super(db, vault);
  }

  /** An account may only stay linked as made by us if its step says so in the same commit (D). */
  checkBeforeCommit(): void {
    for (const key of this.adopted)
      if (this.step(key).state !== 'done')
        throw new RecordsError('An account was taken over from a step that is not done.');
    // The other way round: a step that is done is never looked at again, so its account must be known.
    const adopted = new Set(this.adopted.map(nameOf));
    if (this.made.some((key) => !adopted.has(nameOf(key))))
      throw new RecordsError('An account that was made is taken over in the same change.');
  }

  private run(sql: string, ...values: SQLInputValue[]): number {
    return Number(this.db.prepare(sql).run(...values).changes);
  }
  private insert(sql: string, ...values: SQLInputValue[]): number {
    return Number(this.db.prepare(sql).run(...values).lastInsertRowid);
  }
  /** A change of a row that must be there. */
  private update(sql: string, ...values: SQLInputValue[]): void {
    if (this.run(sql, ...values) !== 1) throw new RecordsError('There is no such row to change.');
  }

  // --- settings --------------------------------------------------------------------------------

  saveSetting<N extends Exclude<SettingName, 'first_start'>>(
    name: N,
    value: SettingValues[N],
  ): void {
    if ((name as SettingName) === 'first_start')
      throw new RecordsError('What the first start found is never changed.');
    if (name === 'jellyfin' || name === 'emby') {
      // Accounts and links belong to one server ID (E). Only `forgetServer` lets go of it.
      const known = this.setting(name as MediaServer).server_id;
      const next = (value as SettingValues[MediaServer]).server_id;
      if (known !== null && next !== known)
        throw new RecordsError('A known server ID cannot be replaced or removed by saving.');
    }
    this.writeSetting(name, value);
  }

  private writeSetting<N extends SettingName>(name: N, value: SettingValues[N]): void {
    this.update(
      'UPDATE settings SET encrypted = ? WHERE name = ?',
      this.vault.seal(place.setting(name), value),
      name,
    );
  }

  // --- what was read ---------------------------------------------------------------------------

  readPerson(person: PersonRead & { readonly discord_id: DiscordId }): PersonId {
    this.run(
      `INSERT INTO people (discord_id, name, nickname, display_name, joined_at, name_changed_at,
         in_server, roles, keep, plan, plan_was, plan_smaller, plan_smaller_accounts,
         plan_changed_at, qualifies, qualifies_changed_at, ever_qualified, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'plan', ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (discord_id) DO UPDATE SET name = excluded.name, nickname = excluded.nickname,
         display_name = excluded.display_name, joined_at = excluded.joined_at,
         name_changed_at = excluded.name_changed_at, in_server = excluded.in_server,
         roles = excluded.roles, plan = excluded.plan, plan_was = excluded.plan_was,
         plan_smaller = excluded.plan_smaller,
         plan_smaller_accounts = excluded.plan_smaller_accounts,
         plan_changed_at = excluded.plan_changed_at,
         qualifies = excluded.qualifies,
         qualifies_changed_at = excluded.qualifies_changed_at,
         ever_qualified = excluded.ever_qualified`,
      person.discord_id,
      person.name,
      person.nickname,
      person.display_name,
      person.joined_at,
      person.name_changed_at,
      yesNo(person.in_server),
      readableJson(person.roles),
      person.plan,
      person.plan_was,
      yesNo(person.plan_smaller),
      person.plan_smaller_accounts && readableJson(person.plan_smaller_accounts),
      person.plan_changed_at,
      yesNo(person.qualifies),
      person.qualifies_changed_at,
      yesNo(person.ever_qualified),
      now(),
    );
    return this.row('SELECT id FROM people WHERE discord_id = ?', person.discord_id)!
      .id as PersonId;
  }

  readAccount(account: AccountRead): AccountId {
    this.run(
      `INSERT INTO accounts (server, server_id, account_id, name, is_on, protected, last_seen_at,
         missing_since)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (server, server_id, account_id) DO UPDATE SET name = excluded.name,
         is_on = excluded.is_on, protected = excluded.protected,
         last_seen_at = excluded.last_seen_at, missing_since = excluded.missing_since,
         off_by = CASE excluded.is_on WHEN 1 THEN NULL ELSE off_by END,
         off_at = CASE excluded.is_on WHEN 1 THEN NULL ELSE off_at END`,
      account.server,
      account.server_id,
      account.account_id,
      account.name,
      yesNo(account.is_on),
      yesNo(account.protected),
      account.last_seen_at,
      account.missing_since,
    );
    return this.accountId(account)!;
  }

  private accountId<S extends MediaServer>(
    account: Pick<Target<S>, 'server' | 'server_id' | 'account_id'>,
  ): AccountId<S> | null {
    const row = this.row(
      'SELECT id FROM accounts WHERE server = ? AND server_id = ? AND account_id = ?',
      account.server,
      account.server_id,
      account.account_id,
    );
    return (row?.id ?? null) as AccountId<S> | null;
  }

  saveReading(reading: Reading): void {
    this.run(
      `INSERT OR REPLACE INTO readings (service, scope, started_at, finished_at, baseline_at,
         first_at, code) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      reading.service,
      reading.scope,
      reading.started_at,
      reading.finished_at,
      reading.baseline_at,
      reading.first_at,
      reading.code,
    );
  }

  // --- the owner's answers ---------------------------------------------------------------------

  addPerson(
    name: PlainText,
    request_id: PlainText | null,
  ): { readonly how: 'added' | 'same_request' | 'different_request'; readonly person: PersonId } {
    const known =
      request_id === null
        ? undefined
        : this.row('SELECT id, name FROM people WHERE request_id = ?', request_id);
    if (known)
      return {
        how: known.name === name ? 'same_request' : 'different_request',
        person: known.id as PersonId,
      };
    const person = this.insert(
      `INSERT INTO people (name, in_server, roles, keep, qualifies, ever_qualified, created_at,
         request_id) VALUES (?, 0, '[]', 'free', 0, 0, ?, ?)`,
      name,
      now(),
      request_id,
    );
    return { how: 'added', person: person as PersonId };
  }

  setKeep(id: PersonId, keep: Keep): void {
    this.update('UPDATE people SET keep = ? WHERE id = ?', keep, id);
  }

  linkAccount(id: AccountId, person: PersonId, slot: Slot): void {
    const account = this.account(id);
    const linked = account?.person_id ?? null;
    if (linked !== null && linked !== person)
      throw new RecordsError('This account is linked to somebody else. Unlink it first.');
    if (account?.server === 'jellyfin' && this.slotsBeingMade(person).has(slot))
      throw new RecordsError('Open work makes an account for this slot.');
    if (account && this.isBeingMade(account))
      throw new RecordsError('Open work is making an account with this name.');
    // An account with a kept login was made here. If it was never set up it has no template yet, and
    // until then its login is not sent or shown (C).
    this.update(
      `UPDATE accounts SET person_id = ?, slot = ?, linked_by = 'owner',
         set_up_at = CASE WHEN id IN (SELECT account_id FROM logins) THEN set_up_at
           ELSE coalesce(set_up_at, ?) END WHERE id = ?`,
      person,
      slot,
      now(),
      id,
    );
  }

  /**
   * Whether this may be the account of an open make, whoever it is for (D). A reading can save it
   * before the make has its answer. Then only `adoptMadeAccount` gives it a person. An attempt that
   * failed counts too, because its request can still land late.
   */
  private isBeingMade(account: Account): boolean {
    return this.rows(workFrom, `${WORK} WHERE ${OPEN}`).some((work) => {
      const makes = this.steps(work.id).filter((step) => step.action === 'make_account');
      const done = makes.filter((step) => step.state === 'done').map((step) => step.n);
      return makes.some(
        ({ n, target }) =>
          target !== null &&
          !done.includes(n) &&
          target.server === account.server &&
          target.server_id === account.server_id &&
          nameKey(target.name) === nameKey(account.name),
      );
    });
  }

  /**
   * The slots that open work of this person makes an account for (C). What was asked counts before
   * there is a step, and until the step is `done`: then the account itself is in the slot. Work that
   * ended holds no slot, also with a step that stays `unknown`, because it never runs again.
   */
  private slotsBeingMade(person: PersonId): ReadonlySet<Slot> {
    const slots = new Set<Slot>();
    for (const work of this.rows(workFrom, `${WORK} WHERE person_id = ? AND ${OPEN}`, person)) {
      const makes = this.steps(work.id).filter((step) => step.action === 'make_account');
      const done = makes.filter((step) => step.state === 'done').map((step) => step.facts.item);
      asksToMake(work).forEach((slot, item) => {
        if (slot !== null && !done.includes(item)) slots.add(slot);
      });
      // A step that went out names its slot itself.
      for (const step of makes)
        if (step.state === 'sent' || step.state === 'unknown') slots.add(step.target.slot);
    }
    return slots;
  }

  unlinkAccount(id: AccountId): void {
    this.update(
      'UPDATE accounts SET person_id = NULL, slot = NULL, linked_by = NULL WHERE id = ?',
      id,
    );
    this.shortenDecreases();
  }

  /**
   * After every end of a link: what is no longer theirs leaves the list of what a decrease left
   * uncovered. Linked again, also to the same person, it was linked after the decrease, which then
   * never claims it (F, "Smaller plan"). An emptied list stays a list. Nobody else can end a link:
   * linking and taking over a made account refuse one that is somebody else's.
   */
  private shortenDecreases(): void {
    this.run(
      `UPDATE people SET plan_smaller_accounts =
         (SELECT json_group_array(value) FROM json_each(plan_smaller_accounts)
          WHERE value IN (SELECT id FROM accounts WHERE person_id = people.id))
       WHERE plan_smaller_accounts IS NOT NULL`,
    );
  }

  addNotTheirs(row: NotTheirs): void {
    this.run(
      'INSERT INTO not_theirs (account_id, person_id) VALUES (?, ?) ON CONFLICT DO NOTHING',
      row.account_id,
      row.person_id,
    );
  }

  saveAnswer(answer: LeftAnswer): void {
    this.run(
      `INSERT INTO answers (person_id, question, fact, at) VALUES (?, ?, ?, ?)
       ON CONFLICT (person_id, question, fact) DO UPDATE SET at = excluded.at`,
      answer.person_id,
      answer.question,
      answer.fact,
      answer.at,
    );
  }

  // --- work ------------------------------------------------------------------------------------

  createWork(work: NewWork): CreatedWork {
    if (this.observeOnly) return { how: 'observe_only' };
    const automatic = work.by === 'automatic';
    if (automatic) {
      if (!['make', 'turn_off'].includes(work.kind))
        throw new RecordsError('Automation may only make accounts and turn them off.');
      const same = this.firstWork(
        'person_id = ? AND kind = ? AND occasion = ?',
        work.person_id,
        work.kind,
        work.occasion,
      );
      if (same) return { how: 'same_occasion', work: same };
    }
    const request_id = automatic ? `${work.kind}:${work.occasion}` : work.request_id;
    const earlier = this.firstWork('person_id = ? AND request_id = ?', work.person_id, request_id);
    if (earlier)
      return {
        how: sameContent(earlier, work) ? 'same_request' : 'different_request',
        work: earlier,
      };
    const open = this.firstWork(`person_id = ? AND ${OPEN}`, work.person_id);
    if (open) return { how: 'busy', work: open };

    const held = this.rows(
      workFrom,
      `${WORK} WHERE person_id = ? AND state = 'held' ORDER BY id`,
      work.person_id,
    );
    for (const old of held) {
      const code = automatic ? 'changed' : 'stopped_by_owner';
      this.endWork(
        old.id,
        automatic
          ? { state: 'done', code: 'changed' }
          : { state: 'stopped', refusal: refuse('stopped_by_owner', { copy: null }) },
      );
      this.addHistory({
        person_id: old.person_id,
        code: 'work_ended',
        facts: { kind: old.kind, state: automatic ? 'done' : 'stopped', code },
      });
    }

    const facts = {
      asked: work.asked,
      files: null,
      next_file: null,
      waiting_since: null,
      stopped: null,
    };
    const id = this.insert(
      `INSERT INTO work (request_id, person_id, kind, "by", occasion, state, facts, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      request_id,
      work.person_id,
      work.kind,
      work.by,
      automatic ? work.occasion : null,
      automatic && work.held ? 'held' : 'waiting',
      readableJson(facts),
      now(),
    );
    return { how: 'created', work: this.oneWork(id as WorkId) };
  }

  private firstWork(where: string, ...values: SQLInputValue[]): Work | null {
    return this.rows(workFrom, `${WORK} WHERE ${where} ORDER BY id LIMIT 1`, ...values)[0] ?? null;
  }
  private oneWork(id: WorkId): Work {
    const work = this.work(id);
    if (!work) throw new RecordsError('There is no such work.');
    return work;
  }

  endWork(id: WorkId, end: WorkEnd): void {
    const work = this.oneWork(id);
    if (work.finished_at !== null) throw new RecordsError('This work has already ended.');
    // Its request is out. The person would be free for a second one (D).
    if (this.hasSentStep(id)) throw new RecordsError('Work with a step that is sent cannot end.');
    const stopped = end.state === 'stopped' ? end.refusal : null;
    const code = end.state === 'stopped' ? end.refusal.code : end.code;
    if (end.state === 'done' && code !== null) {
      // Passed over: only automatic work, and only while nothing was sent (F).
      if (work.by !== 'automatic' || this.steps(id).some((step) => step.sent_at !== null))
        throw new RecordsError('Only automatic work that has sent nothing can be passed over.');
    }
    this.update(
      `UPDATE work SET state = ?, waits_for = NULL, code = ?, facts = ?, finished_at = ?
       WHERE id = ?`,
      end.state,
      code,
      readableJson({ ...work.facts, stopped }),
      now(),
      id,
    );
  }

  moveWork(id: WorkId, to: Extract<WorkProgress, { finished_at: null }>): void {
    const work = this.oneWork(id);
    if (work.state === 'held') throw new RecordsError('Held work never runs.');
    if (work.state === 'done') throw new RecordsError('Work that is done never runs again.');
    if (work.state === 'stopped' && to.state !== 'waiting')
      throw new RecordsError('Stopped work can only wait again.');
    if (work.state === 'stopped') this.checkOpenAgain(work);
    if (
      !(to.state === 'waiting' && to.waits_for === 'next_emby_file') &&
      this.firstWork(`person_id = ? AND id <> ? AND ${OPEN}`, work.person_id, id)
    )
      throw new RecordsError('This person has other open work.');
    this.update(
      `UPDATE work SET state = ?, waits_for = ?, code = NULL, facts = ?, finished_at = NULL
       WHERE id = ?`,
      to.state,
      to.waits_for,
      readableJson({ ...work.facts, stopped: null }),
      id,
    );
  }

  private checkOpenAgain(work: Work): void {
    this.checkNotOverridden(work);
    // Such a result is never tried again (D). Nothing depends on a message, so that one may stay.
    const unknown = this.steps(work.id).some(
      (step) => step.state === 'unknown' && !MESSAGES.includes(step.action),
    );
    if (unknown) throw new RecordsError('Work with a step that is unknown is not opened again.');
  }
  /** The owner's own work can be tried again, and automatic work that stopped by itself too (D). */
  private checkNotOverridden(work: Work): void {
    if (work.by === 'automatic' && work.code === 'stopped_by_owner')
      throw new RecordsError('Automatic work that the owner stopped is not opened again.');
  }

  takeOverWork(id: WorkId): void {
    const work = this.oneWork(id);
    if (work.state === 'held') throw new RecordsError('Held work never runs.');
    this.checkNotOverridden(work);
    this.update(`UPDATE work SET "by" = 'owner' WHERE id = ?`, id);
  }

  saveWorkFacts<K extends WorkKind>(
    id: WorkId,
    facts: Partial<Omit<WorkFacts<K>, 'stopped'>>,
  ): void {
    if ('stopped' in facts) throw new RecordsError('Only ending work says why it stopped.');
    this.update(
      'UPDATE work SET facts = ? WHERE id = ?',
      readableJson({ ...this.oneWork(id).facts, ...facts }),
      id,
    );
  }

  // --- steps -----------------------------------------------------------------------------------

  private step(key: StepKey): Step {
    const step = this.rows(stepFrom, `${STEPS} WHERE ${STEP}`, ...keyOf(key))[0];
    if (!step) throw new RecordsError('There is no such step.');
    return step;
  }
  private latestAttempt(key: StepKey): Step | null {
    return (
      this.rows(
        stepFrom,
        `${STEPS} WHERE work_id = ? AND n = ? ORDER BY attempt DESC LIMIT 1`,
        key.work_id,
        key.n,
      )[0] ?? null
    );
  }

  private hasSentStep(id: WorkId): boolean {
    return this.steps(id).some((step) => step.state === 'sent');
  }
  /** Before a step ends without a request: it is the latest attempt, and its work goes on. */
  private checkCurrent(key: StepKey): void {
    if (this.latestAttempt(key)?.attempt !== key.attempt)
      throw new RecordsError('Only the latest attempt of a step can still change.');
    if (!OPEN_STATES.includes(this.oneWork(key.work_id).state))
      throw new RecordsError('A step of held or ended work does not change.');
  }

  addStep<A extends StepAction>(key: StepKey, action: A, facts: StepFacts[A]): void {
    const last = this.latestAttempt(key);
    if (key.attempt !== (last?.attempt ?? 0) + 1)
      throw new RecordsError('Attempts of a step are numbered one after the other from 1.');
    // "Try again" is forbidden while a request may have worked (D; 4.1, 6).
    if (last && !['waiting', 'refused', 'not_done'].includes(last.state))
      throw new RecordsError('A step that was sent, is unknown or is done has no new attempt.');
    if (last && last.action !== action)
      throw new RecordsError('Every attempt of a step does the same thing.');
    this.run(
      `INSERT INTO steps (work_id, n, attempt, action, state, facts)
       VALUES (?, ?, ?, ?, 'waiting', ?)`,
      ...keyOf(key),
      action,
      readableJson(facts),
    );
  }

  markSent<A extends StepAction>(step: {
    readonly key: StepKey;
    readonly action: A;
    readonly target: StepTargets[A];
    readonly facts: StepFacts[A];
    readonly login: A extends 'make_account' ? Login : null;
  }): StepRef<A> {
    const { key, action, target } = step;
    const login: Login | null = step.login;
    const last = this.latestAttempt(key);
    if (last?.attempt !== key.attempt || last.state !== 'waiting' || last.action !== action)
      throw new RecordsError('Only the latest attempt of a step, while it waits, can be sent.');
    const work = this.oneWork(key.work_id);
    if (work.state !== 'running') throw new RecordsError('Only work that is running sends.');
    if (this.hasSentStep(work.id))
      throw new RecordsError('Another step of this work is sent and has no result yet.');
    if ((action === 'make_account') !== (login !== null))
      throw new RecordsError('A new account, and nothing else, is sent with its login.');
    if (login) {
      const { name, slot } = target as StepTargets['make_account'];
      this.checkNewLogin(key, login, name);
      // Its account could be made and then never be recorded.
      if (
        this.row(
          "SELECT id FROM accounts WHERE person_id = ? AND server = 'jellyfin' AND slot = ?",
          work.person_id,
          slot,
        )
      )
        throw new RecordsError('This person already has an account in this slot.');
    }
    // The state and the new password are one statement, so neither is ever saved alone (D).
    this.update(
      `UPDATE steps SET state = 'sent', target = ?, facts = ?, encrypted = ?, sent_at = ?
       WHERE ${STEP}`,
      readableJson(target),
      readableJson(step.facts),
      login && this.vault.seal(place.step(key), login),
      now(),
      ...keyOf(key),
    );
    // The one place where the proof is made (section 5, the homes of casts).
    const proof = Object.freeze({
      work_id: key.work_id,
      n: key.n,
      attempt: key.attempt,
      action,
      target: frozen(structuredClone(target)),
    }) as unknown as StepRef<A>;
    this.committed.set(nameOf(key), proof);
    return proof;
  }

  private checkNewLogin(key: StepKey, login: Login, name: PlainText): void {
    if (!login.password || login.name !== name)
      throw new RecordsError('The login is not that of the account to make.');
    // The same password again, so that an earlier request that lands late is still proven ours (D).
    for (const { attempt } of this.steps(key.work_id).filter((step) => step.n === key.n)) {
      const earlier = this.stepLogin({ ...keyFields(key), attempt });
      if (earlier && earlier.password !== login.password)
        throw new RecordsError('A new attempt to make an account uses the same password.');
    }
  }

  settleStep<A extends StepAction>(
    key: StepKey,
    outcome:
      | Sent<Outcome<StepFacts[A]>>
      | ([A] extends ['turn_on' | 'turn_off']
          ? { readonly state: 'already'; readonly target: StepTargets[A] }
          : never),
  ): void {
    const step = this.step(key);
    const result: Outcome<unknown> | { readonly state: 'already'; readonly target: unknown } =
      outcome;
    if (result.state === 'already') {
      // Seen before the commit, or by the gate between the commit and the request. Only this process
      // can know that nothing went out after it.
      const nothing_went_out =
        step.state === 'waiting' || (step.state === 'sent' && this.committed.has(nameOf(key)));
      if (!nothing_went_out || !['turn_on', 'turn_off'].includes(step.action))
        throw new RecordsError('Only turning on or off, before anything went out, needs nothing.');
      this.checkCurrent(key);
      this.writeStep(key, { state: 'done', target: result.target, facts: step.facts });
      this.update(`UPDATE steps SET sent_at = NULL WHERE ${STEP}`, ...keyOf(key));
      this.committed.delete(nameOf(key));
      return;
    }
    if (step.state !== 'sent' && step.state !== 'unknown')
      throw new RecordsError('Only a step that was sent, or is unknown, can be settled.');
    switch (result.state) {
      case 'done':
        this.writeStep(key, { state: 'done', target: step.target, facts: result.value });
        if (step.action === 'make_account') this.made.push(keyFields(key));
        break;
      case 'refused':
        // "Refused" allows another try, and a later read cannot show that (D; 4.1, 6).
        if (step.state === 'unknown')
          throw new RecordsError('A step that is unknown cannot become refused.');
        // Only the process that sent it can have seen a clear no.
        if (!this.committed.has(nameOf(key)))
          throw new RecordsError('Only the process that sent a step can settle it as refused.');
        this.writeStep(key, { ...step, state: 'refused', code: result.refusal.code });
        break;
      case 'not_done': {
        const { refusal } = result;
        const facts =
          refusal.code === 'changed' && (step.action === 'turn_on' || step.action === 'turn_off')
            ? { ...step.facts, is_on: refusal.facts.is_on }
            : step.facts;
        this.writeStep(key, { ...step, state: 'not_done', code: refusal.code, facts });
        break;
      }
      case 'unknown':
        this.writeStep(key, { ...step, state: 'unknown', code: result.refusal.code });
        break;
      default:
        throw new RecordsError('A step that was not sent is put back, not settled.');
    }
    this.committed.delete(nameOf(key));
  }

  /** Writes the state with the columns that belong to it. `sent_at` stays as it is. */
  private writeStep(
    key: StepKey,
    step: {
      readonly state: 'done' | 'refused' | 'unknown' | 'not_done';
      readonly target: unknown;
      readonly facts: unknown;
      readonly code?: string | null;
    },
  ): void {
    this.update(
      `UPDATE steps SET state = ?, target = ?, facts = ?, code = ?, settled_at = ? WHERE ${STEP}`,
      step.state,
      readableJson(step.target),
      readableJson(step.facts),
      step.code ?? null,
      step.state === 'unknown' ? null : now(),
      ...keyOf(key),
    );
  }

  putBack(step: StepRef, because: NothingSent): void {
    if (because.state !== 'not_sent' && because.state !== 'nothing_sent')
      throw new RecordsError('Only an answer that says nothing was sent puts a step back.');
    if (this.step(step).state !== 'sent')
      throw new RecordsError('Only a step that is sent can be put back.');
    // An older reference speaks of an older commit. After a restart there is none at all.
    if (this.committed.get(nameOf(step)) !== step)
      throw new RecordsError('Only the reference of the last commit can put a step back.');
    this.update(
      `UPDATE steps SET state = 'waiting', target = NULL, encrypted = NULL, sent_at = NULL
       WHERE ${STEP}`,
      ...keyOf(step),
    );
    this.committed.delete(nameOf(step));
  }

  refuseMessage<A extends MessageAction>(
    key: StepKey,
    target: StepTargets[A],
    refusal: Refusal<NotSentCode>,
  ): void {
    const step = this.step(key);
    if (step.state !== 'waiting' || !MESSAGES.includes(step.action))
      throw new RecordsError('Only a message that still waits can be refused by a check.');
    this.checkCurrent(key);
    this.writeStep(key, { state: 'not_done', target, facts: step.facts, code: refusal.code });
  }

  saveStepFacts<A extends StepAction>(key: StepKey, facts: StepFacts[A]): void {
    this.update(`UPDATE steps SET facts = ? WHERE ${STEP}`, readableJson(facts), ...keyOf(key));
  }

  // --- the account that was changed, and its login ---------------------------------------------

  adoptMadeAccount(key: StepKey, made: Target<'jellyfin'>): AccountId<'jellyfin'> {
    const step = this.step(key);
    const login = this.stepLogin(key);
    if (step.action !== 'make_account' || step.target === null || !login)
      throw new RecordsError('This step has made no account that is still to be taken over.');
    if (made.server !== 'jellyfin' || made.server_id !== step.target.server_id)
      throw new RecordsError('The account is on another server than the step.');
    if (made.name !== step.target.name)
      throw new RecordsError('The account has another name than the one that was to be made.');
    const { person_id, finished_at } = this.oneWork(key.work_id);
    // A make that was left, or whose server was forgotten, is never settled again (D): an answer
    // that comes very late must not bring the account back.
    if (finished_at !== null)
      throw new RecordsError('This work has ended: its make is not taken over any more.');
    const known = this.accountId<'jellyfin'>(made);
    const linked = known && this.account(known)!.person_id;
    if (linked !== null && linked !== person_id)
      throw new RecordsError('This account is linked to somebody else.');
    this.run(
      `INSERT INTO accounts (server, server_id, account_id, name, person_id, slot, linked_by, is_on,
         protected, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, 'made', 1, 0, ?)
       ON CONFLICT (server, server_id, account_id) DO UPDATE SET name = excluded.name,
         person_id = excluded.person_id, slot = excluded.slot, linked_by = 'made',
         set_up_at = NULL`,
      made.server,
      made.server_id,
      made.account_id,
      made.name,
      person_id,
      step.target.slot,
      now(),
    );
    const id = this.accountId<'jellyfin'>(made)!;
    this.run(
      `INSERT INTO logins (account_id, encrypted, state, changed_at) VALUES (?, ?, 'held', ?)`,
      id,
      this.vault.seal(place.login(id), login),
      now(),
    );
    // Every attempt had the same password, so it is cleared from all of them.
    this.run('UPDATE steps SET encrypted = NULL WHERE work_id = ? AND n = ?', key.work_id, key.n);
    this.adopted.push(keyFields(key));
    return id;
  }

  setAccountSetUp(id: AccountId<'jellyfin'>, at: Time): void {
    this.update("UPDATE accounts SET set_up_at = ? WHERE id = ? AND server = 'jellyfin'", at, id);
  }

  setAccountOn(id: AccountId, on: OnState): void {
    this.update(
      'UPDATE accounts SET is_on = ?, off_by = ?, off_at = ? WHERE id = ?',
      yesNo(on.is_on),
      on.off_by,
      on.off_at,
      id,
    );
  }

  saveCopy(id: AccountId<'jellyfin'>, copy: StoredCopy): void {
    this.update(
      "UPDATE accounts SET copy_facts = ? WHERE id = ? AND server = 'jellyfin'",
      readableJson(copy),
      id,
    );
    if (copy.end === 'clean')
      this.update(
        'UPDATE accounts SET copied_from = ?, copied_at = ? WHERE id = ?',
        readableJson(copy.from),
        copy.at,
        id,
      );
  }

  setLoginState(id: AccountId<'jellyfin'>, state: LoginState): void {
    this.update(
      'UPDATE logins SET state = ?, changed_at = ? WHERE account_id = ?',
      state,
      now(),
      id,
    );
  }

  deleteLogin(id: AccountId<'jellyfin'>, settled: LoginSettled): void {
    if (settled.how === 'delivered') {
      const step = this.step(settled.step);
      if (
        !settled.message_id ||
        step.action !== 'send_login' ||
        (step.state !== 'sent' && step.state !== 'done') ||
        this.accountId(step.target.account) !== id
      )
        throw new RecordsError('This message did not deliver the login of this account.');
    }
    this.update('DELETE FROM logins WHERE account_id = ?', id);
  }

  addHistory(line: NewHistoryLine): void {
    this.run(
      'INSERT INTO history (at, person_id, code, facts) VALUES (?, ?, ?, ?)',
      now(),
      line.person_id,
      line.code,
      readableJson(line.facts),
    );
  }

  /**
   * Our own records only (E). DECISION: any open work or waiting last copy refuses it, not only work
   * that names this server, because that is the wider of the two readings and loses nothing.
   */
  forgetServer<S extends MediaServer>(
    server: S,
    id: ServerId<S>,
  ): Result<{ readonly accounts: number }, 'still_connected' | 'busy' | 'wrong_server'> {
    const setting = this.setting(server);
    if (setting.server_id === null || setting.server_id !== id)
      return { ok: false, refusal: refuse('wrong_server', { server }) };
    if (setting.state === 'connected') return { ok: false, refusal: refuse('still_connected') };
    const open = this.firstWork(`(${OPEN} OR ${LAST_COPY})`);
    if (open) return { ok: false, refusal: refuse('busy', { work_id: open.id }) };
    // Their links are in the same rows; logins and refused guesses go with them.
    const accounts = this.run(
      'DELETE FROM accounts WHERE server = ? AND server_id = ?',
      server,
      id,
    );
    this.shortenDecreases();
    // What was last read of it, and why a reading failed, is about that server too: the next one
    // starts as never read.
    this.run('DELETE FROM readings WHERE service = ?', server);
    if (server === 'jellyfin')
      // The template was an account of that server.
      this.writeSetting('jellyfin', {
        ...this.setting('jellyfin'),
        state: 'not_connected',
        server_id: null,
        template_id: null,
      });
    else
      this.writeSetting('emby', {
        ...this.setting('emby'),
        state: 'not_connected',
        server_id: null,
      });
    return { ok: true, value: { accounts } };
  }
}

/** The slot of each new account in the list that was asked for, by its place there. */
function asksToMake(work: Work): readonly (Slot | null)[] {
  if (work.kind === 'make') return work.facts.asked.accounts.map((account) => account.slot);
  if (work.kind === 'move')
    return work.facts.asked.pairs.map(({ jellyfin }) =>
      typeof jellyfin === 'object' ? jellyfin.slot : null,
    );
  return [];
}

function frozen<T>(value: T): T {
  if (typeof value === 'object' && value !== null) Object.values(value).forEach(frozen);
  return Object.freeze(value);
}

const keyFields = ({ work_id, n, attempt }: StepKey): StepKey => ({ work_id, n, attempt });

/**
 * Whether a repeated `request_id` asks for the same (D). `because` is left out: the server works it
 * out from the present state, so the browser's second try can get another one.
 */
function sameContent(earlier: Work, work: NewWork): boolean {
  if (earlier.kind !== work.kind) return false;
  const asked = ({ because: _, ...rest }: WorkAsked[WorkKind] & { because?: unknown }) => rest;
  return isDeepStrictEqual(asked(earlier.facts.asked), asked(work.asked));
}
