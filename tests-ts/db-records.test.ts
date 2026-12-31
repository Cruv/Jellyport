import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  AccountRead,
  FileId,
  NewWork,
  NothingSent,
  Occasion,
  PersonRead,
  Reading,
  Records,
  RecordsChange,
  StepFacts,
  StepRef,
  StepTargets,
  StoredCopy,
  Target,
  Work,
} from '../server/contracts.js';
import { openRecords } from '../server/db/index.js';
import { MIGRATIONS, type Migration } from '../server/db/migrations.js';
import { openDataFolder } from '../server/db/open.js';
import {
  KEEP,
  LOGIN_STATES,
  MEDIA_SERVERS,
  OFF_BY,
  SERVICES,
  SETTING_NAMES,
  STEP_ACTIONS,
  STEP_STATES,
  WAITS_FOR,
  WORK_KINDS,
  WORK_STATES,
  type AccountId,
  type DiscordId,
  type PersonId,
  type PlanId,
  type Secret,
  type ServerAccountId,
  type ServerId,
  type Slot,
  type WorkId,
} from '../server/http/answers.js';
import { refuse } from '../server/refuse.js';

let folder: string;
let records: Records;
beforeEach(async () => {
  folder = mkdtempSync(join(tmpdir(), 'jellyport-records-'));
  records = await openRecords({ data_dir: folder, observe_only: false });
});
afterEach(() => {
  records.close();
  rmSync(folder, { recursive: true, force: true });
});
async function restart(observe_only = false) {
  records.close();
  records = await openRecords({ data_dir: folder, observe_only });
}

const AT = '2026-10-01T00:00:00.000Z';
const LATER = '2026-10-02T00:00:00.000Z';
const FIRST = AT as Occasion;
const SECOND = LATER as Occasion;
const EMBY = 'emby-server' as ServerId<'emby'>;
const JELLYFIN = 'jellyfin-server' as ServerId<'jellyfin'>;
const PASSWORD = 'invented-password-1' as Secret;

function member(discord_id: string, more: Partial<Omit<PersonRead, 'discord_id'>> = {}) {
  return {
    discord_id: discord_id as DiscordId,
    name: `name-${discord_id}`,
    nickname: null,
    display_name: null,
    joined_at: AT,
    name_changed_at: null,
    in_server: true,
    roles: ['77' as DiscordId],
    plan: null,
    plan_was: null,
    plan_smaller: false,
    plan_smaller_accounts: null,
    plan_changed_at: null,
    qualifies: false,
    qualifies_changed_at: null,
    ever_qualified: false,
    ...more,
  };
}
function seen(server: 'emby' | 'jellyfin', account: string, more: Partial<AccountRead> = {}) {
  return {
    server,
    server_id: server === 'emby' ? EMBY : JELLYFIN,
    account_id: account,
    name: `account-${account}`,
    protected: false,
    last_seen_at: AT,
    missing_since: null,
    is_on: true,
    ...more,
  } as AccountRead;
}
const addMember = (id = '1', more: Parameters<typeof member>[1] = {}) =>
  records.change((change) => change.readPerson(member(id, more)));
const addAccount = (server: 'emby' | 'jellyfin', id: string, more: Partial<AccountRead> = {}) =>
  records.change((change) => change.readAccount(seen(server, id, more)));

const make = (person_id: PersonId, request_id = 'request', slot: Slot = 1): NewWork => ({
  person_id,
  kind: 'make',
  asked: { accounts: [{ slot, typed_name: null }] },
  by: 'owner',
  request_id,
});
const automatic = (
  person_id: PersonId,
  kind: 'make' | 'turn_off',
  occasion: Occasion,
  held = false,
): NewWork =>
  kind === 'make'
    ? { person_id, kind, asked: { accounts: [] }, by: 'automatic', occasion, held }
    : {
        person_id,
        kind,
        asked: { accounts: [], because: 'plan' },
        by: 'automatic',
        occasion,
        held,
      };
function create(work: NewWork): Work {
  const created = records.change((change) => change.createWork(work));
  if (created.how !== 'created') throw new Error(`Expected new work, got ${created.how}.`);
  return created.work;
}
const stopIt = (id: WorkId) =>
  records.change((change) =>
    change.endWork(id, { state: 'stopped', refusal: refuse('no_template') }),
  );

const RUNNING = { state: 'running', waits_for: null, code: null, finished_at: null } as const;
const run = (id: WorkId) => records.change((change) => change.moveWork(id, RUNNING));

/** Running work with one step of the given kind that waits. */
function waiting<A extends 'make_account' | 'turn_off' | 'send_login' | 'copy' | 'apply_template'>(
  action: A,
  person = addMember(),
) {
  const work = create(make(person, `request-${action}`));
  const key = { work_id: work.id, n: 0, attempt: 1 };
  records.change((change) => {
    change.moveWork(work.id, RUNNING);
    change.addStep(key, action, FACTS[action]);
  });
  return { person, work, key };
}
const NAME = 'new-account';
const TARGET: Target<'jellyfin'> = {
  server: 'jellyfin',
  server_id: JELLYFIN,
  account_id: 'made-1' as ServerAccountId<'jellyfin'>,
  name: NAME,
};
const FACTS: { [A in keyof StepFacts]: StepFacts[A] } = {
  make_account: { item: 0, absent_at: null, made: null },
  apply_template: { item: 0, planned: null },
  turn_off: { item: 0, planned: null, is_on: null },
  turn_on: { item: 0, planned: null, is_on: null },
  copy: { item: 0, copy: null },
  send_login: { item: 0, message_id: null },
  send_emby_off: { item: 0, message_id: null },
};
const makeTarget = (slot: Slot = 1, name = NAME): StepTargets['make_account'] => ({
  server: 'jellyfin',
  server_id: JELLYFIN,
  slot,
  name,
});
const sendMake = (change: RecordsChange, key: StepRef | typeof KEY, password = PASSWORD) =>
  change.markSent<'make_account'>({
    key,
    action: 'make_account',
    target: makeTarget(),
    facts: FACTS.make_account,
    login: { name: NAME, password },
  });
const sendOff = (change: RecordsChange, key: typeof KEY) =>
  change.markSent<'turn_off'>({
    key,
    action: 'turn_off',
    target: TARGET,
    facts: FACTS.turn_off,
    login: null,
  });
/** The one forged proof of this file: an equal copy, made to see that it is refused. */
const forged = (step: StepRef) => ({ ...step }) as unknown as StepRef;
declare const KEY: { work_id: WorkId; n: number; attempt: number };
const NOT_SENT = { state: 'not_sent', refusal: refuse('observe_only') } as const;
const UNKNOWN = { state: 'unknown', refusal: refuse('result_unknown') } as const;
const stepOf = (key: typeof KEY) =>
  records.steps(key.work_id).find((step) => step.n === key.n && step.attempt === key.attempt)!;

/** Opens the file a second time, as only a mistake in our own code could. */
function raw<T>(use: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(folder, 'jellyport-1.db'));
  try {
    return use(db);
  } finally {
    db.close();
  }
}

/** The connection of the records themselves, for what only it can show. */
const connection = () => (records as unknown as { db: DatabaseSync }).db;

describe('the database', () => {
  it('has a commit on the disk before it goes on, and its files private at every start', async () => {
    const database = join(folder, 'jellyport-1.db');
    for (const name of [database, join(folder, 'jellyport-1.key')]) chmodSync(name, 0o644);
    await restart();
    const pragma = (name: string) =>
      Object.values(connection().prepare(`PRAGMA ${name}`).get()!)[0];
    // FULL. With less, a power cut can take back the `sent` of a request that went out.
    expect(pragma('synchronous')).toBe(2);
    expect(pragma('journal_mode')).toBe('wal');
    expect(pragma('foreign_keys')).toBe(1);
    expect(pragma('busy_timeout')).toBe(5000);
    for (const name of [database, join(folder, 'jellyport-1.key')])
      expect(statSync(name).mode & 0o777).toBe(0o600);
  });

  it('has exactly the tables and columns of the design', () => {
    const tables = raw((db) =>
      Object.fromEntries(
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite%'",
          )
          .all()
          .map(({ name }) => [
            name,
            db
              .prepare(`SELECT name FROM pragma_table_info('${String(name)}')`)
              .all()
              .map((column) => column.name)
              .join(' '),
          ]),
      ),
    );
    expect(tables).toEqual({
      settings: 'name encrypted',
      people:
        'id discord_id name nickname display_name joined_at name_changed_at in_server roles keep plan plan_was plan_smaller plan_smaller_accounts plan_changed_at qualifies qualifies_changed_at ever_qualified created_at request_id',
      accounts:
        'id server server_id account_id name person_id slot linked_by set_up_at is_on off_by off_at protected last_seen_at missing_since copied_from copied_at copy_facts',
      not_theirs: 'account_id person_id',
      answers: 'person_id question fact at',
      readings: 'service scope started_at finished_at baseline_at first_at code',
      work: 'id request_id person_id kind by occasion state waits_for code facts created_at finished_at',
      steps: 'work_id n attempt action target state code facts encrypted sent_at settled_at',
      logins: 'account_id encrypted state changed_at',
      history: 'id at person_id code facts',
      saved_state: 'name encrypted',
    });
  });

  it('knows every value of the shared lists', () => {
    const sql = raw((db) =>
      db
        .prepare('SELECT sql FROM sqlite_master WHERE sql IS NOT NULL')
        .all()
        .map((row) => row.sql)
        .join('\n'),
    );
    for (const value of [
      ...[KEEP, LOGIN_STATES, MEDIA_SERVERS, OFF_BY, SERVICES, SETTING_NAMES, STEP_ACTIONS],
      ...[STEP_STATES, WAITS_FOR, WORK_KINDS, WORK_STATES],
    ].flat())
      expect(sql).toContain(`'${value}'`);
  });

  it('refuses two people for one account, two accounts in one slot, and a wrong slot', () => {
    const [one, two] = [addMember('1'), addMember('2')];
    const [first, second] = [addAccount('jellyfin', 'a'), addAccount('jellyfin', 'b')];
    const emby = addAccount('emby', 'a');
    records.change((change) => {
      change.linkAccount(first, one, 1);
      change.linkAccount(emby, one, 1);
    });
    expect(() => records.change((change) => change.linkAccount(first, two, 1))).toThrow(
      /linked to somebody else/,
    );
    expect(() => records.change((change) => change.linkAccount(second, one, 1))).toThrow(/UNIQUE/);
    for (const slot of [0, 4, 1.5, Number.NaN])
      expect(() =>
        records.change((change) => change.linkAccount(second, two, slot as Slot)),
      ).toThrow();
    expect(records.account(first)).toMatchObject({ person_id: one, slot: 1, linked_by: 'owner' });
    expect(records.account(second)).toMatchObject({ person_id: null, slot: null, linked_by: null });
  });

  it('refuses a second piece of work for one person, kind and occasion by itself', () => {
    const person = addMember();
    const work = create(automatic(person, 'make', FIRST));
    raw((db) => {
      const insert = db.prepare(
        `INSERT INTO work (request_id, person_id, kind, "by", occasion, state, facts, created_at)
         VALUES (?, ?, ?, 'automatic', ?, 'waiting', '{}', ?)`,
      );
      expect(() => insert.run('another', person, 'make', FIRST, AT)).toThrow(/UNIQUE/);
      insert.run('another', person, 'turn_off', FIRST, AT);
      insert.run('a third', person, 'make', SECOND, AT);
    });
    expect(records.work(work.id)).toEqual(work);
  });

  it('never uses an ID again after a row was deleted', () => {
    const person = addMember();
    const account = addAccount('emby', 'a');
    raw((db) => db.prepare('DELETE FROM accounts WHERE id = ?').run(account));
    expect(addAccount('emby', 'b')).toBeGreaterThan(account);
    expect(person).toBe(1);
  });
});

