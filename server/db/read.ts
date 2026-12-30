import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type {
  Account,
  Connections,
  Login,
  Person,
  Reading,
  RecordsRead,
  RecordsView,
  SettingValues,
  Step,
  StepKey,
  Work,
} from '../contracts.js';
import type {
  AccountId,
  HistoryLine,
  MediaServer,
  PersonId,
  Service,
  SettingName,
  WorkId,
} from '../http/answers.js';
import { SERVICES } from '../http/answers.js';
import { nameKey } from '../identity.js';
import { plainId } from '../names.js';
import {
  ACCOUNTS,
  accountFrom,
  ANSWERS,
  answerFrom,
  HISTORY,
  historyFrom,
  LOGINS,
  loginFrom,
  NOT_THEIRS,
  notTheirsFrom,
  PEOPLE,
  personFrom,
  READINGS,
  readingFrom,
  STEPS,
  stepFrom,
  WORK,
  workFrom,
  type Row,
} from './rows.js';
import { place, RecordsError, type Vault } from './vault.js';

/** How many history lines are read at a time while a name is looked for. */
const HISTORY_PAGE = 500;

/** Everything that reads the records (C). `RecordsChange` has it too, inside its transaction. */
export class RecordsReader implements RecordsRead {
  constructor(
    protected readonly db: DatabaseSync,
    protected readonly vault: Vault,
  ) {}

  protected row(sql: string, ...values: SQLInputValue[]): Row | undefined {
    return this.db.prepare(sql).get(...values);
  }
  protected rows<T>(from: (row: Row) => T, sql: string, ...values: SQLInputValue[]): readonly T[] {
    return this.db
      .prepare(sql)
      .all(...values)
      .map(from);
  }

  setting<N extends SettingName>(name: N): SettingValues[N] {
    const row = this.row('SELECT encrypted FROM settings WHERE name = ?', name);
    if (!row) throw new RecordsError('A setting is missing from the database.');
    return this.vault.open(place.setting(name), row.encrypted as Uint8Array);
  }

  connections(): Connections {
    const { state, url, key, server_id } = this.setting('jellyfin');
    return {
      jellyfin: { state, url, key, server_id } as Connections['jellyfin'],
      emby: this.setting('emby'),
      discord: this.setting('discord'),
    };
  }

  view(): RecordsView {
    const jellyfin = this.setting('jellyfin');
    const discord = this.setting('discord');
    const accounts = this.rows(accountFrom, `${ACCOUNTS} ORDER BY id`);
    // Its ID may be saved with dashes, and Jellyfin lists it without.
    const chosen = jellyfin.template_id === null ? null : plainId(jellyfin.template_id);
    const template = accounts.find(
      (account) =>
        account.server === 'jellyfin' &&
        account.server_id === jellyfin.server_id &&
        plainId(account.account_id) === chosen,
    );
    const readings: Record<Service, Reading | null> = { discord: null, emby: null, jellyfin: null };
    for (const service of SERVICES)
      readings[service] =
        this.rows(readingFrom, `${READINGS} WHERE service = ?`, service)[0] ?? null;
    return {
      settings: {
        plans: this.setting('plans'),
        switches: this.setting('switches'),
        jellyfin: {
          connected: jellyfin.state === 'connected',
          // Off or missing at the last reading is not usable (H). Before the first reading nothing
          // is known against it.
          template_id:
            template && (!template.is_on || template.missing_since !== null)
              ? null
              : jellyfin.template_id,
          chosen_template_id: jellyfin.template_id,
        },
        emby: { connected: this.setting('emby').state === 'connected' },
        discord: { on: discord.on, server_id: discord.server_id },
      },
      people: this.rows(personFrom, `${PEOPLE} ORDER BY id`),
      accounts,
      not_theirs: this.rows(notTheirsFrom, `${NOT_THEIRS} ORDER BY account_id, person_id`),
      answers: this.rows(answerFrom, `${ANSWERS} ORDER BY person_id, question, fact`),
      readings,
      work: this.rows(workFrom, `${WORK} ORDER BY id`),
      steps: this.rows(stepFrom, `${STEPS} ORDER BY work_id, n, attempt`),
      logins: this.rows(loginFrom, `${LOGINS} ORDER BY account_id`),
    };
  }

  person(id: PersonId): Person | null {
    return this.rows(personFrom, `${PEOPLE} WHERE id = ?`, id)[0] ?? null;
  }
  account<S extends MediaServer>(id: AccountId<S>): Extract<Account, { server: S }> | null {
    const found = this.rows(accountFrom, `${ACCOUNTS} WHERE id = ?`, id)[0] ?? null;
    return found as Extract<Account, { server: S }> | null;
  }
  work(id: WorkId): Work | null {
    return this.rows(workFrom, `${WORK} WHERE id = ?`, id)[0] ?? null;
  }
  steps(id: WorkId): readonly Step[] {
    return this.rows(stepFrom, `${STEPS} WHERE work_id = ? ORDER BY n, attempt`, id);
  }

  login(id: AccountId<'jellyfin'>): Login | null {
    const row = this.row('SELECT encrypted FROM logins WHERE account_id = ?', id);
    return row ? this.vault.open(place.login(id), row.encrypted as Uint8Array) : null;
  }
  stepLogin(key: StepKey): Login | null {
    const row = this.row(
      'SELECT encrypted FROM steps WHERE work_id = ? AND n = ? AND attempt = ?',
      key.work_id,
      key.n,
      key.attempt,
    );
    return row?.encrypted ? this.vault.open(place.step(key), row.encrypted as Uint8Array) : null;
  }

  /**
   * DECISION: "names" are the names in the line itself and the present names of its person, so that
   * a line without a name, such as "free access given", is found too. They are compared with
   * `nameKey`, which SQLite does not have, so the lines are read page by page.
   */
  history(query: Parameters<RecordsRead['history']>[0]): readonly HistoryLine[] {
    const wanted = query.find === null ? '' : nameKey(query.find.trim());
    const people = new Map<PersonId, boolean>();
    const fits = (line: HistoryLine) => {
      if (!wanted) return true;
      if (namesIn(line).some((name) => nameKey(name).includes(wanted))) return true;
      if (line.person_id === null) return false;
      const known = people.get(line.person_id);
      if (known !== undefined) return known;
      const person = this.person(line.person_id);
      const fit = [person?.name, person?.nickname, person?.display_name].some(
        (name) => !!name && nameKey(name).includes(wanted),
      );
      people.set(line.person_id, fit);
      return fit;
    };
    const found: HistoryLine[] = [];
    let before: number = query.before ?? Number.MAX_SAFE_INTEGER;
    while (found.length < query.limit) {
      const page = this.rows(
        historyFrom,
        `${HISTORY} WHERE id < ? AND (? IS NULL OR person_id = ?) ORDER BY id DESC LIMIT ?`,
        before,
        query.person_id,
        query.person_id,
        HISTORY_PAGE,
      );
      for (const line of page) if (found.length < query.limit && fits(line)) found.push(line);
      if (page.length < HISTORY_PAGE) break;
      before = page.at(-1)!.id;
    }
    return found;
  }
}

/** The names of people and accounts in a line. `plan_changed` has names of plans, not of anybody. */
function namesIn(line: HistoryLine): readonly string[] {
  switch (line.code) {
    case 'plan_changed':
      return [];
    case 'history_copied':
      return [line.facts.from.account, line.facts.to.account];
    default:
      return Object.entries(line.facts)
        .filter(([field]) => ['name', 'was', 'account'].includes(field))
        .map(([, name]) => String(name));
  }
}