describe('one transaction', () => {
  /** A function of the change that fails after its first write, and a caller that goes on. */
  const caught = (first: (change: RecordsChange) => unknown) => {
    let later: unknown;
    const change = () =>
      records.change((inside) => {
        let error: unknown;
        try {
          first(inside);
        } catch (thrown) {
          error = thrown;
        }
        expect(error).toBeInstanceOf(Error);
        try {
          inside.addPerson('After the error', null);
        } catch (thrown) {
          later = thrown;
        }
      });
    return { change, later: () => later };
  };

  it('is over with the first error, also if the caller catches it: taking an account over', () => {
    const first = waiting('make_account');
    records.change((change) => {
      sendMake(change, first.key);
      change.settleStep<'make_account'>(first.key, { state: 'done', value: FACTS.make_account });
      change.adoptMadeAccount(first.key, TARGET);
      change.endWork(first.work.id, { state: 'done', code: null });
    });
    // The second make is answered with the account of the first, which already has a login.
    const work = create(make(first.person, 'second', 2));
    const key = { work_id: work.id, n: 0, attempt: 1 };
    run(work.id);
    records.change((change) => {
      change.addStep(key, 'make_account', FACTS.make_account);
      change.markSent<'make_account'>({
        key,
        action: 'make_account',
        target: makeTarget(2),
        facts: FACTS.make_account,
        login: { name: NAME, password: PASSWORD },
      });
    });
    const before = records.view();
    const { change, later } = caught((inside) => inside.adoptMadeAccount(key, TARGET));
    expect(change).toThrow(/UNIQUE constraint failed: logins/);
    expect(later()).toMatchObject({ message: expect.stringMatching(/has failed/) });
    expect(records.view()).toEqual(before);
  });

  it('is over with the first error, also if the caller catches it: creating work', () => {
    const person = addMember();
    create(automatic(person, 'turn_off', FIRST, true));
    const before = records.view();
    const asked = { accounts: [{ slot: 1, typed_name: null, token: 'x' }] };
    const work = { ...make(person), asked } as unknown as NewWork;
    const { change, later } = caught((inside) => inside.createWork(work));
    expect(change).toThrow(/cannot hold a password/);
    expect(later()).toBeInstanceOf(Error);
    expect(records.view()).toEqual(before);
  });

  it('is over with the first error, also if SQLite ended the transaction by itself', () => {
    const { key, person } = waiting('turn_off');
    // As a full disk does: SQLite rolls the whole transaction back and goes on without one.
    raw((db) =>
      db.exec(`CREATE TRIGGER full_disk BEFORE INSERT ON history
        BEGIN SELECT RAISE(ROLLBACK, 'the disk is full'); END`),
    );
    const before = records.view();
    const change = () =>
      records.change((inside) => {
        try {
          inside.addHistory({ person_id: person, code: 'keep_changed', facts: { keep: 'free' } });
        } catch {
          // The caller goes on.
        }
        sendOff(inside, key);
      });
    expect(change).toThrow('the disk is full');
    expect(records.view()).toEqual(before);
    raw((db) => db.exec('DROP TRIGGER full_disk'));
    records.change((inside) => sendOff(inside, key));
    expect(stepOf(key).state).toBe('sent');
  });

  it('refuses a list that holds a promise', async () => {
    const late: Promise<unknown>[] = [];
    const add = async (change: RecordsChange, name: string) => {
      change.addPerson(name, null);
      await Promise.resolve();
      change.addPerson(`${name} again`, null);
    };
    const all = (change: RecordsChange) =>
      ['One', 'Two'].map((name) => (late.push(add(change, name)), late.at(-1)));
    expect(() => records.change(all)).toThrow(/cannot wait/);
    for (const promise of late) await expect(promise).rejects.toThrow(/change is over/);
    expect(() => records.change((change) => [1, [add(change, 'Three')]])).toThrow(/cannot wait/);
    expect(records.view().people).toEqual([]);
    expect(records.change(() => [1, 'two', null])).toEqual([1, 'two', null]);
  });

  it('keeps other writers out from its first moment', () => {
    records.change((change) => {
      expect(() => raw((db) => db.exec('BEGIN IMMEDIATE'))).toThrow(/locked/);
      change.addPerson('Somebody', null);
    });
    raw((db) => db.exec('BEGIN IMMEDIATE; ROLLBACK'));
  });

  it('is one moment for reading everything too', () => {
    const person = addMember();
    const db = connection();
    const prepare = db.prepare.bind(db);
    let reads = 0;
    db.prepare = (sql) => {
      // Another program writes between the first read and the second.
      if (++reads === 2)
        raw((other) => other.prepare("UPDATE people SET keep = 'free' WHERE id = ?").run(person));
      return prepare(sql);
    };
    expect(records.view().people[0]!.keep).toBe('plan');
    expect(reads).toBeGreaterThan(5);
    expect(records.view().people[0]!.keep).toBe('free');
  });

  it('saves everything or nothing', () => {
    const person = addMember();
    const before = records.view();
    expect(() =>
      records.change((change) => {
        const created = change.createWork(make(person));
        if (created.how !== 'created') throw new Error('Expected new work.');
        const key = { work_id: created.work.id, n: 0, attempt: 1 };
        change.addStep(key, 'make_account', FACTS.make_account);
        change.moveWork(key.work_id, RUNNING);
        sendMake(change, key);
        change.linkAccount(change.readAccount(seen('emby', 'a')), person, 1);
        change.addHistory({ person_id: person, code: 'keep_changed', facts: { keep: 'free' } });
        change.linkAccount(99 as AccountId, person, 2);
      }),
    ).toThrow(/no such row/);
    expect(records.view()).toEqual(before);
    expect(records.history({ before: null, person_id: null, find: null, limit: 9 })).toEqual([]);
  });

  it('rolls back and refuses a function that returns a promise, also through a helper', async () => {
    const helper = (write: (change: RecordsChange) => void) => records.change(write);
    let late: Promise<unknown> | undefined;
    const waits = (change: RecordsChange) => {
      const run = async () => {
        change.addPerson('Before the wait', null);
        await Promise.resolve();
        change.addPerson('After the wait', null);
      };
      return (late = run());
    };
    expect(() => helper(waits)).toThrow(/cannot wait/);
    await expect(late).rejects.toThrow(/change is over/);
    const thenable = () => ({ then: () => undefined }) as unknown;
    expect(() => records.change<unknown>(thenable)).toThrow(/cannot wait/);
    expect(records.view().people).toEqual([]);
    // The next change works as ever.
    expect(addMember()).toBeGreaterThan(0);
  });

  it('gives an object that refuses every call once the transaction is over', () => {
    let failed: RecordsChange | undefined;
    const kept = records.change((change) => change);
    expect(() =>
      records.change((change) => {
        failed = change;
        throw new Error('failed');
      }),
    ).toThrow('failed');
    for (const change of [kept, failed!]) {
      expect(() => change.addPerson('Late', null)).toThrow(/change is over/);
      expect(() => change.view()).toThrow(/change is over/);
      expect(() => change.setting('plans')).toThrow(/change is over/);
    }
    expect(records.view().people).toEqual([]);
  });

  it('does not begin inside another one', () => {
    expect(() =>
      records.change((change) => {
        change.addPerson('Outer', null);
        records.change((inner) => inner.addPerson('Inner', null));
      }),
    ).toThrow(/inside another/);
    expect(records.view().people).toEqual([]);
  });
});

describe('settings', () => {
  const emby = { state: 'connected', url: 'http://emby.test', key: 'emby-key' as Secret } as const;

  it('come back as they were saved, also after a restart', async () => {
    const plans = {
      required_role_ids: ['5' as DiscordId],
      plans: [{ id: 'sloop' as PlanId, name: "Sloop '; --", role_id: null, slots: 2 as Slot }],
    };
    records.change((change) => {
      change.saveSetting('plans', plans);
      change.saveSetting('emby', { ...emby, server_id: EMBY });
    });
    await restart();
    expect(records.setting('plans')).toEqual(plans);
    expect(records.connections()).toEqual({
      emby: { ...emby, server_id: EMBY },
      jellyfin: { state: 'not_connected', url: null, key: null, server_id: null },
      discord: { on: false, token: null, application_id: null, server_id: null },
    });
  });

  it('never let go of a known server ID, or of what the first start found', () => {
    records.change((change) => change.saveSetting('emby', { ...emby, server_id: EMBY }));
    for (const server_id of [null, 'another' as ServerId<'emby'>])
      expect(() =>
        records.change((change) =>
          change.saveSetting('emby', {
            url: null,
            key: null,
            state: 'not_connected',
            server_id,
          }),
        ),
      ).toThrow(/server ID/);
    const name = 'first_start' as 'signin';
    expect(() =>
      records.change((change) => change.saveSetting(name, { state: 'pending' })),
    ).toThrow(/never changed/);
  });

  it('are an error if a row is damaged, or belongs to another name', () => {
    raw((db) =>
      db.exec(
        "UPDATE settings SET encrypted = (SELECT encrypted FROM settings WHERE name = 'emby') WHERE name = 'jellyfin'",
      ),
    );
    expect(() => records.setting('jellyfin')).toThrow(/does not belong/);
    raw((db) => db.exec("UPDATE settings SET encrypted = x'00' WHERE name = 'switches'"));
    expect(() => records.setting('switches')).toThrow(/could not be decrypted/);
    raw((db) => db.exec("DELETE FROM settings WHERE name = 'plans'"));
    expect(() => records.setting('plans')).toThrow(/missing/);
  });

  it('show the template as usable only while it is, and always the one that was chosen', () => {
    const template_id = 'template' as ServerAccountId<'jellyfin'>;
    records.change((change) =>
      change.saveSetting('jellyfin', {
        state: 'connected',
        url: 'http://jellyfin.test',
        key: 'jellyfin-key' as Secret,
        server_id: JELLYFIN,
        key_name: null,
        public_url: null,
        template_id,
      }),
    );
    const shown = () => records.view().settings.jellyfin;
    expect(shown()).toEqual({ connected: true, template_id, chosen_template_id: template_id });
    addAccount('jellyfin', 'template');
    expect(shown().template_id).toBe(template_id);
    addAccount('jellyfin', 'template', { is_on: false });
    expect(shown()).toEqual({
      connected: true,
      template_id: null,
      chosen_template_id: template_id,
    });
    addAccount('jellyfin', 'template', { missing_since: LATER });
    expect(shown()).toEqual({
      connected: true,
      template_id: null,
      chosen_template_id: template_id,
    });
  });
});

describe('the template, saved with dashes', () => {
  const template_id = 'AB-CD-12' as ServerAccountId<'jellyfin'>;
  const shown = () => records.view().settings.jellyfin;
  beforeEach(() => {
    records.change((change) =>
      change.saveSetting('jellyfin', {
        state: 'connected',
        url: 'http://jellyfin.test',
        key: 'jellyfin-key' as Secret,
        server_id: JELLYFIN,
        key_name: null,
        public_url: null,
        template_id,
      }),
    );
    addAccount('jellyfin', 'abcd12');
  });

  it('is usable while its account is on', () => {
    expect(shown()).toEqual({ connected: true, template_id, chosen_template_id: template_id });
  });

  it.each<[string, Partial<AccountRead>]>([
    ['off', { is_on: false }],
    ['missing', { missing_since: LATER }],
  ])('is not usable while its account is %s, and still the one that was chosen', (_name, more) => {
    addAccount('jellyfin', 'abcd12', more);
    expect(shown()).toEqual({
      connected: true,
      template_id: null,
      chosen_template_id: template_id,
    });
  });
});

describe('people and accounts', () => {
  it('keep what a reading may not change', () => {
    const person = addMember('1');
    const account = addAccount('jellyfin', 'a');
    records.change((change) => {
      change.setKeep(person, 'free');
      change.linkAccount(account, person, 2);
      change.setAccountOn(account, { is_on: false, off_by: 'plan', off_at: AT });
    });
    const created = records.person(person)!.created_at;
    const again = { ...member('1', { name: 'Renamed', plan: 'sloop' as PlanId }), keep: 'plan' };
    expect(records.change((change) => change.readPerson(again))).toBe(person);
    expect(records.person(person)).toEqual({
      ...member('1', { name: 'Renamed', plan: 'sloop' as PlanId }),
      id: person,
      keep: 'free',
      created_at: created,
      request_id: null,
    });

    // Seen off: the reason stays. Seen on: somebody turned it on elsewhere, and the reason goes.
    expect(addAccount('jellyfin', 'a', { is_on: false, last_seen_at: LATER })).toBe(account);
    expect(records.account(account)).toMatchObject({
      person_id: person,
      slot: 2,
      off_by: 'plan',
      off_at: AT,
      last_seen_at: LATER,
    });
    addAccount('jellyfin', 'a');
    expect(records.account(account)).toMatchObject({ is_on: true, off_by: null, off_at: null });
    addAccount('jellyfin', 'a', { is_on: false });
    expect(records.account(account)).toMatchObject({ is_on: false, off_by: null, slot: 2 });
  });

  it('save that a plan got smaller with the plan change, and by no other path', async () => {
    const person = addMember('1', { plan: 'sloop' as PlanId });
    const plan = () => {
      const { plan, plan_was, plan_smaller, plan_smaller_accounts, plan_changed_at } =
        records.person(person)!;
      return { plan, plan_was, plan_smaller, plan_smaller_accounts, plan_changed_at };
    };
    const baseline = {
      plan: 'sloop',
      plan_was: null,
      plan_smaller: false,
      plan_smaller_accounts: null,
      plan_changed_at: null,
    };
    expect(plan()).toEqual(baseline);

    const smaller = {
      plan: 'dinghy' as PlanId,
      plan_was: 'sloop' as PlanId,
      plan_smaller: true,
      plan_smaller_accounts: [7, 9] as AccountId[],
      plan_changed_at: SECOND,
    };
    expect(() =>
      records.change((change) => {
        change.readPerson(member('1', smaller));
        throw new Error('failed');
      }),
    ).toThrow('failed');
    expect(plan()).toEqual(baseline);
    addMember('1', smaller);
    await restart();
    expect(plan()).toEqual(smaller);
    expect(records.view().people[0]).toMatchObject(smaller);

    // Everything else that is saved about the person or the plans leaves the five alone.
    const account = addAccount('emby', 'a');
    records.change((change) => {
      change.saveSetting('plans', {
        required_role_ids: [],
        plans: [{ id: 'dinghy' as PlanId, name: 'Dinghy', role_id: null, slots: 3 as Slot }],
      });
      change.setKeep(person, 'free');
      change.linkAccount(account, person, 1);
      change.saveAnswer({ person_id: person, question: 'lost_plan', fact: LATER, at: LATER });
      change.addPerson('Aunt', null);
    });
    create(make(person));
    expect(plan()).toEqual(smaller);

    const larger = {
      ...smaller,
      plan: 'sloop' as PlanId,
      plan_smaller: false,
      plan_smaller_accounts: null,
    };
    addMember('1', larger);
    expect(plan()).toEqual(larger);
  });

  it.each<[string, boolean, readonly AccountId[] | null]>([
    ['a decrease without its accounts', true, null],
    ['accounts without a decrease', false, [1 as AccountId]],
    ['an empty list without a decrease', false, []],
  ])('refuse %s', (_name, plan_smaller, plan_smaller_accounts) => {
    addMember('1');
    const before = records.view();
    expect(() => addMember('1', { plan_smaller, plan_smaller_accounts })).toThrow(/CHECK/);
    expect(() => addMember('2', { plan_smaller, plan_smaller_accounts })).toThrow(/CHECK/);
    expect(records.view()).toEqual(before);
  });

  it('refuse a list of a decrease that is not JSON, and keep an empty one', () => {
    const person = addMember('1', { plan_smaller: true, plan_smaller_accounts: [] });
    expect(records.person(person)!.plan_smaller_accounts).toEqual([]);
    const db = new DatabaseSync(join(folder, 'jellyport-1.db'));
    try {
      expect(() => db.exec("UPDATE people SET plan_smaller_accounts = '[1,'")).toThrow(/CHECK/);
    } finally {
      db.close();
    }
  });

  it('take an account off the list of a decrease when its link ends, wherever it stands', async () => {
    const [one, two] = [addMember('1'), addMember('2')];
    const [a, b, c] = ['a', 'b', 'c'].map((name) => addAccount('emby', name));
    const list = (person: PersonId) => records.person(person)!.plan_smaller_accounts;
    records.change((change) => {
      change.linkAccount(a!, one, 2);
      change.linkAccount(b!, one, 3);
      change.linkAccount(c!, two, 2);
    });
    addMember('1', { plan_smaller: true, plan_smaller_accounts: [a!, b!] });
    addMember('2', { plan_smaller: true, plan_smaller_accounts: [c!] });
    // Another slot of the same person is no end of the link.
    records.change((change) => change.linkAccount(a!, one, 1));
    expect(list(one)).toEqual([a, b]);

    expect(() =>
      records.change((change) => {
        change.unlinkAccount(a!);
        throw new Error('failed');
      }),
    ).toThrow('failed');
    expect(list(one)).toEqual([a, b]);
    records.change((change) => {
      change.unlinkAccount(a!);
      change.linkAccount(a!, one, 2);
    });
    expect([list(one), list(two)]).toEqual([[b], [c]]);
    records.change((change) => change.unlinkAccount(b!));
    await restart();
    // Emptied, it is still a decrease.
    expect(records.person(one)).toMatchObject({ plan_smaller: true, plan_smaller_accounts: [] });
    expect(list(two)).toEqual([c]);
  });

  it('keep on the list of a decrease only what is linked to that person', () => {
    const [one, two] = [addMember('1'), addMember('2')];
    const [theirs, others, last] = ['a', 'b', 'c'].map((name) => addAccount('emby', name));
    records.change((change) => {
      change.linkAccount(theirs!, one, 2);
      change.linkAccount(others!, two, 2);
      change.linkAccount(last!, two, 3);
    });
    // No reading writes this list. It stands for whatever could.
    addMember('1', { plan_smaller: true, plan_smaller_accounts: [theirs!, others!] });
    records.change((change) => change.unlinkAccount(last!));
    expect(records.person(one)!.plan_smaller_accounts).toEqual([theirs]);
  });

  it('are kept apart by server ID', () => {
    const person = addMember();
    const here = addAccount('jellyfin', 'same');
    const there = addAccount('jellyfin', 'same', {
      server_id: 'another' as ServerId<'jellyfin'>,
      name: 'account-same',
    });
    expect(there).not.toBe(here);
    records.change((change) => change.linkAccount(here, person, 1));
    const before = records.account(there);
    addAccount('jellyfin', 'same', { name: 'renamed', is_on: false });
    expect(records.account(there)).toEqual(before);
    expect(records.account(here)).toMatchObject({ name: 'renamed', person_id: person });
  });

  it('are stored and returned as plain text, whatever they look like', () => {
    const odd = `Robert'); DROP TABLE people;-- <b>"x"</b> %_\\`;
    const person = addMember('1', { name: odd, nickname: odd });
    const account = addAccount('emby', odd, { name: odd });
    records.change((change) => {
      change.saveAnswer({ person_id: person, question: 'lost_plan', fact: odd, at: AT });
      change.addPerson(odd, odd);
    });
    expect(records.person(person)).toMatchObject({ name: odd, nickname: odd });
    expect(records.account(account)).toMatchObject({ name: odd, account_id: odd });
    expect(records.view().answers[0]!.fact).toBe(odd);
    expect(records.view().people).toHaveLength(2);
    const find = (text: string) =>
      records.history({ before: null, person_id: null, find: text, limit: 9 });
    expect(find("' OR 1=1 --")).toEqual([]);
    expect(find('%')).toEqual([]);
  });

  it('give a person added by hand free access, once for each request', () => {
    const add = (name: string, request: string | null) =>
      records.change((change) => change.addPerson(name, request));
    const added = add('Aunt', 'r1');
    expect(added.how).toBe('added');
    expect(add('Aunt', 'r1')).toEqual({ how: 'same_request', person: added.person });
    expect(add('Uncle', 'r1')).toEqual({ how: 'different_request', person: added.person });
    expect(records.person(added.person)).toMatchObject({
      name: 'Aunt',
      discord_id: null,
      in_server: false,
      keep: 'free',
      plan_smaller: false,
      plan_smaller_accounts: null,
      qualifies: false,
      roles: [],
      request_id: 'r1',
    });
    expect(add('Aunt', null).person).not.toBe(add('Aunt', null).person);
    expect(records.view().people).toHaveLength(3);
  });

  it('set an account up when the owner links it, and keep the first time', () => {
    const [one, two] = [addMember('1'), addMember('2')];
    const account = addAccount('emby', 'a');
    expect(records.account(account)!.set_up_at).toBeNull();
    records.change((change) => change.linkAccount(account, one, 1));
    const { set_up_at } = records.account(account)!;
    expect(set_up_at).not.toBeNull();
    records.change((change) => {
      change.unlinkAccount(account);
      change.linkAccount(account, two, 3);
    });
    expect(records.account(account)).toMatchObject({ person_id: two, slot: 3, set_up_at });
  });

  it('set the last clean copy only from a clean copy', () => {
    const account = addAccount('jellyfin', 'a') as AccountId<'jellyfin'>;
    const copy = (end: StoredCopy['end'], at: string): StoredCopy => ({
      end,
      at,
      history_at: AT,
      counts: { copied: 1, already_there: 2, unclear: 3, not_found: 4, not_written: 0 },
      from: { server_id: EMBY, account_id: 'e' as ServerAccountId<'emby'> },
    });
    const save = (one: StoredCopy) => records.change((change) => change.saveCopy(account, one));
    save(copy('nothing_copied', AT));
    expect(records.account(account)).toMatchObject({ copied_at: null, copied_from: null });
    save(copy('clean', LATER));
    save(copy('copy_incomplete', '2026-10-03T00:00:00.000Z'));
    expect(records.account(account)).toMatchObject({
      copied_at: LATER,
      copied_from: { server_id: EMBY, account_id: 'e' },
      copy_facts: { end: 'copy_incomplete' },
    });
    const emby = addAccount('emby', 'a') as unknown as AccountId<'jellyfin'>;
    expect(() => records.change((change) => change.saveCopy(emby, copy('clean', AT)))).toThrow();
  });

  it('keep two "leave it" for two stopped pieces of work', () => {
    const person = addMember();
    const leave = (fact: string, at: string) =>
      records.change((change) =>
        change.saveAnswer({ person_id: person, question: 'work_stopped', fact, at }),
      );
    leave('1', AT);
    leave('2', AT);
    leave('1', LATER);
    expect(records.view().answers.map(({ fact, at }) => [fact, at])).toEqual([
      ['1', LATER],
      ['2', AT],
    ]);
  });

  it('remember a refused guess once, and a reading as it is', () => {
    const row = { person_id: addMember(), account_id: addAccount('emby', 'a') };
    const reading = {
      service: 'discord' as const,
      scope: 'print',
      started_at: AT,
      finished_at: LATER,
      baseline_at: AT,
      first_at: AT,
      code: null,
    };
    records.change((change) => {
      change.addNotTheirs(row);
      change.addNotTheirs(row);
      change.saveReading({ ...reading, code: 'role_missing' });
      change.saveReading(reading);
    });
    expect(records.view().not_theirs).toEqual([row]);
    expect(records.view().readings).toEqual({ discord: reading, emby: null, jellyfin: null });
  });
});

describe('creating work', () => {
  it('returns the same work for the same request, and refuses it for other content', () => {
    const person = addMember();
    const work = create(make(person, 'r1'));
    const again = (asked: NewWork) => records.change((change) => change.createWork(asked));
    expect(again(make(person, 'r1'))).toEqual({ how: 'same_request', work });
    stopIt(work.id);
    expect(again(make(person, 'r1'))).toMatchObject({ how: 'same_request', work: { id: work.id } });
    expect(again(make(person, 'r1', 2))).toMatchObject({ how: 'different_request' });
    // One group request makes one item for each person.
    expect(again(make(addMember('2'), 'r1')).how).toBe('created');
    expect(records.view().work).toHaveLength(2);
  });

  it('does not count why a turn-off was asked for as other content', () => {
    const person_id = addMember();
    const account = addAccount('emby', 'a');
    const off = (because: 'plan' | 'owner'): NewWork => ({
      person_id,
      kind: 'turn_off',
      by: 'owner',
      request_id: 'r1',
      asked: { accounts: [account], because },
    });
    create(off('plan'));
    expect(records.change((change) => change.createWork(off('owner'))).how).toBe('same_request');
  });

  it('accepts a make and a turn-off for one occasion, and neither twice', () => {
    const person = addMember();
    const made = create(automatic(person, 'make', FIRST));
    stopIt(made.id);
    const off = create(automatic(person, 'turn_off', FIRST));
    expect(off.request_id).not.toBe(made.request_id);
    for (const work of [made, off])
      expect(
        records.change((change) =>
          change.createWork(automatic(person, work.kind as 'make', FIRST)),
        ),
      ).toMatchObject({ how: 'same_occasion', work: { id: work.id } });
    stopIt(off.id);
    records.change((change) => change.takeOverWork(made.id));
    expect(records.change((change) => change.createWork(automatic(person, 'make', FIRST)))).toEqual(
      { how: 'same_occasion', work: records.work(made.id) },
    );
    expect(create(automatic(person, 'make', SECOND)).occasion).toBe(SECOND);
  });

  it('refuses a person with open work, but not one who only waits for the last copy', () => {
    const person = addMember();
    const work = create(make(person, 'r1'));
    const next = () => records.change((change) => change.createWork(make(person, 'r2')));
    for (const state of ['waiting', 'running', 'checking'] as const) {
      records.change((change) =>
        change.moveWork(work.id, {
          state,
          waits_for: null,
          code: null,
          finished_at: null,
        }),
      );
      expect(next()).toMatchObject({ how: 'busy', work: { id: work.id, state } });
    }
    const last = { waits_for: 'next_emby_file', code: null, finished_at: null } as const;
    records.change((change) => change.moveWork(work.id, { state: 'waiting', ...last }));
    const second = next();
    expect(second.how).toBe('created');
    // The last copy cannot begin beside it.
    const run = { state: 'running', waits_for: null, code: null, finished_at: null } as const;
    expect(() => records.change((change) => change.moveWork(work.id, run))).toThrow(/open work/);
  });

  it("ends the person's held work, with the history line of it", () => {
    const [one, two] = [addMember('1'), addMember('2')];
    const held = create(automatic(one, 'turn_off', FIRST, true));
    const other = create(automatic(two, 'turn_off', FIRST, true));
    expect(held).toMatchObject({ state: 'held', by: 'automatic', finished_at: null });
    create(make(one));
    expect(records.work(held.id)).toMatchObject({ state: 'stopped', code: 'stopped_by_owner' });
    expect(records.work(held.id)!.facts.stopped).toEqual(
      refuse('stopped_by_owner', { copy: null }),
    );
    expect(records.work(other.id)!.state).toBe('held');

    create(automatic(two, 'make', SECOND, true));
    expect(records.work(other.id)).toMatchObject({ state: 'done', code: 'changed' });
    const lines = records.history({ before: null, person_id: null, find: null, limit: 9 });
    expect(lines.map(({ person_id, code, facts }) => ({ person_id, code, facts }))).toEqual([
      {
        person_id: two,
        code: 'work_ended',
        facts: { kind: 'turn_off', state: 'done', code: 'changed' },
      },
      {
        person_id: one,
        code: 'work_ended',
        facts: { kind: 'turn_off', state: 'stopped', code: 'stopped_by_owner' },
      },
    ]);
  });

  it('keeps held work if the new work is refused', () => {
    const person = addMember();
    const work = create(make(person, 'r1'));
    stopIt(work.id);
    const held = create(automatic(person, 'make', FIRST, true));
    records.change((change) => change.createWork(make(person, 'r1')));
    expect(records.work(held.id)!.state).toBe('held');
  });

  it('refuses everything in an observe-only start, and saves nothing', async () => {
    const person = addMember();
    const held = create(automatic(person, 'make', FIRST, true));
    await restart(true);
    const before = records.view();
    for (const work of [
      make(person),
      automatic(person, 'make', FIRST),
      automatic(person, 'turn_off', FIRST),
    ])
      expect(records.change((change) => change.createWork(work))).toEqual({ how: 'observe_only' });
    expect(records.view()).toEqual(before);
    expect(records.work(held.id)!.state).toBe('held');
    await restart();
    expect(records.change((change) => change.createWork(make(person))).how).toBe('created');
  });

  it('refuses kinds that are never automatic', () => {
    const work = { ...automatic(addMember(), 'make', FIRST), kind: 'turn_on' } as unknown;
    expect(() => records.change((change) => change.createWork(work as NewWork))).toThrow(
      /Automation/,
    );
  });
});

describe('the life of work', () => {
  const to = (state: 'waiting' | 'running') =>
    ({ state, waits_for: null, code: null, finished_at: null }) as const;

  it('stops with its reason and opens again without it', () => {
    const work = create(make(addMember()));
    records.change((change) => change.moveWork(work.id, to('running')));
    stopIt(work.id);
    const stopped = records.work(work.id)!;
    expect(stopped).toMatchObject({ state: 'stopped', code: 'no_template' });
    expect(stopped.facts.stopped).toEqual(refuse('no_template'));
    expect(() => stopIt(work.id)).toThrow(/already ended/);
    expect(() => records.change((change) => change.moveWork(work.id, to('running')))).toThrow();
    records.change((change) => change.moveWork(work.id, to('waiting')));
    expect(records.work(work.id)).toEqual(work);
    records.change((change) => change.endWork(work.id, { state: 'done', code: null }));
    expect(() => records.change((change) => change.moveWork(work.id, to('waiting')))).toThrow();
  });

  it('does not open stopped work beside other open work', () => {
    const person = addMember();
    const work = create(make(person, 'r1'));
    stopIt(work.id);
    create(make(person, 'r2'));
    expect(() => records.change((change) => change.moveWork(work.id, to('waiting')))).toThrow(
      /other open work/,
    );
  });

  it('never runs held work', () => {
    const work = create(automatic(addMember(), 'make', FIRST, true));
    expect(() => records.change((change) => change.moveWork(work.id, to('running')))).toThrow(
      /Held/,
    );
    expect(() => records.change((change) => change.takeOverWork(work.id))).toThrow(/Held/);
  });

  it('does not end while its request is out', () => {
    const { key, work, person } = waiting('make_account');
    records.change((change) => sendMake(change, key));
    expect(() => stopIt(work.id)).toThrow(/cannot end/);
    expect(() =>
      records.change((change) => change.endWork(work.id, { state: 'done', code: null })),
    ).toThrow(/cannot end/);
    expect(records.change((change) => change.createWork(make(person, 'r2'))).how).toBe('busy');
    records.change((change) => change.settleStep(key, UNKNOWN));
    stopIt(work.id);
    expect(records.work(work.id)!.state).toBe('stopped');
  });

  it('that is automatic never opens again once the owner stopped it', () => {
    const stop = (id: WorkId) =>
      records.change((change) =>
        change.endWork(id, {
          state: 'stopped',
          refusal: refuse('stopped_by_owner', { copy: null }),
        }),
      );
    const again = (id: WorkId) => records.change((change) => change.moveWork(id, to('waiting')));
    const takeOver = (id: WorkId) => records.change((change) => change.takeOverWork(id));
    const person = addMember();
    const held = create(automatic(person, 'turn_off', FIRST, true));
    const mine = create(make(person));
    expect(records.work(held.id)).toMatchObject({ code: 'stopped_by_owner' });
    stop(mine.id);
    for (const open of [again, takeOver]) expect(() => open(held.id)).toThrow(/owner stopped/);

    // The owner's own work can be tried again, and so can automatic work that stopped by itself.
    again(mine.id);
    stop(mine.id);
    const other = create(automatic(person, 'turn_off', SECOND));
    stopIt(other.id);
    takeOver(other.id);
    again(other.id);
    stop(other.id);
    again(other.id);
    expect(records.work(other.id)).toMatchObject({ state: 'waiting', by: 'owner' });
  });

  it('does not open again with a step that is unknown, except for a message', () => {
    const again = (id: WorkId) => records.change((change) => change.moveWork(id, to('waiting')));
    const off = waiting('turn_off');
    records.change((change) => {
      sendOff(change, off.key);
      change.settleStep(off.key, UNKNOWN);
    });
    stopIt(off.work.id);
    expect(() => again(off.work.id)).toThrow(/unknown/);

    const { key, person, work } = waiting('send_login', addMember('2'));
    const target = { person_id: person, discord_id: '2' as DiscordId, account: TARGET };
    records.change((change) => {
      change.markSent<'send_login'>({
        key,
        action: 'send_login',
        target,
        facts: FACTS.send_login,
        login: null,
      });
      change.settleStep(key, UNKNOWN);
    });
    stopIt(work.id);
    again(work.id);
  });

  it('is passed over only if it is automatic and has sent nothing', () => {
    const pass = (id: WorkId) =>
      records.change((change) => change.endWork(id, { state: 'done', code: 'changed' }));
    const { work, key } = waiting('turn_off');
    expect(() => pass(work.id)).toThrow(/passed over/);

    const person = addMember('2');
    const passed = create(automatic(person, 'turn_off', FIRST));
    pass(passed.id);
    expect(records.work(passed.id)).toMatchObject({ state: 'done', code: 'changed' });
    const sent = create(automatic(person, 'turn_off', SECOND));
    const sentKey = { ...key, work_id: sent.id };
    run(sent.id);
    records.change((change) => {
      change.addStep(sentKey, 'turn_off', FACTS.turn_off);
      sendOff(change, sentKey);
      change.settleStep(sentKey, UNKNOWN);
    });
    expect(() => pass(sent.id)).toThrow(/passed over/);
  });

  it('keeps the files of open work, and of no other', () => {
    const files = { history: 'h1' as FileId, items: 'i1' as FileId };
    const work = create(make(addMember()));
    expect(records.filesInUse()).toEqual(new Set());
    records.change((change) => change.saveWorkFacts(work.id, { files }));
    expect(records.work(work.id)!.facts).toEqual({ ...work.facts, files });
    expect(records.filesInUse()).toEqual(new Set(['h1', 'i1']));
    stopIt(work.id);
    expect(records.filesInUse()).toEqual(new Set());
    const stopped = { stopped: null } as object;
    expect(() => records.change((change) => change.saveWorkFacts(work.id, stopped))).toThrow();
  });
});

describe('a step', () => {
  it('is saved as sent together with its new password, or not at all', () => {
    const { key } = waiting('make_account');
    expect(() =>
      records.change((change) => {
        sendMake(change, key);
        throw new Error('the disk is full');
      }),
    ).toThrow('the disk is full');
    expect(stepOf(key)).toMatchObject({ state: 'waiting', target: null, sent_at: null });
    expect(records.stepLogin(key)).toBeNull();

    const ref = records.change((change) => sendMake(change, key));
    expect(ref).toEqual({ ...key, action: 'make_account', target: makeTarget() });
    expect(Object.isFrozen(ref)).toBe(true);
    // Another connection sees only what was committed.
    const saved = raw((db) => db.prepare('SELECT state, encrypted FROM steps').get()!);
    expect(saved.state).toBe('sent');
    expect(saved.encrypted).toBeInstanceOf(Uint8Array);
    expect(records.stepLogin(key)).toEqual({ name: NAME, password: PASSWORD });
  });

  it('is not sent without its login, with one it does not need, or with that of another', () => {
    const { key } = waiting('make_account');
    const send = (login: unknown) =>
      records.change((change) =>
        change.markSent<'make_account'>({
          key,
          action: 'make_account',
          target: makeTarget(),
          facts: FACTS.make_account,
          login: login as { name: string; password: Secret },
        }),
      );
    for (const login of [
      null,
      { name: 'another', password: PASSWORD },
      { name: NAME, password: '' },
    ])
      expect(() => send(login)).toThrow(/login/);
    expect(stepOf(key).state).toBe('waiting');
    const off = waiting('turn_off', addMember('2')).key;
    expect(() =>
      records.change((change) =>
        change.markSent<'turn_off'>({
          key: off,
          action: 'turn_off',
          target: TARGET,
          facts: FACTS.turn_off,
          login: { name: NAME, password: PASSWORD } as unknown as null,
        }),
      ),
    ).toThrow(/login/);
  });

  it('is sent only while it waits and its work is open', () => {
    const { key, work } = waiting('turn_off');
    records.change((change) => sendOff(change, key));
    expect(() => records.change((change) => sendOff(change, key))).toThrow(/while it waits/);
    records.change((change) => change.settleStep(key, UNKNOWN));
    expect(() => records.change((change) => sendOff(change, key))).toThrow(/while it waits/);

    const other = waiting('turn_off', addMember('2'));
    stopIt(other.work.id);
    expect(() => records.change((change) => sendOff(change, other.key))).toThrow(/is running/);
    expect(work.id).not.toBe(other.work.id);
  });

  it.each(['waiting', 'checking'] as const)('is not sent while its work is %s', (state) => {
    const { key, work } = waiting('turn_off');
    records.change((change) => change.moveWork(work.id, { ...RUNNING, state }));
    expect(() => records.change((change) => sendOff(change, key))).toThrow(/is running/);
    run(work.id);
    records.change((change) => sendOff(change, key));
  });

  it('is not sent while another step of the same work has no answer yet', () => {
    const { key } = waiting('turn_off');
    const next = { ...key, n: 1 };
    records.change((change) => {
      change.addStep(next, 'turn_off', FACTS.turn_off);
      sendOff(change, key);
    });
    expect(() => records.change((change) => sendOff(change, next))).toThrow(/Another step/);
    // Turning off does not depend on another turn-off, so one that is unknown does not block it.
    records.change((change) => change.settleStep(key, UNKNOWN));
    records.change((change) => sendOff(change, next));
    expect(stepOf(next).state).toBe('sent');
  });

  it('is only the latest attempt, also if an earlier one still waits', () => {
    const { key } = waiting('turn_off');
    const next = { ...key, attempt: 2 };
    records.change((change) => change.addStep(next, 'turn_off', FACTS.turn_off));
    expect(() => records.change((change) => sendOff(change, key))).toThrow(/latest attempt/);
    const already = { state: 'already', target: TARGET } as const;
    expect(() => records.change((change) => change.settleStep<'turn_off'>(key, already))).toThrow(
      /latest attempt/,
    );
    records.change((change) => sendOff(change, next));
  });

  it('is settled as refused only by the process that sent it', async () => {
    const { key } = waiting('turn_off');
    records.change((change) => sendOff(change, key));
    await restart();
    const settle = (outcome: typeof outcomes.refused | typeof outcomes.not_done) =>
      records.change((change) => change.settleStep<'turn_off'>(key, outcome));
    expect(() => settle(outcomes.refused)).toThrow(/process that sent/);
    expect(stepOf(key).state).toBe('sent');
    settle(outcomes.not_done);
    expect(stepOf(key).state).toBe('not_done');
  });

  it('has a proof whose target nobody can change', () => {
    const { key, person } = waiting('send_login');
    const target = { person_id: person, discord_id: '1' as DiscordId, account: { ...TARGET } };
    const ref = records.change((change) =>
      change.markSent<'send_login'>({
        key,
        action: 'send_login',
        target,
        facts: FACTS.send_login,
        login: null,
      }),
    );
    expect(ref.target).toEqual(target);
    for (const part of [ref, ref.target, ref.target.account])
      expect(Object.isFrozen(part)).toBe(true);
    // The caller's own object stays theirs, and changes nothing in the proof.
    target.account.name = 'other';
    expect(ref.target.account.name).toBe(NAME);
  });

  it('goes back to waiting only from sent, by the reference of that commit', async () => {
    const { key } = waiting('make_account');
    const put = (ref: StepRef, because: NothingSent = NOT_SENT) =>
      records.change((change) => change.putBack(ref, because));
    const first = records.change((change) => sendMake(change, key));
    put(first);
    expect(stepOf(key)).toEqual({
      ...key,
      action: 'make_account',
      facts: FACTS.make_account,
      state: 'waiting',
      target: null,
      code: null,
      sent_at: null,
      settled_at: null,
    });
    expect(records.stepLogin(key)).toBeNull();
    expect(() => put(first)).toThrow(/Only a step that is sent/);

    // The late answer to the first commit says nothing about the second.
    const second = records.change((change) => sendMake(change, key));
    expect(() => put(first)).toThrow(/last commit/);
    expect(() => put(forged(second))).toThrow(/last commit/);
    for (const state of ['done', 'refused', 'unknown', 'ended'])
      expect(() => put(second, { ...NOT_SENT, state } as unknown as NothingSent)).toThrow(
        /nothing was sent/,
      );

    records.change((change) => change.settleStep(key, UNKNOWN));
    expect(() => put(second)).toThrow(/Only a step that is sent/);
    expect(stepOf(key)).toMatchObject({ state: 'unknown', code: 'result_unknown' });

    const off = waiting('turn_off', addMember('2')).key;
    const third = records.change((change) => sendOff(change, off));
    await restart();
    expect(() => put(third)).toThrow(/last commit/);
    expect(stepOf(off).state).toBe('sent');
  });

  it('can still be put back after a change that failed', () => {
    const { key } = waiting('turn_off');
    const ref = records.change((change) => sendOff(change, key));
    expect(() =>
      records.change((change) => {
        change.putBack(ref, NOT_SENT);
        throw new Error('failed');
      }),
    ).toThrow('failed');
    expect(stepOf(key).state).toBe('sent');
    records.change((change) => change.putBack(ref, NOT_SENT));
    expect(stepOf(key).state).toBe('waiting');
  });

  const outcomes = {
    done: { state: 'done', value: { ...FACTS.turn_off, item: 3 } },
    refused: { state: 'refused', refusal: refuse('media_refused', { server: 'emby' }) },
    not_done: { state: 'not_done', refusal: refuse('no_effect') },
  } as const;

  it.each(['done', 'refused', 'not_done'] as const)('that is %s stays so', (state) => {
    const { key } = waiting('turn_off');
    const ref = records.change((change) => sendOff(change, key));
    const settle = (outcome: (typeof outcomes)[keyof typeof outcomes] | typeof UNKNOWN) =>
      records.change((change) => change.settleStep<'turn_off'>(key, outcome));
    settle(outcomes[state]);
    const settled = stepOf(key);
    expect(settled).toMatchObject({ state, settled_at: expect.any(String), target: TARGET });
    expect(() => records.change((change) => change.putBack(ref, NOT_SENT))).toThrow();
    expect(() => records.change((change) => sendOff(change, key))).toThrow();
    for (const outcome of [...Object.values(outcomes), UNKNOWN])
      expect(() => settle(outcome)).toThrow(/can be settled/);
    expect(stepOf(key)).toEqual(settled);
  });

  it('that is unknown can become done or not done, never refused', () => {
    const { key } = waiting('turn_off');
    records.change((change) => sendOff(change, key));
    const settle = (outcome: (typeof outcomes)[keyof typeof outcomes] | typeof UNKNOWN) =>
      records.change((change) => change.settleStep<'turn_off'>(key, outcome));
    settle(UNKNOWN);
    settle(UNKNOWN);
    expect(() => settle(outcomes.refused)).toThrow(/cannot become refused/);
    expect(stepOf(key)).toMatchObject({ state: 'unknown', settled_at: null });
    settle(outcomes.not_done);
    expect(stepOf(key)).toMatchObject({ state: 'not_done', code: 'no_effect' });
  });

  it('is not settled by an answer that says nothing was sent', () => {
    const { key } = waiting('turn_off');
    const settle = (outcome: unknown) =>
      records.change((change) => change.settleStep<'turn_off'>(key, outcome as typeof UNKNOWN));
    expect(() => settle(outcomes.done)).toThrow(/can be settled/);
    records.change((change) => sendOff(change, key));
    expect(() => settle(NOT_SENT)).toThrow(/put back/);
    expect(stepOf(key).state).toBe('sent');
  });

  it.each([true, false])('that ended as changed holds the value as read: %s', (is_on) => {
    const { key } = waiting('turn_off');
    const refusal = { code: 'changed', facts: { seen: null, account: null, is_on } } as const;
    records.change((change) => {
      sendOff(change, key);
      change.settleStep<'turn_off'>(key, { state: 'not_done', refusal });
    });
    expect(stepOf(key)).toMatchObject({ state: 'not_done', code: 'changed', facts: { is_on } });

    const template = waiting('apply_template', addMember('2')).key;
    records.change((change) => {
      change.markSent<'apply_template'>({
        key: template,
        action: 'apply_template',
        target: TARGET,
        login: null,
        facts: FACTS.apply_template,
      });
      change.settleStep<'apply_template'>(template, { state: 'not_done', refusal });
    });
    expect(stepOf(template).facts).toEqual(FACTS.apply_template);
  });

  it('that needed no request is done without a time of sending', () => {
    const { key } = waiting('turn_off');
    const already = { state: 'already', target: TARGET } as const;
    const settle = (at: typeof key) =>
      records.change((change) => change.settleStep<'turn_off'>(at, already));
    settle(key);
    expect(stepOf(key)).toMatchObject({ state: 'done', sent_at: null, target: TARGET });
    const template = waiting('apply_template', addMember('2')).key;
    expect(() => settle(template)).toThrow(/Only turning on or off/);
    const stopped = waiting('turn_off', addMember('3')).key;
    stopIt(stopped.work_id);
    expect(() => settle(stopped)).toThrow(/ended work/);
  });

  it('that the gate found done after the commit has no time of sending either', async () => {
    const { key } = waiting('turn_off');
    const already = { state: 'already', target: TARGET } as const;
    const settle = (at: typeof key) =>
      records.change((change) => change.settleStep<'turn_off'>(at, already));
    const ref = records.change((change) => sendOff(change, key));
    settle(key);
    expect(stepOf(key)).toMatchObject({ state: 'done', sent_at: null, target: TARGET });
    expect(() => records.change((change) => change.putBack(ref, NOT_SENT))).toThrow();

    // After a restart nobody knows whether the request went out.
    const other = waiting('turn_off', addMember('2')).key;
    records.change((change) => sendOff(change, other));
    await restart();
    expect(() => settle(other)).toThrow(/before anything went out/);
    expect(stepOf(other)).toMatchObject({ state: 'sent', sent_at: expect.any(String) });
  });

  it('is tried again only after a clear no, with the same password', () => {
    const { key } = waiting('make_account');
    const next = { ...key, attempt: 2 };
    const add = (at = next) =>
      records.change((change) => change.addStep(at, 'make_account', FACTS.make_account));
    records.change((change) => sendMake(change, key));
    expect(() => add()).toThrow(/no new attempt/);
    records.change((change) => change.settleStep(key, UNKNOWN));
    expect(() => add()).toThrow(/no new attempt/);
    records.change((change) => change.settleStep(key, outcomes.not_done));
    expect(() => add({ ...key, attempt: 3 })).toThrow(/one after the other/);
    add();
    const other = 'invented-password-2' as Secret;
    expect(() => records.change((change) => sendMake(change, next, other))).toThrow(
      /same password/,
    );
    records.change((change) => sendMake(change, next, records.stepLogin(key)!.password));
    expect(() => add({ ...key, attempt: 3 })).toThrow(/no new attempt/);
    expect(records.steps(key.work_id).map((step) => step.state)).toEqual(['not_done', 'sent']);
  });

  it('that is a message is refused by a check only before it is sent', () => {
    const { key, person } = waiting('send_login');
    const target = { person_id: person, discord_id: '1' as DiscordId, account: TARGET };
    const check = (at: typeof key) =>
      records.change((change) =>
        change.refuseMessage<'send_login'>(at, target, refuse('not_a_member')),
      );
    const send = () =>
      records.change((change) =>
        change.markSent<'send_login'>({
          key,
          action: 'send_login',
          target,
          facts: FACTS.send_login,
          login: null,
        }),
      );
    const ref = send();
    expect(() => check(key)).toThrow(/still waits/);
    records.change((change) => {
      change.putBack(ref, NOT_SENT);
      change.refuseMessage<'send_login'>(key, target, refuse('not_a_member'));
    });
    expect(stepOf(key)).toMatchObject({ state: 'not_done', code: 'not_a_member', sent_at: null });
    expect(() => check(key)).toThrow(/still waits/);
    expect(() => send()).toThrow(/while it waits/);
    const off = waiting('turn_off', addMember('2')).key;
    expect(() => check(off)).toThrow(/Only a message/);

    const other = waiting('send_login', addMember('3'));
    const next = { ...other.key, attempt: 2 };
    records.change((change) => change.addStep(next, 'send_login', FACTS.send_login));
    expect(() => check(other.key)).toThrow(/latest attempt/);
    stopIt(other.work.id);
    expect(() => check(next)).toThrow(/ended work/);
  });
});

describe('the slot of an account that is being made', () => {
  const DONE = { state: 'done', value: FACTS.make_account } as const;
  const link = (account: AccountId, person: PersonId, slot: Slot) =>
    records.change((change) => change.linkAccount(account, person, slot));

  it('is not given to another account, so the made one can always be recorded', async () => {
    const existing = addAccount('jellyfin', 'existing');
    const [person, other] = [addMember('1'), addMember('2')];
    const work = create(make(person));
    const key = { work_id: work.id, n: 0, attempt: 1 };
    const taken = () => expect(() => link(existing, person, 1)).toThrow(/for this slot/);
    taken();
    run(work.id);
    records.change((change) => change.addStep(key, 'make_account', FACTS.make_account));
    taken();
    records.change((change) => sendMake(change, key));
    taken();
    await restart();
    records.change((change) => {
      change.settleStep(key, UNKNOWN);
      change.moveWork(work.id, { ...RUNNING, state: 'checking' });
    });
    taken();

    // Another slot, another person and another server are free.
    link(existing, person, 2);
    link(addAccount('emby', 'e'), person, 1);
    link(addAccount('jellyfin', 'third'), other, 1);
    const made = records.change((change) => {
      change.settleStep<'make_account'>(key, DONE);
      return change.adoptMadeAccount(key, TARGET);
    });
    expect(records.account(made)).toMatchObject({ person_id: person, slot: 1 });
    expect(records.login(made)!.password).toBe(PASSWORD);
  });

  it('is the one the request went out with, whatever was asked for', () => {
    const person = addMember();
    const work = create(automatic(person, 'make', FIRST));
    const key = { work_id: work.id, n: 0, attempt: 1 };
    run(work.id);
    records.change((change) => {
      change.addStep(key, 'make_account', FACTS.make_account);
      sendMake(change, key);
    });
    const existing = addAccount('jellyfin', 'existing');
    expect(() => link(existing, person, 1)).toThrow(/for this slot/);
    records.change((change) => change.settleStep(key, UNKNOWN));
    expect(() => link(existing, person, 1)).toThrow(/for this slot/);
  });

  it('is not the only thing kept: the account itself goes to nobody else either', () => {
    const { key, person, work } = waiting('make_account');
    const other = addMember('2');
    records.change((change) => sendMake(change, key));
    // A reading saves the new account before the make has its answer.
    const made = addAccount('jellyfin', 'made-1', { name: NAME.toUpperCase() });
    const refused = () => {
      for (const [who, slot] of [
        [other, 1],
        [person, 2],
      ] as const)
        expect(() => link(made, who, slot)).toThrow(/with this name/);
    };
    refused();
    records.change((change) => {
      change.settleStep(key, UNKNOWN);
      change.moveWork(work.id, { ...RUNNING, state: 'checking' });
    });
    refused();

    // The same name on another server, and another name on this one, are other accounts.
    const elsewhere = 'another' as ServerId<'jellyfin'>;
    link(addAccount('jellyfin', 'x', { name: NAME, server_id: elsewhere }), other, 1);
    link(addAccount('emby', 'x', { name: NAME }), other, 1);
    link(addAccount('jellyfin', 'y', { name: `${NAME}-2` }), other, 2);

    records.change((change) => {
      change.settleStep<'make_account'>(key, DONE);
      expect(change.adoptMadeAccount(key, TARGET)).toBe(made);
    });
    expect(records.account(made)).toMatchObject({ person_id: person, slot: 1, linked_by: 'made' });
    // From here it is an account like any other, although the work goes on.
    link(made, person, 2);
  });

  it('leaves the account to the owner once the work has ended without it', () => {
    const { key, work } = waiting('make_account');
    const other = addMember('2');
    records.change((change) => sendMake(change, key));
    records.change((change) =>
      change.settleStep(key, { state: 'not_done', refusal: refuse('no_effect') }),
    );
    // The request landed late. While the work is open, it may still be ours.
    const made = addAccount('jellyfin', 'made-1', { name: NAME });
    expect(() => link(made, other, 1)).toThrow(/with this name/);
    stopIt(work.id);
    link(made, other, 1);
    expect(records.account(made)).toMatchObject({ person_id: other, linked_by: 'owner' });
  });

  it('is no longer kept once its account is made, while another is still to be made', () => {
    const person = addMember();
    const accounts = ([1, 2] as const).map((slot) => ({ slot, typed_name: null }));
    const work = create({ ...make(person), asked: { accounts } } as NewWork);
    const key = { work_id: work.id, n: 0, attempt: 1 };
    run(work.id);
    const made = records.change((change) => {
      change.addStep(key, 'make_account', FACTS.make_account);
      sendMake(change, key);
      change.settleStep<'make_account'>(key, DONE);
      return change.adoptMadeAccount(key, TARGET);
    });
    link(made, person, 1);
    expect(records.account(made)).toMatchObject({ person_id: person, slot: 1 });
    expect(() => link(made, person, 2)).toThrow(/for this slot/);
  });

  it('is kept for a move that makes an account too', () => {
    const person = addMember();
    const [emby, existing] = [addAccount('emby', 'e'), addAccount('jellyfin', 'existing')];
    create({
      person_id: person,
      kind: 'move',
      asked: {
        pairs: [
          { emby: emby as AccountId<'emby'>, jellyfin: { slot: 2, typed_name: null } },
          { emby: emby as AccountId<'emby'>, jellyfin: existing as AccountId<'jellyfin'> },
        ],
      },
      by: 'owner',
      request_id: 'r1',
    });
    expect(() => link(existing, person, 2)).toThrow(/for this slot/);
    link(existing, person, 1);
  });

  it('is free again when the work ends, also with a result that stays unknown', () => {
    const { key, person, work } = waiting('make_account');
    records.change((change) => {
      sendMake(change, key);
      change.settleStep(key, UNKNOWN);
    });
    stopIt(work.id);
    // The account turned up, and the owner says whose it is.
    link(addAccount('jellyfin', 'made-1'), person, 1);
    const again = { ...RUNNING, state: 'waiting' } as const;
    expect(() => records.change((change) => change.moveWork(work.id, again))).toThrow(/unknown/);
  });

  it('is not made for if an account is already there', () => {
    const existing = addAccount('jellyfin', 'existing');
    const person = addMember();
    link(existing, person, 1);
    link(addAccount('emby', 'e'), person, 2);
    const { key } = waiting('make_account', person);
    expect(() => records.change((change) => sendMake(change, key))).toThrow(
      /already has an account/,
    );
    expect(stepOf(key).state).toBe('waiting');
    records.change((change) => change.unlinkAccount(existing));
    records.change((change) => sendMake(change, key));
  });
});

describe('a new account', () => {
  const DONE = { state: 'done', value: FACTS.make_account } as const;
  function made() {
    const { key, person, work } = waiting('make_account');
    records.change((change) => sendMake(change, key));
    return { key, person, work };
  }

  it('is linked, and its login moves from the step, in one commit', () => {
    const { key, person } = made();
    const account = records.change((change) => {
      change.settleStep<'make_account'>(key, DONE);
      return change.adoptMadeAccount(key, TARGET);
    });
    expect(records.account(account)).toMatchObject({
      name: NAME,
      person_id: person,
      slot: 1,
      linked_by: 'made',
      set_up_at: null,
      is_on: true,
    });
    expect(records.stepLogin(key)).toBeNull();
    expect(records.login(account)).toEqual({ name: NAME, password: PASSWORD });
    expect(records.view().logins).toMatchObject([{ account_id: account, state: 'held' }]);
    expect(raw((db) => db.prepare('SELECT count(encrypted) AS n FROM steps').get()!.n)).toBe(0);
    expect(() => records.change((change) => change.adoptMadeAccount(key, TARGET))).toThrow(
      /still to be taken over/,
    );
  });

  it('is taken over if a reading saved it first, but not from somebody else', () => {
    const { key, person } = made();
    const account = addAccount('jellyfin', 'made-1') as AccountId<'jellyfin'>;
    const other = addMember('2');
    records.change((change) => change.linkAccount(account, other, 1));
    const adopt = () =>
      records.change((change) => {
        const id = change.adoptMadeAccount(key, TARGET);
        change.settleStep<'make_account'>(key, DONE);
        return id;
      });
    expect(adopt).toThrow(/somebody else/);
    records.change((change) => change.unlinkAccount(account));
    expect(adopt()).toBe(account);
    expect(records.account(account)).toMatchObject({
      person_id: person,
      linked_by: 'made',
      set_up_at: null,
    });
  });

  it('is not linked while its step does not say that it was made, or for another server', () => {
    const { key } = made();
    expect(() => records.change((change) => change.adoptMadeAccount(key, TARGET))).toThrow(
      /not done/,
    );
    records.change((change) => change.settleStep(key, UNKNOWN));
    expect(() => records.change((change) => change.adoptMadeAccount(key, TARGET))).toThrow();
    const elsewhere = { ...TARGET, server_id: 'another' as ServerId<'jellyfin'> };
    expect(() =>
      records.change((change) => {
        change.settleStep<'make_account'>(key, DONE);
        change.adoptMadeAccount(key, elsewhere);
      }),
    ).toThrow(/another server/);
    expect(records.view().accounts).toEqual([]);
    expect(records.stepLogin(key)).not.toBeNull();
  });

  it('is not taken over any more once its work has ended', () => {
    const { key, work } = made();
    records.change((change) => change.settleStep(key, UNKNOWN));
    stopIt(work.id);
    // An answer that comes very late, after "leave it" or after the server was forgotten.
    expect(() =>
      records.change((change) => {
        change.settleStep<'make_account'>(key, DONE);
        change.adoptMadeAccount(key, TARGET);
      }),
    ).toThrow(/has ended/);
    expect(records.view().accounts).toEqual([]);
    expect(stepOf(key).state).toBe('unknown');
  });

  it('is known in the same change in which its step is done', () => {
    const { key } = made();
    expect(() => records.change((change) => change.settleStep<'make_account'>(key, DONE))).toThrow(
      /taken over in the same change/,
    );
    expect(stepOf(key).state).toBe('sent');
  });

  it('is not an account with another name', () => {
    const { key } = made();
    expect(() =>
      records.change((change) => {
        change.settleStep<'make_account'>(key, DONE);
        change.adoptMadeAccount(key, { ...TARGET, name: 'somebody-else' });
      }),
    ).toThrow(/another name/);
    expect(records.view().accounts).toEqual([]);
  });

  it('is not set up by a link while it still has its first login', () => {
    const { key, person, work } = made();
    const other = addMember('2');
    const account = records.change((change) => {
      change.settleStep<'make_account'>(key, DONE);
      return change.adoptMadeAccount(key, TARGET);
    });
    // Its template was refused, and the work stopped.
    stopIt(work.id);
    for (const next of [person, other]) {
      records.change((change) => {
        change.unlinkAccount(account);
        change.linkAccount(account, next, 1);
      });
      expect(records.account(account)).toMatchObject({ person_id: next, set_up_at: null });
    }
    // One that was set up stays so.
    records.change((change) => {
      change.setAccountSetUp(account, AT);
      change.linkAccount(account, other, 2);
    });
    expect(records.account(account)).toMatchObject({ set_up_at: AT, slot: 2 });
  });

  it('clears the password from every attempt', () => {
    const { key } = made();
    const next = { ...key, attempt: 2 };
    records.change((change) => {
      change.settleStep(key, { state: 'not_done', refusal: refuse('no_effect') });
      change.addStep(next, 'make_account', FACTS.make_account);
      sendMake(change, next);
      change.settleStep<'make_account'>(next, DONE);
      change.adoptMadeAccount(next, TARGET);
    });
    expect([records.stepLogin(key), records.stepLogin(next)]).toEqual([null, null]);
  });

  it('keeps its login until it is delivered or the owner says they have it', async () => {
    const { key, person, work } = made();
    const account = records.change((change) => {
      change.settleStep<'make_account'>(key, DONE);
      return change.adoptMadeAccount(key, TARGET);
    });
    records.change((change) => {
      change.setAccountSetUp(account, AT);
      change.setLoginState(account, 'sending');
    });
    expect(records.account(account)!.set_up_at).toBe(AT);
    await restart();
    expect(records.view().logins[0]!.state).toBe('sending');
    expect(records.login(account)!.password).toBe(PASSWORD);

    const message = { work_id: work.id, n: 1, attempt: 1 };
    const send = (target: Target<'jellyfin'>) => ({
      key: message,
      action: 'send_login' as const,
      facts: FACTS.send_login,
      login: null,
      target: { person_id: person, discord_id: '1' as DiscordId, account: target },
    });
    const message_id = '900' as DiscordId;
    const deliver = (target: Target<'jellyfin'>, id: DiscordId) =>
      records.change((change) => {
        change.addStep(message, 'send_login', FACTS.send_login);
        const step = change.markSent<'send_login'>(send(target));
        change.deleteLogin(account, { how: 'delivered', step, message_id: id });
      });
    const another = { ...TARGET, account_id: 'another' as ServerAccountId<'jellyfin'> };
    expect(() => deliver(another, message_id)).toThrow(/did not deliver/);
    expect(() => deliver(TARGET, '' as DiscordId)).toThrow(/did not deliver/);
    expect(records.login(account)).not.toBeNull();

    // A message whose result is unknown delivered nothing for certain.
    records.change((change) => change.addStep(message, 'send_login', FACTS.send_login));
    const step = records.change((change) => change.markSent<'send_login'>(send(TARGET)));
    records.change((change) => change.settleStep(message, UNKNOWN));
    expect(() =>
      records.change((change) =>
        change.deleteLogin(account, { how: 'delivered', step, message_id }),
      ),
    ).toThrow(/did not deliver/);
    expect(records.login(account)).not.toBeNull();

    message.n = 2;
    deliver(TARGET, message_id);
    expect(records.login(account)).toBeNull();
    expect(() => records.change((change) => change.setLoginState(account, 'held'))).toThrow();
  });

  it('has a login that no other account can show', () => {
    const { key } = made();
    const account = records.change((change) => {
      change.settleStep<'make_account'>(key, DONE);
      return change.adoptMadeAccount(key, TARGET);
    });
    const other = addAccount('jellyfin', 'b') as AccountId<'jellyfin'>;
    raw((db) => db.prepare('UPDATE logins SET account_id = ?').run(other));
    expect(records.login(account)).toBeNull();
    expect(() => records.login(other)).toThrow(/does not belong/);
  });
});

describe('secrets', () => {
  it('are in no readable column, and in no file as plain text', () => {
    const secrets = {
      jellyfin: 'invented-jellyfin-key' as Secret,
      emby: 'invented-emby-key' as Secret,
      token: 'invented-discord-token' as Secret,
      state: 'invented-saved-state',
      password: PASSWORD,
      kept: 'invented-password-kept' as Secret,
    };
    const { key } = waiting('make_account');
    const second = waiting('make_account', addMember('2')).key;
    records.change((change) => {
      change.saveSetting('jellyfin', {
        state: 'connected',
        url: 'http://jellyfin.test',
        key: secrets.jellyfin,
        server_id: JELLYFIN,
        key_name: null,
        public_url: null,
        template_id: null,
      });
      change.saveSetting('emby', {
        state: 'connected',
        url: 'http://emby.test',
        key: secrets.emby,
        server_id: EMBY,
      });
      change.saveSetting('discord', {
        on: true,
        token: secrets.token,
        application_id: null,
        server_id: null,
      });
      sendMake(change, key);
      sendMake(change, second, secrets.kept);
      change.settleStep<'make_account'>(second, { state: 'done', value: FACTS.make_account });
      change.adoptMadeAccount(second, TARGET);
    });
    records.savedState('emby_history').save({ secret: secrets.state });

    const readable = raw((db) => {
      const cells: string[] = [];
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
      for (const { name } of tables)
        for (const row of db.prepare(`SELECT * FROM ${String(name)}`).all())
          for (const [column, value] of Object.entries(row))
            if (column !== 'encrypted') cells.push(String(value));
      return cells.join('\n');
    });
    expect(readable).toContain(NAME);
    const files = readdirSync(folder);
    expect(files.sort()).toEqual([
      'jellyport-1.db',
      'jellyport-1.db-shm',
      'jellyport-1.db-wal',
      'jellyport-1.key',
      'jellyport-1.lock',
    ]);
    for (const secret of Object.values(secrets)) {
      expect(readable).not.toContain(secret);
      // Reading the lock of the folder in this process would free it.
      for (const name of files.filter((name) => name !== 'jellyport-1.lock'))
        expect(readFileSync(join(folder, name)).includes(secret)).toBe(false);
    }
    for (const name of files) expect(statSync(join(folder, name)).mode & 0o777).toBe(0o600);
    // They are there all the same.
    expect(records.connections().discord.token).toBe(secrets.token);
    expect(records.stepLogin(key)!.password).toBe(secrets.password);
    expect(records.savedState('emby_history').load()).toEqual({ secret: secrets.state });
    expect(records.savedState('jellyfin_backup').load()).toBeNull();
  });

  it('are refused in a readable column, whatever the types were told', () => {
    const person = addMember();
    const line = {
      person_id: person,
      code: 'person_added' as const,
      facts: { name: 'x', password: PASSWORD } as unknown as { name: string },
    };
    expect(() => records.change((change) => change.addHistory(line))).toThrow(
      /cannot hold a password/,
    );
    const { key } = waiting('turn_off', person);
    const facts = { ...FACTS.turn_off, planned: { token: 'x' } } as unknown;
    expect(() =>
      records.change((change) =>
        change.saveStepFacts<'turn_off'>(key, facts as StepFacts['turn_off']),
      ),
    ).toThrow(/cannot hold a password/);
  });
});

describe('the history', () => {
  it('is read newest first, by person, by name and page by page', () => {
    const [one, two] = [addMember('1', { nickname: 'Straße' }), addMember('2')];
    records.change((change) => {
      change.addHistory({ person_id: one, code: 'keep_changed', facts: { keep: 'free' } });
      change.addHistory({ person_id: two, code: 'person_joined', facts: { name: 'Zoë' } });
      change.addHistory({
        person_id: null,
        code: 'server_disconnected',
        facts: { server: 'emby' },
      });
      change.addHistory({
        person_id: two,
        code: 'account_gone',
        facts: { server: 'emby', account: 'Old-Name' },
      });
      change.addHistory({
        person_id: two,
        code: 'plan_changed',
        facts: { qualifies: true, was: null, plan: 'Zoë plan', missing: [] },
      });
      for (let line = 0; line < 600; line++)
        change.addHistory({ person_id: null, code: 'settings_saved', facts: { setting: 'plans' } });
    });
    const read = (query: Partial<Parameters<Records['history']>[0]>) =>
      records
        .history({ before: null, person_id: null, find: null, limit: 1000, ...query })
        .map((line) => Number(line.id));
    expect(read({ limit: 2 })).toEqual([605, 604]);
    expect(read({ limit: 0 })).toEqual([]);
    expect(read({ before: 4 as never })).toEqual([3, 2, 1]);
    expect(read({ person_id: two })).toEqual([5, 4, 2]);
    expect(read({ find: 'STRASSE' })).toEqual([1]);
    expect(read({ find: 'zoë' })).toEqual([2]);
    expect(read({ find: ' old-n' })).toEqual([4]);
    expect(read({ find: 'name-2', limit: 2 })).toEqual([5, 4]);
  });
});

describe('forgetting a server', () => {
  it('takes its accounts off the list of a decrease', () => {
    const person = addMember('1');
    const [there, here] = [addAccount('jellyfin', 'a'), addAccount('emby', 'a')];
    records.change((change) => {
      change.linkAccount(there, person, 2);
      change.linkAccount(here, person, 2);
    });
    addMember('1', { plan_smaller: true, plan_smaller_accounts: [there, here] });
    records.change((change) =>
      change.saveSetting('jellyfin', {
        ...jellyfin,
        state: 'not_connected',
        key: null,
        server_id: JELLYFIN,
      }),
    );
    expect(forget(JELLYFIN)).toEqual({ ok: true, value: { accounts: 1 } });
    expect(records.person(person)).toMatchObject({
      plan_smaller: true,
      plan_smaller_accounts: [here],
    });
  });

  const jellyfin = {
    url: 'http://jellyfin.test',
    key_name: null,
    public_url: null,
    template_id: 'template' as ServerAccountId<'jellyfin'>,
  };
  const forget = (id: string) =>
    records.change((change) => change.forgetServer('jellyfin', id as ServerId<'jellyfin'>));

  it('needs the disconnect, the right ID and no open work or waiting last copy', () => {
    expect(forget(JELLYFIN)).toEqual({
      ok: false,
      refusal: refuse('wrong_server', { server: 'jellyfin' }),
    });
    records.change((change) =>
      change.saveSetting('jellyfin', {
        ...jellyfin,
        state: 'connected',
        key: 'key' as Secret,
        server_id: JELLYFIN,
      }),
    );
    expect(forget('another')).toMatchObject({ refusal: { code: 'wrong_server' } });
    expect(forget(JELLYFIN)).toEqual({ ok: false, refusal: refuse('still_connected') });
    records.change((change) =>
      change.saveSetting('jellyfin', {
        ...jellyfin,
        state: 'not_connected',
        key: null,
        server_id: JELLYFIN,
      }),
    );
    const work = create(make(addMember()));
    const busy = { ok: false, refusal: refuse('busy', { work_id: work.id }) };
    expect(forget(JELLYFIN)).toEqual(busy);
    records.change((change) =>
      change.moveWork(work.id, {
        state: 'waiting',
        waits_for: 'next_emby_file',
        code: null,
        finished_at: null,
      }),
    );
    expect(forget(JELLYFIN)).toEqual(busy);
    stopIt(work.id);
    expect(forget(JELLYFIN)).toEqual({ ok: true, value: { accounts: 0 } });
  });

  it('removes its accounts, links and logins, and nothing else', () => {
    const { key, person } = waiting('make_account');
    const [account, emby, elsewhere] = records.change((change) => {
      change.saveSetting('jellyfin', {
        ...jellyfin,
        state: 'not_connected',
        key: null,
        server_id: JELLYFIN,
      });
      sendMake(change, key);
      change.settleStep<'make_account'>(key, { state: 'done', value: FACTS.make_account });
      const id = change.adoptMadeAccount(key, TARGET);
      const other = change.readAccount(seen('emby', 'made-1'));
      change.linkAccount(other, person, 1);
      change.addNotTheirs({ account_id: id, person_id: person });
      change.addNotTheirs({ account_id: other, person_id: person });
      change.addHistory({
        person_id: person,
        code: 'account_made',
        facts: { server: 'jellyfin', account: NAME, slot: 1 },
      });
      const same = seen('jellyfin', 'made-1', { server_id: 'another' as ServerId<'jellyfin'> });
      return [id, other, change.readAccount(same)];
    });
    stopIt(key.work_id);
    const read = (service: 'jellyfin' | 'emby' | 'discord'): Reading => ({
      service,
      scope: null,
      started_at: AT,
      finished_at: AT,
      baseline_at: null,
      first_at: null,
      code: service === 'jellyfin' ? 'wrong_server' : null,
    });
    records.change((change) => {
      for (const service of ['jellyfin', 'emby', 'discord'] as const)
        change.saveReading(read(service));
    });
    const before = records.view();
    expect(forget(JELLYFIN)).toEqual({ ok: true, value: { accounts: 1 } });
    const after = records.view();
    // The forgotten server starts as never read; what was read of the others stays.
    expect(after.readings).toEqual({ ...before.readings, jellyfin: null });
    expect(before.readings.jellyfin?.code).toBe('wrong_server');
    expect(after.accounts).toEqual(before.accounts.filter(({ id }) => id !== account));
    expect(after.accounts.map(({ id }) => id)).toEqual([emby, elsewhere]);
    expect(after.logins).toEqual([]);
    expect(after.not_theirs).toEqual([{ account_id: emby, person_id: person }]);
    expect(after.people).toEqual(before.people);
    expect(after.work).toEqual(before.work);
    expect(records.setting('jellyfin')).toMatchObject({ server_id: null, template_id: null });
    expect(records.history({ before: null, person_id: null, find: null, limit: 9 })).toHaveLength(
      1,
    );
  });
});

describe('a later upgrade', () => {
  const second: Migration = {
    version: 2,
    up: (db) => db.exec("ALTER TABLE people ADD COLUMN added TEXT NOT NULL DEFAULT 'later'"),
  };
  const upgrade = async (migrations: readonly Migration[]) => {
    records.close();
    records = await openDataFolder({ data_dir: folder, observe_only: false }, { migrations });
  };
  async function filled() {
    const { key, person } = waiting('make_account');
    records.change((change) => {
      sendMake(change, key);
      change.settleStep<'make_account'>(key, { state: 'done', value: FACTS.make_account });
      const account = change.adoptMadeAccount(key, TARGET);
      change.saveCopy(account, {
        end: 'clean',
        at: AT,
        history_at: AT,
        counts: { copied: 1, already_there: 0, unclear: 0, not_found: 0, not_written: 0 },
        from: { server_id: EMBY, account_id: 'e' as ServerAccountId<'emby'> },
      });
      change.setKeep(person, 'free');
    });
    return records.view();
  }

  it('keeps everything, runs once, and copies the database first', async () => {
    const before = await filled();
    await upgrade([...MIGRATIONS, second]);
    expect(records.view()).toEqual(before);
    expect(records.login(before.accounts[0]!.id as AccountId<'jellyfin'>)!.password).toBe(PASSWORD);
    const copy = join(folder, 'jellyport-1.db.version-1');
    expect(statSync(copy).mode & 0o777).toBe(0o600);
    const old = new DatabaseSync(copy, { readOnly: true });
    expect(old.prepare('PRAGMA user_version').get()!.user_version).toBe(1);
    expect(old.prepare('SELECT count(*) AS n FROM accounts').get()!.n).toBe(1);
    old.close();
    expect(raw((db) => db.prepare('SELECT added FROM people').get()!.added)).toBe('later');

    const time = statSync(copy).mtimeMs;
    await upgrade([...MIGRATIONS, second]);
    expect(records.view()).toEqual(before);
    expect(statSync(copy).mtimeMs).toBe(time);
    // The code of version 1 does not open it any more.
    records.close();
    await expect(openRecords({ data_dir: folder, observe_only: false })).rejects.toMatchObject({
      code: 'database_too_new',
    });
  });

  it('that fails changes nothing, and can be tried again', async () => {
    const before = await filled();
    const broken: Migration = {
      version: 2,
      up: (db) => {
        second.up(db);
        db.exec('DELETE FROM logins');
        throw new Error('broken');
      },
    };
    await expect(upgrade([...MIGRATIONS, broken])).rejects.toThrow('broken');
    records = await openRecords({ data_dir: folder, observe_only: false });
    expect(records.view()).toEqual(before);
    await upgrade([...MIGRATIONS, second]);
    expect(records.view()).toEqual(before);
  });

  /** The usual way to change a list of values: a new table, a copy, and the old name again. */
  const rebuild = (table: string, was: string, is: string): Migration => ({
    version: 2,
    up: (db) => {
      const sql = (type: string) =>
        db
          .prepare('SELECT sql FROM sqlite_master WHERE type = ? AND tbl_name = ? AND sql NOT NULL')
          .all(type, table)
          .map((row) => String(row.sql));
      const [made, indexes] = [sql('table')[0]!, sql('index')];
      expect(made).toContain(was);
      db.exec(made.replace(`TABLE ${table}`, `TABLE ${table}_new`).replace(was, is));
      db.exec(`INSERT INTO ${table}_new SELECT * FROM ${table};
        DELETE FROM sqlite_sequence WHERE name = '${table}_new';
        INSERT INTO sqlite_sequence (name, seq)
          SELECT '${table}_new', seq FROM sqlite_sequence WHERE name = '${table}';
        DROP TABLE ${table};
        ALTER TABLE ${table}_new RENAME TO ${table}`);
      for (const index of indexes) db.exec(index);
    },
  });

  it('that rebuilds the accounts keeps their logins and the refused guesses', async () => {
    const { accounts } = await filled();
    const id = accounts[0]!.id as AccountId<'jellyfin'>;
    const other = addMember('2');
    records.change((change) => change.addNotTheirs({ account_id: id, person_id: other }));
    const before = records.view();
    expect([before.logins.length, before.not_theirs.length]).toEqual([1, 1]);
    await upgrade([...MIGRATIONS, rebuild('accounts', "'emby_ended'", "'emby_ended', 'new'")]);
    expect(records.view()).toEqual(before);
    expect(records.login(id)!.password).toBe(PASSWORD);
    raw((db) => db.prepare("UPDATE accounts SET is_on = 0, off_by = 'new' WHERE id = ?").run(id));

    // Foreign keys are on again for everything that follows.
    records.change((change) => change.unlinkAccount(id));
    const nobody = 99 as PersonId;
    expect(() => records.change((change) => change.linkAccount(id, nobody, 2))).toThrow(/FOREIGN/);
  });

  it('that rebuilds the accounts never gives an ID out again', async () => {
    await filled();
    const highest = addAccount('emby', 'gone');
    raw((db) => db.prepare('DELETE FROM accounts WHERE id = ?').run(highest));
    await upgrade([...MIGRATIONS, rebuild('accounts', "'emby_ended'", "'emby_ended', 'new'")]);
    expect(addAccount('emby', 'next')).toBeGreaterThan(highest);
  });

  it('that rebuilds the work keeps its steps', async () => {
    const before = await filled();
    await upgrade([...MIGRATIONS, rebuild('work', "'send_login')", "'send_login', 'new')")]);
    expect(records.view()).toEqual(before);
    expect(records.view().steps).toHaveLength(1);
  });

  it('that would leave a row without the one it names is refused', async () => {
    const before = await filled();
    const orphans: Migration = { version: 2, up: (db) => db.exec('DELETE FROM accounts') };
    await expect(upgrade([...MIGRATIONS, orphans])).rejects.toThrow(/row that is gone/);
    records = await openRecords({ data_dir: folder, observe_only: false });
    expect(records.view()).toEqual(before);
  });
});
