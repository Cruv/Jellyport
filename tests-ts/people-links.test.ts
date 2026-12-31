import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  Account,
  AccountRead,
  LeftHolds,
  NewWork,
  Occasion,
  PersonRead,
  Records,
  Target,
  Work,
} from '../server/contracts.js';
import { openRecords } from '../server/db/index.js';
import type {
  AccountId,
  DiscordId,
  LeavableQuestion,
  MediaServer,
  Need,
  PersonId,
  Secret,
  Seen,
  Slot,
  Time,
  WorkId,
} from '../server/http/answers.js';
import { smallerPlan } from '../server/people/facts.js';
import { createLinks, type Listed, type Links } from '../server/people/links.js';
import { matches } from '../server/people/matches.js';
import { offers } from '../server/people/offers.js';
import { listed, questions, turnsOff, turnsOn, worldOf } from '../server/people/questions.js';
import { seenOfPerson } from '../server/people/seen.js';
import { refuse } from '../server/refuse.js';
import { backups, CURRENT } from './fixtures/people-input.js';
import {
  EMBY_SERVER,
  JELLYFIN_SERVER,
  onJellyfin,
  PAID,
  plan,
  PLANS,
  role,
} from './fixtures/people-records.js';

const JOINED = '2030-01-01T00:00:00.000Z';
const FIRST = '2030-01-10T00:00:00.000Z';
const AFTER_FIRST = '2030-01-20T00:00:00.000Z';
const NOW = '2030-02-01T00:00:00.000Z';
const LATER = '2030-02-01T00:05:00.000Z';
const OLD = 'an-old-value' as Seen;

let folder: string;
let records: Records;
let links: Links;
/** The questions that are open in a test, with what "leave it" holds. */
let open: Partial<Record<LeavableQuestion, string>>;
const leftHolds: LeftHolds = (_, { question }) => open[question] ?? null;
/** Questions that a test hands in beside those of the records. */
let asked_too: readonly Need[];
/** Whom the People list shows, by its own rule. */
const onTheList: Listed = (view) => {
  const input = [view, matches(view, NOW), CURRENT, backups(), NOW] as const;
  return listed(worldOf(...input), [...questions(...input), ...asked_too]);
};
/** The time of an answer. */
let clock: Time;

async function start(observe_only = false) {
  records = await openRecords({ data_dir: folder, observe_only });
  links = createLinks({ records, now: () => clock, leftHolds, listed: onTheList, observe_only });
}
beforeEach(async () => {
  open = {};
  asked_too = [];
  clock = NOW;
  folder = mkdtempSync(join(tmpdir(), 'jellyport-links-'));
  await start();
  records.change((change) => {
    const connection = { state: 'connected', url: 'http://127.0.0.1:9' } as const;
    const key = 'invented-key' as Secret;
    change.saveSetting('emby', { ...connection, key, server_id: EMBY_SERVER });
    change.saveSetting('jellyfin', {
      ...connection,
      key,
      server_id: JELLYFIN_SERVER,
      key_name: null,
      public_url: null,
      template_id: onJellyfin('template'),
    });
    change.saveSetting('plans', PLANS);
    change.saveReading({
      service: 'discord',
      scope: 'scope',
      started_at: FIRST,
      finished_at: FIRST,
      baseline_at: FIRST,
      first_at: FIRST,
      code: null,
    });
  });
});
afterEach(() => {
  records.close();
  rmSync(folder, { recursive: true, force: true });
});

const member = (name: string, more: Partial<Omit<PersonRead, 'discord_id'>> = {}): PersonId =>
  records.change((change) =>
    change.readPerson({
      discord_id: `member-${name}` as DiscordId,
      name,
      nickname: null,
      display_name: null,
      joined_at: JOINED,
      name_changed_at: null,
      in_server: true,
      roles: PAID,
      plan: plan('brigantine'),
      plan_was: null,
      plan_smaller: false,
      plan_smaller_accounts: null,
      plan_changed_at: null,
      qualifies: true,
      qualifies_changed_at: null,
      ever_qualified: true,
      ...more,
    }),
  );
const account = (server: MediaServer, name: string, more: Partial<AccountRead> = {}): AccountId =>
  records.change((change) =>
    change.readAccount({
      server,
      server_id: server === 'emby' ? EMBY_SERVER : JELLYFIN_SERVER,
      account_id: `${server}-${name}`,
      name,
      protected: false,
      last_seen_at: FIRST,
      missing_since: null,
      is_on: true,
      ...more,
    } as AccountRead),
  );
const linked = (id: AccountId, person: PersonId, slot: Slot = 1) => {
  records.change((change) => change.linkAccount(id, person, slot));
  return id;
};
const turnedOff = (id: AccountId, off_by: 'plan' | 'owner' | 'emby_ended') =>
  records.change((change) => change.setAccountOn(id, { is_on: false, off_by, off_at: FIRST }));
const create = (work: NewWork): Work => {
  const created = records.change((change) => change.createWork(work));
  if (created.how !== 'created') throw new Error(`Expected new work, got ${created.how}.`);
  return created.work;
};
const made = (person_id: PersonId, slot: Slot = 1, typed_name: string | null = null) =>
  create({
    person_id,
    kind: 'make',
    asked: { accounts: [{ slot, typed_name }] },
    by: 'owner',
    request_id: 'a-make',
  });
const keyOf = (work: Work) => ({ work_id: work.id, n: 0, attempt: 1 });
/** Runs work and marks its request as sent, without a server. */
const sendSwitch = (work: Work, action: 'turn_on' | 'turn_off', id: AccountId) =>
  records.change((change) => {
    const { server, server_id, account_id, name } = change.account(id)!;
    const facts = { item: 0, planned: null, is_on: null };
    const target = { server, server_id, account_id, name } as Target;
    const progress = { state: 'running', waits_for: null, code: null, finished_at: null } as const;
    change.moveWork(work.id, progress);
    change.addStep(keyOf(work), action, facts);
    change.markSent<'turn_on' | 'turn_off'>({
      key: keyOf(work),
      action,
      target,
      facts,
      login: null,
    });
  });
/** Nothing that can be looked at first says no to this account, only the database itself. */
const refuseToChange = (id: AccountId) => {
  const db = new DatabaseSync(join(folder, 'jellyport-1.db'));
  db.exec(`CREATE TRIGGER refuse_one BEFORE UPDATE ON accounts WHEN NEW.id = ${id}
    BEGIN SELECT RAISE(ABORT, 'refused by the test'); END`);
  db.close();
};
/** A last copy of End Emby that waits for the next file. */
const lastCopy = (person_id: PersonId, emby: AccountId, jellyfin: AccountId) => {
  const pair = { emby, jellyfin } as { emby: AccountId<'emby'>; jellyfin: AccountId<'jellyfin'> };
  const { id } = create({
    person_id,
    kind: 'end_emby',
    asked: { pairs: [pair] },
    by: 'owner',
    request_id: 'an-end',
  });
  const waiting = { state: 'waiting', code: null, finished_at: null } as const;
  records.change((change) => change.moveWork(id, { ...waiting, waits_for: 'next_emby_file' }));
  return id;
};
const held = (person_id: PersonId, kind: 'make' | 'turn_off') => {
  const by = { person_id, by: 'automatic', occasion: FIRST as Occasion, held: true } as const;
  return create(
    kind === 'make'
      ? { ...by, kind, asked: { accounts: [{ slot: 1, typed_name: null }] } }
      : { ...by, kind, asked: { accounts: [], because: 'plan' } },
  ).id;
};

/** Chooses another template in Setup. */
const choose = (id: string) =>
  records.change((change) =>
    change.saveSetting('jellyfin', {
      ...change.setting('jellyfin'),
      template_id: onJellyfin(id),
    }),
  );

const seen = () => links.list().seen;
const seenOf = (person: PersonId) => seenOfPerson(records.view(), records.person(person)!);
const linkOf = (id: AccountId) => {
  const { person_id, slot, linked_by } = records.account(id) as Account;
  return person_id === null ? null : [person_id, slot, linked_by];
};
const history = (person_id: PersonId | null = null) =>
  records
    .history({ before: null, person_id, find: null, limit: 100 })
    .map(({ code, facts }) => ({ code, facts }))
    .reverse();
/** Everything that an answer could write. */
const everything = () => {
  const { people, accounts, not_theirs, answers, work, steps, logins } = records.view();
  return { people, accounts, not_theirs, answers, work, steps, logins, history: history() };
};
/** Runs an answer that must be refused, and looks that it wrote nothing. */
function refused(answer: () => { ok: boolean; refusal?: unknown }) {
  const before = everything();
  const result = answer();
  expect(result.ok).toBe(false);
  expect(everything()).toEqual(before);
  return result.refusal;
}
function done<T>(result: { ok: true; value: T } | { ok: false; refusal: { code: string } }): T {
  if (!result.ok) throw new Error(`Expected an answer, got ${result.refusal.code}.`);
  return result.value;
}
const code = (value: string) => expect.objectContaining({ code: value });

describe('looking', () => {
  it('links nobody, however sure it is', () => {
    member('river');
    const id = account('emby', 'river');
    const before = everything();
    expect(links.list().same_name).toHaveLength(1);
    expect(everything()).toEqual(before);
    expect(linkOf(id)).toBeNull();
  });
});

describe('accepting', () => {
  it('links a whole list, each with its history', () => {
    const [river, lake] = [member('river'), member('lake')];
    const [a, b] = [account('emby', 'river'), account('jellyfin', 'Lake')];
    const list = [
      { account: a, person_id: river, slot: 1 },
      { account: b, person_id: lake, slot: 2 },
    ] as const;
    const results = done(links.accept({ seen: seen(), links: list }));
    expect(results).toEqual([
      { person_id: river, account: a, work: null, refusal: null, cancelled: [] },
      { person_id: lake, account: b, work: null, refusal: null, cancelled: [] },
    ]);
    expect([linkOf(a), linkOf(b)]).toEqual([
      [river, 1, 'owner'],
      [lake, 2, 'owner'],
    ]);
    expect(history(lake)).toEqual([
      { code: 'account_linked', facts: { server: 'jellyfin', account: 'Lake', slot: 2 } },
    ]);
  });

  it('refuses the whole list when it changed since it was shown, and when it comes twice', () => {
    const river = member('river');
    const id = account('emby', 'river');
    const shown = seen();
    const row = { account: id, person_id: river, slot: 1 } as const;
    account('emby', 'somebody-new');
    const refusal = refused(() => links.accept({ seen: shown, links: [row] }));
    expect(refusal).toEqual(refuse('changed', { seen: seen(), account: null, is_on: null }));
    const present = seen();
    done(links.accept({ seen: present, links: [row] }));
    expect(refused(() => links.accept({ seen: present, links: [row] }))).toEqual(code('changed'));
  });

  it('gives an account to one of two people who are given it at the same moment', () => {
    const [river, lake] = [member('river'), member('lake')];
    const id = account('emby', 'boat');
    const shown = seen();
    const give = (person_id: PersonId) =>
      links.accept({ seen: shown, links: [{ account: id, person_id, slot: 1 }] });
    done(give(river));
    expect(refused(() => give(lake))).toEqual(code('changed'));
    expect(linkOf(id)).toEqual([river, 1, 'owner']);
  });

  it('refuses a list in which a name or a join date is not the one that was shown', () => {
    const river = member('river');
    const id = account('emby', 'river');
    const give = (value: Seen) =>
      links.accept({ seen: value, links: [{ account: id, person_id: river, slot: 1 }] });
    let shown = seen();
    member('river', { joined_at: AFTER_FIRST });
    expect(refused(() => give(shown))).toEqual(code('changed'));
    shown = seen();
    account('emby', 'river', { name: 'renamed' });
    expect(refused(() => give(shown))).toEqual(code('changed'));
  });

  it('links only what was answered, also when the partner account is as sure or a guess is there', () => {
    const river = member('river');
    const [emby, jellyfin] = [account('emby', 'river'), account('jellyfin', 'river')];
    member('lake');
    const guess = account('emby', 'Lake');
    const list = links.list();
    expect([list.same_name.length, list.guesses.length]).toEqual([2, 1]);
    done(links.accept({ seen: seen(), links: [{ account: emby, person_id: river, slot: 1 }] }));
    expect([linkOf(emby), linkOf(jellyfin), linkOf(guess)]).toEqual([
      [river, 1, 'owner'],
      null,
      null,
    ]);
  });

  it('gives no access and links nothing else: any name, any person, also without a plan', () => {
    const river = member('river', { roles: [], plan: null, qualifies: false });
    const off = account('emby', 'another name', { is_on: false });
    const partner = account('jellyfin', 'another name');
    const row = { account: off, person_id: river, slot: 3 } as const;
    expect(done(links.accept({ seen: seen(), links: [row] }))[0]!.refusal).toBeNull();
    // The same again, with the present list.
    const before = everything();
    expect(done(links.accept({ seen: seen(), links: [row] }))[0]!.refusal).toMatchObject({
      code: 'changed',
    });
    expect(everything()).toEqual(before);
    expect([linkOf(off), linkOf(partner)]).toEqual([[river, 3, 'owner'], null]);
    expect(records.account(off)!.is_on).toBe(false);
    expect([records.view().work, records.view().steps]).toEqual([[], []]);
  });

  it('refuses a list that nobody can mean', () => {
    const river = member('river');
    const [a, b] = [account('emby', 'river'), account('emby', 'boat')];
    const row = (id: AccountId, slot: number) => ({
      account: id,
      person_id: river,
      slot: slot as Slot,
    });
    for (const list of [[], [row(a, 1), row(a, 2)], [row(a, 1), row(b, 1)], [row(a, 4)]])
      expect(refused(() => links.accept({ seen: seen(), links: list }))).toEqual(
        code('bad_request'),
      );
  });

  it('saves the other rows when one cannot be saved', () => {
    const river = member('river');
    const lake = member('lake');
    const boat = member('boat');
    const [a, b, c] = [account('emby', 'river'), account('emby', 'lake'), account('jellyfin', 'x')];
    made(lake, 1, 'x');
    const results = done(
      links.accept({
        seen: seen(),
        links: [
          { account: a, person_id: river, slot: 1 },
          { account: c, person_id: boat, slot: 1 },
          { account: b, person_id: lake, slot: 1 },
        ],
      }),
    );
    // The name `x` has an unfinished make, whoever it is for.
    const work_id = records.view().work[0]!.id;
    expect(results.map(({ refusal }) => refusal)).toEqual([
      null,
      refuse('busy', { work_id }),
      null,
    ]);
    expect([linkOf(a), linkOf(b), linkOf(c)]).toEqual([
      [river, 1, 'owner'],
      [lake, 1, 'owner'],
      null,
    ]);
  });

  it('has a result for every row when the database refuses one in the middle', () => {
    const rows = ['river', 'lake', 'boat'].map((name) => ({
      account: account('emby', name),
      person_id: member(name),
      slot: 1 as const,
    }));
    refuseToChange(rows[1]!.account);
    const results = done(links.accept({ seen: seen(), links: rows }));
    expect(results.map(({ refusal }) => refusal)).toEqual([null, refuse('unexpected'), null]);
    expect(rows.map((row) => linkOf(row.account)?.[0] ?? null)).toEqual([
      rows[0]!.person_id,
      null,
      rows[2]!.person_id,
    ]);
    expect(history(rows[1]!.person_id)).toEqual([]);
  });

  it('knows a template that is off, so that the list never offers what an answer refuses', () => {
    const template = account('jellyfin', 'river', {
      account_id: onJellyfin('template'),
      is_on: false,
    });
    member('river');
    expect(records.view().settings.jellyfin).toMatchObject({
      template_id: null,
      chosen_template_id: onJellyfin('template'),
    });
    const list = links.list();
    expect(list.protected_no_move.map(({ id }) => id)).toEqual([template]);
    expect([list.same_name, list.guesses, list.rest]).toEqual([[], [], []]);
    expect(refused(() => links.notInDiscord({ seen: list.seen, accounts: [template] }))).toEqual(
      code('protected_account'),
    );
    const row = { account: template, person_id: member('lake'), slot: 1 } as const;
    const [result] = done(links.accept({ seen: seen(), links: [row] }));
    expect(result!.refusal).toEqual(code('protected_account'));
    expect(linkOf(template)).toBeNull();
  });

  it('refuses a newcomer in a list, and accepts one alone', () => {
    const river = member('river', { joined_at: AFTER_FIRST });
    const lake = member('lake');
    const [a, b] = [account('emby', 'river'), account('emby', 'lake')];
    const row = { account: a, person_id: river, slot: 1 } as const;
    const list = [row, { account: b, person_id: lake, slot: 1 } as const];
    const results = done(links.accept({ seen: seen(), links: list }));
    expect(results.map(({ refusal }) => refusal)).toEqual([
      refuse('newcomer', { person_id: river, since: AFTER_FIRST }),
      null,
    ]);
    expect(linkOf(a)).toBeNull();
    expect(done(links.accept({ seen: seen(), links: [row] }))[0]!.refusal).toBeNull();
    expect(linkOf(a)).toEqual([river, 1, 'owner']);
  });

  it('refuses in each row what cannot be linked', () => {
    const river = member('river');
    const lake = member('lake');
    const boss = account('emby', 'boss', { protected: true });
    const gone = account('emby', 'gone', { missing_since: FIRST });
    const template = account('jellyfin', 'template', {
      account_id: onJellyfin('template'),
      is_on: false,
    });
    const hers = linked(account('emby', 'lake'), lake);
    const free = account('emby', 'free');
    const one = (id: AccountId, person_id: PersonId, slot: Slot = 1) =>
      done(links.accept({ seen: seen(), links: [{ account: id, person_id, slot }] }))[0]!.refusal;
    const before = everything();
    expect(one(boss, river)).toEqual(code('protected_account'));
    // Off, so the view leaves it out as a template. It is one all the same.
    expect(one(template, river)).toEqual(code('protected_account'));
    expect(one(gone, river)).toEqual(code('account_missing'));
    expect(one(hers, river)).toMatchObject({ code: 'changed', facts: { account: { id: hers } } });
    expect(one(free, lake)).toMatchObject({ code: 'changed', facts: { account: { id: hers } } });
    expect(one(999 as AccountId, river)).toEqual(code('not_found'));
    expect(one(free, 999 as PersonId)).toEqual(code('not_found'));
    records.change((change) => {
      const emby = change.setting('emby');
      change.saveSetting('emby', { ...emby, state: 'not_connected' });
    });
    expect(one(free, river)).toEqual(refuse('not_connected', { service: 'emby' }));
    expect(everything()).toEqual(before);
  });

  it('refuses a slot that open work of theirs makes', () => {
    const river = member('river');
    const id = account('jellyfin', 'boat');
    const work_id = made(river, 1).id;
    const ask = (slot: Slot) =>
      done(links.accept({ seen: seen(), links: [{ account: id, person_id: river, slot }] }))[0]!;
    expect(ask(1).refusal).toEqual(refuse('busy', { work_id }));
    expect(ask(2).refusal).toBeNull();
  });

  it('moves an account from somebody not in Discord to a member, and cancels its last copy', () => {
    const river = member('river');
    const [emby, jellyfin] = [account('emby', 'aunt'), account('jellyfin', 'aunt')];
    done(links.notInDiscord({ seen: seen(), accounts: [emby] }));
    const aunt = records.account(emby)!.person_id!;
    linked(jellyfin, aunt);
    const copy = lastCopy(aunt, emby, jellyfin);
    const row = { account: emby, person_id: river, slot: 1 } as const;
    expect(done(links.accept({ seen: seen(), links: [row] }))[0]).toMatchObject({
      refusal: null,
      cancelled: [copy],
    });
    expect(linkOf(emby)).toEqual([river, 1, 'owner']);
    expect(records.work(copy)).toMatchObject({ state: 'stopped', code: 'stopped_by_owner' });
    expect(history(aunt).slice(-2)).toEqual([
      {
        code: 'work_ended',
        facts: { kind: 'end_emby', state: 'stopped', code: 'stopped_by_owner' },
      },
      { code: 'account_unlinked', facts: { server: 'emby', account: 'aunt' } },
    ]);
  });

  it('takes no account from somebody with open work', () => {
    const river = member('river');
    const id = account('emby', 'aunt');
    done(links.notInDiscord({ seen: seen(), accounts: [id] }));
    const aunt = records.account(id)!.person_id!;
    const work_id = made(aunt).id;
    const row = { account: id, person_id: river, slot: 1 } as const;
    expect(done(links.accept({ seen: seen(), links: [row] }))[0]!.refusal).toEqual(
      refuse('busy', { work_id }),
    );
    expect(linkOf(id)).toEqual([aunt, 1, 'owner']);
  });

  it('is quick enough for a long list', () => {
    const list = Array.from({ length: 250 }, (_, i) => ({
      person_id: member(`member${i}`),
      account: account('emby', `member${i}`),
      slot: 1 as const,
    }));
    const began = performance.now();
    const results = done(links.accept({ seen: seen(), links: list }));
    expect(results.every(({ refusal }) => refusal === null)).toBe(true);
    expect(performance.now() - began).toBeLessThan(20_000);
  }, 60_000);
});

describe('saying no', () => {
  it('never offers the account to them again', () => {
    const river = member('river');
    const id = account('emby', 'River');
    const list = done(links.no({ seen: seen(), account: id, person_id: river }));
    expect(list).toMatchObject({ same_name: [], guesses: [], rest: [{ id }] });
    expect(list.seen).toBe(seen());
    expect(history(river)).toEqual([
      { code: 'guess_refused', facts: { server: 'emby', account: 'River' } },
    ]);
  });

  it('is refused for a list that changed, a repeat, and what was not offered', () => {
    const [river, lake] = [member('river'), member('lake')];
    const id = account('emby', 'river');
    const ask = (value: Seen, person_id = river) =>
      links.no({ seen: value, account: id, person_id });
    const shown = seen();
    expect(refused(() => ask(OLD))).toEqual(code('changed'));
    expect(refused(() => ask(shown, lake))).toEqual(code('changed'));
    expect(refused(() => ask(shown, 999 as PersonId))).toEqual(code('not_found'));
    done(ask(shown));
    expect(refused(() => ask(shown))).toEqual(code('changed'));
  });
});

describe('not in Discord', () => {
  it('makes a person with free access for each account', () => {
    member('river');
    const [a, b] = [account('emby', 'aunt'), account('jellyfin', 'aunt')];
    const list = done(links.notInDiscord({ seen: seen(), accounts: [a, b] }));
    expect(list.rest).toEqual([]);
    const people = [a, b].map((id) => records.person(records.account(id)!.person_id!)!);
    expect(people[0]!.id).not.toBe(people[1]!.id);
    for (const person of people)
      expect(person).toMatchObject({ name: 'aunt', discord_id: null, keep: 'free' });
    expect(history(people[0]!.id)).toEqual([
      { code: 'person_added', facts: { name: 'aunt' } },
      { code: 'account_linked', facts: { server: 'emby', account: 'aunt', slot: 1 } },
    ]);
    // Work is made for nobody here.
    expect(records.view().work).toEqual([]);
  });

  it('saves nothing for a list that changed, a repeat, or one wrong row', () => {
    const lake = member('lake');
    const [a, b] = [account('emby', 'aunt'), account('emby', 'boss', { protected: true })];
    const hers = linked(account('emby', 'lake'), lake);
    const ask = (value: Seen, accounts: AccountId[]) =>
      links.notInDiscord({ seen: value, accounts });
    const shown = seen();
    expect(refused(() => ask(OLD, [a]))).toEqual(code('changed'));
    expect(refused(() => ask(shown, []))).toEqual(code('bad_request'));
    expect(refused(() => ask(shown, [a, a]))).toEqual(code('bad_request'));
    expect(refused(() => ask(shown, [a, b]))).toEqual(code('protected_account'));
    expect(refused(() => ask(shown, [a, hers]))).toEqual(code('changed'));
    expect(refused(() => ask(shown, [a, 999 as AccountId]))).toEqual(code('not_found'));
    done(ask(shown, [a]));
    expect(refused(() => ask(shown, [a]))).toEqual(code('changed'));
  });

  it('saves no row when the records refuse one in the middle', () => {
    const ids = ['aunt', 'uncle', 'niece'].map((name) => account('emby', name));
    refuseToChange(ids[1]!);
    const before = everything();
    expect(() => links.notInDiscord({ seen: seen(), accounts: ids })).toThrow(
      'refused by the test',
    );
    expect(everything()).toEqual(before);
    expect(ids.map(linkOf)).toEqual([null, null, null]);
  });

  it('is said of an account that fits several people only for that account alone', () => {
    member('river');
    member('lake', { nickname: 'River' });
    const several = account('emby', 'river');
    const rest = ['aunt', 'uncle'].map((name) => account('emby', name));
    const before = links.list();
    expect(before.fits_several.map((m) => m.account.id)).toEqual([several]);
    const ask = (accounts: AccountId[]) => links.notInDiscord({ seen: seen(), accounts });
    expect(refused(() => ask([...rest, several]))).toMatchObject({
      code: 'changed',
      facts: { account: { id: several } },
    });
    // The answer for the rest does not touch it.
    const after = done(ask(before.rest.map(({ id }) => id)));
    expect(after.rest).toEqual([]);
    expect(after.fits_several).toEqual(before.fits_several);
    expect(linkOf(several)).toBeNull();
    done(ask([several]));
    expect(records.person(records.account(several)!.person_id!)).toMatchObject({
      name: 'river',
      discord_id: null,
    });
  });

  it('leaves out a name with an unfinished make', () => {
    const river = member('river');
    const id = account('jellyfin', 'River');
    const work_id = made(river).id;
    expect(refused(() => links.notInDiscord({ seen: seen(), accounts: [id] }))).toEqual(
      refuse('busy', { work_id }),
    );
  });
});

describe('not theirs', () => {
  it('holds after a restart and another reading, as "not in Discord" does', async () => {
    const river = member('river');
    const [a, b] = [linked(account('emby', 'river'), river), account('jellyfin', 'river')];
    done(links.notTheirs({ person_id: river, seen: seenOf(river), account: a }));
    done(links.notInDiscord({ seen: seen(), accounts: [b] }));
    const holder = linkOf(b);
    records.close();
    await start();
    member('river');
    account('emby', 'river');
    account('jellyfin', 'river');
    const list = links.list();
    expect([...list.same_name, ...list.guesses]).toEqual([]);
    expect(list.rest.map(({ id }) => id)).toEqual([a]);
    expect(linkOf(b)).toEqual(holder);
  });

  it('unlinks, cancels the waiting copy, and does not offer the account again', () => {
    const river = member('river');
    const [emby, jellyfin] = [
      linked(account('emby', 'river'), river),
      linked(account('jellyfin', 'river'), river),
    ];
    const copy = lastCopy(river, emby, jellyfin);
    const ask = { person_id: river, seen: seenOf(river), account: emby };
    done(links.notTheirs(ask));
    expect([linkOf(emby), linkOf(jellyfin)]).toEqual([null, [river, 1, 'owner']]);
    expect(records.work(copy)).toMatchObject({
      state: 'stopped',
      code: 'stopped_by_owner',
      facts: { stopped: refuse('stopped_by_owner', { copy: null }) },
    });
    // The page of the person shows the cancelled copy by its line in the history.
    const ended = { kind: 'end_emby', state: 'stopped', code: 'stopped_by_owner' };
    expect(history(river)).toEqual([
      { code: 'work_ended', facts: ended },
      { code: 'account_unlinked', facts: { server: 'emby', account: 'river' } },
    ]);
    const list = links.list();
    expect([...list.same_name, ...list.guesses]).toEqual([]);
    expect(list.rest.map(({ id }) => id)).toEqual([emby]);
    expect(refused(() => links.notTheirs(ask))).toEqual(code('changed'));
  });

  it('unlinks a template that is off, and nothing is done to it', () => {
    const river = member('river');
    const template = linked(account('jellyfin', 'river', { is_on: false }), river);
    choose('jellyfin-river');
    expect(records.view().settings.jellyfin.template_id).toBeNull();
    done(links.notTheirs({ person_id: river, seen: seenOf(river), account: template }));
    expect(linkOf(template)).toBeNull();
    expect([records.view().work, records.view().steps]).toEqual([[], []]);
    const list = links.list();
    expect(list.protected_no_move.map(({ id }) => id)).toEqual([template]);
    expect([list.can_be_picked, list.rest]).toEqual([[], []]);
  });

  it('leaves the waiting copy of another account alone', () => {
    const river = member('river');
    const other = linked(account('emby', 'boat'), river, 2);
    const copy = lastCopy(
      river,
      linked(account('emby', 'river'), river),
      linked(account('jellyfin', 'river'), river),
    );
    done(links.notTheirs({ person_id: river, seen: seenOf(river), account: other }));
    expect(records.work(copy)!.state).toBe('waiting');
    expect(history(river).map((line) => line.code)).toEqual(['account_unlinked']);
  });

  it('is refused while the last copy has a request out', () => {
    const river = member('river');
    const [emby, jellyfin] = [
      linked(account('emby', 'river'), river),
      linked(account('jellyfin', 'river'), river),
    ];
    const work_id = lastCopy(river, emby, jellyfin);
    const waits = { state: 'waiting', code: null, finished_at: null } as const;
    sendSwitch(records.work(work_id)!, 'turn_off', emby);
    records.change((change) => change.moveWork(work_id, { ...waits, waits_for: 'next_emby_file' }));
    expect(
      refused(() => links.notTheirs({ person_id: river, seen: seenOf(river), account: emby })),
    ).toEqual(refuse('busy', { work_id }));
  });

  it('is refused for a stale page, a stranger, an account of somebody else, and open work', () => {
    const [river, lake] = [member('river'), member('lake')];
    const hers = linked(account('emby', 'lake'), lake);
    const his = linked(account('emby', 'river'), river);
    const ask = (id: AccountId, value = seenOf(river), person_id = river) =>
      links.notTheirs({ person_id, seen: value, account: id });
    expect(refused(() => ask(his, OLD))).toEqual(
      refuse('changed', { seen: seenOf(river), account: null, is_on: null }),
    );
    expect(refused(() => ask(his, OLD, 999 as PersonId))).toEqual(code('not_found'));
    expect(refused(() => ask(hers))).toMatchObject({
      code: 'not_linked',
      facts: { account: { id: hers } },
    });
    expect(refused(() => ask(999 as AccountId))).toEqual(refuse('not_linked', { account: null }));
    const work_id = made(river, 2).id;
    expect(refused(() => ask(his))).toEqual(refuse('busy', { work_id }));
  });
});

describe('free access', () => {
  const NO_PLAN = { roles: [], plan: null, qualifies: false } as const;
  const ask = (
    person_id: PersonId,
    keep: 'free' | 'plan',
    request_id = 'tap',
    value = seenOf(person_id),
  ) => links.keep({ person_id, seen: value, request_id, keep });

  it('turns on what the plan had turned off, and nothing else', () => {
    const river = member('river', NO_PLAN);
    const ids = ['a', 'b', 'c'].map((name, i) =>
      linked(account('emby', name), river, (i + 1) as Slot),
    );
    turnedOff(ids[0]!, 'plan');
    turnedOff(ids[1]!, 'owner');
    const ended = linked(account('jellyfin', 'd'), river);
    turnedOff(ended, 'emby_ended');
    expect(turnsOn(records.view(), river).map(({ id }) => id)).toEqual([ids[0]]);
    const work = done(ask(river, 'free'))!;
    expect(work).toMatchObject({
      kind: 'turn_on',
      by: 'owner',
      facts: { asked: { accounts: [ids[0]] } },
    });
    expect(records.person(river)!.keep).toBe('free');
    expect(history(river)).toEqual([{ code: 'keep_changed', facts: { keep: 'free' } }]);
  });

  it('ends for somebody without a plan only together with turning everything off', () => {
    const river = member('river', NO_PLAN);
    const on = [linked(account('emby', 'a'), river), linked(account('jellyfin', 'b'), river)];
    linked(account('emby', 'boss', { protected: true }), river, 2);
    linked(account('emby', 'gone', { missing_since: FIRST }), river, 3);
    // Off at the last reading, which is no reason to leave it out: work looks again.
    on.push(linked(account('jellyfin', 'off'), river, 2));
    turnedOff(on[2]!, 'owner');
    expect(done(ask(river, 'free', 'first'))).toBeNull();
    expect(turnsOff(records.view(), river).map(({ id }) => id)).toEqual(on);
    const work = done(ask(river, 'plan', 'second'))!;
    expect(work.facts.asked).toEqual({ accounts: on, because: 'free_ended' });
    expect(records.work(work.id)).toMatchObject({ kind: 'turn_off', state: 'waiting' });
    expect(records.person(river)!.keep).toBe('plan');
  });

  it.each(['emby', 'jellyfin'] as const)(
    'leaves its accounts out of turning on, never out of turning off, while %s is not connected',
    (gone) => {
      const river = member('river', NO_PLAN);
      const emby = linked(account('emby', 'a'), river);
      const jellyfin = linked(account('jellyfin', 'b'), river);
      records.change((change) => {
        const state = 'not_connected';
        if (gone === 'emby') change.saveSetting(gone, { ...change.setting(gone), state });
        else change.saveSetting(gone, { ...change.setting(gone), state });
      });
      turnedOff(emby, 'plan');
      turnedOff(jellyfin, 'plan');
      // Turning on waits for the server.
      const reached = gone === 'emby' ? jellyfin : emby;
      const on = done(ask(river, 'free', 'first'))!;
      expect(on.facts.asked).toEqual({ accounts: [reached] });
      records.change((change) => {
        change.endWork(on.id, { state: 'done', code: null });
        for (const id of [emby, jellyfin])
          change.setAccountOn(id, { is_on: true, off_by: null, off_at: null });
      });
      // Turning off never leaves one out.
      const off = done(ask(river, 'plan', 'second'))!;
      expect(off.facts.asked).toEqual({ accounts: [emby, jellyfin], because: 'free_ended' });
    },
  );

  it('ends without turning anything off for somebody who qualifies', () => {
    const river = member('river');
    linked(account('emby', 'a'), river);
    done(ask(river, 'free', 'first'));
    expect(done(ask(river, 'plan', 'second'))).toBeNull();
    expect(records.person(river)!.keep).toBe('plan');
    expect(records.view().work).toEqual([]);
  });

  it('gives a repeat of the same request the same work, also with the old page', () => {
    const river = member('river', NO_PLAN);
    linked(account('emby', 'a'), river);
    done(ask(river, 'free', 'first'));
    const shown = seenOf(river);
    const work = done(ask(river, 'plan', 'second', shown));
    const before = everything();
    expect(done(ask(river, 'plan', 'second', shown))).toEqual(work);
    // Without work, the result itself says that it was done.
    expect(everything()).toEqual(before);
    expect(refused(() => ask(river, 'free', 'second', shown))).toEqual(
      refuse('different_request', { work_id: work!.id }),
    );
  });

  it('knows a repeat that needed no work', () => {
    const river = member('river');
    const shown = seenOf(river);
    expect(done(ask(river, 'free', 'tap', shown))).toBeNull();
    const before = everything();
    expect(done(ask(river, 'free', 'tap', shown))).toBeNull();
    expect(everything()).toEqual(before);
  });

  it('takes no "turn off" of the owner for the end of free access', () => {
    const river = member('river', NO_PLAN);
    const id = linked(account('emby', 'a'), river);
    done(ask(river, 'free', 'first'));
    const asked = { accounts: [id], because: 'owner' } as const;
    const work = create({
      person_id: river,
      kind: 'turn_off',
      asked,
      by: 'owner',
      request_id: 'tap',
    });
    expect(refused(() => ask(river, 'plan', 'tap'))).toEqual(
      refuse('different_request', { work_id: work.id }),
    );
  });

  it('is refused for a stale page, a stranger, and open work', () => {
    const river = member('river', NO_PLAN);
    expect(refused(() => ask(river, 'free', 'tap', OLD))).toEqual(code('changed'));
    expect(refused(() => ask(999 as PersonId, 'free', 'tap', OLD))).toEqual(code('not_found'));
    const work_id = made(river).id;
    expect(refused(() => ask(river, 'free'))).toEqual(refuse('busy', { work_id }));
  });

  it('does not end when an account was turned on since the owner looked', () => {
    const river = member('river', NO_PLAN);
    const id = linked(account('emby', 'a', { is_on: false }), river);
    done(ask(river, 'free', 'first'));
    const shown = seenOf(river);
    account('emby', 'a', { is_on: true });
    expect(refused(() => ask(river, 'plan', 'second', shown))).toEqual(code('changed'));
    expect(done(ask(river, 'plan', 'second'))!.facts.asked).toMatchObject({ accounts: [id] });
  });

  it('ends held work, with other work and without', () => {
    for (const withWork of [true, false]) {
      const river = member(`river-${withWork}`, NO_PLAN);
      if (withWork) turnedOff(linked(account('emby', 'a'), river), 'plan');
      const id = held(river, 'turn_off');
      expect(done(ask(river, 'free')) !== null).toBe(withWork);
      expect(records.work(id)).toMatchObject({ state: 'stopped', code: 'stopped_by_owner' });
      expect(history(river).map((line) => line.code)).toEqual(['work_ended', 'keep_changed']);
    }
  });

  it('ends with the turn-off for an account that somebody turned on since the last reading', () => {
    const river = member('river', NO_PLAN);
    const id = linked(account('emby', 'a', { is_on: false }), river);
    done(ask(river, 'free', 'first'));
    // It is on in Emby by now, and no reading has seen it.
    expect(done(ask(river, 'plan', 'second'))!.facts.asked).toEqual({
      accounts: [id],
      because: 'free_ended',
    });
  });

  it('ends with the turn-off for an account whose turn-on never got an answer', () => {
    const river = member('river', NO_PLAN);
    const id = linked(account('emby', 'a'), river);
    turnedOff(id, 'plan');
    const on = done(ask(river, 'free', 'first'))!;
    sendSwitch(on, 'turn_on', id);
    records.change((change) => {
      const refusal = refuse('result_unknown');
      change.settleStep<'turn_on'>(keyOf(on), { state: 'unknown', refusal });
      change.moveWork(on.id, { state: 'checking', waits_for: null, code: null, finished_at: null });
    });
    open = { work_stopped: 'the work' };
    const question = 'work_stopped';
    done(links.leave({ person_id: river, seen: seenOf(river), question, work_id: on.id }));
    expect(records.account(id)!.is_on).toBe(false);
    expect(done(ask(river, 'plan', 'second'))!.facts.asked).toMatchObject({ accounts: [id] });
  });

  it('ends for a payer with the turn-off of what the plan does not cover', () => {
    const one = { plan: plan('sloop'), roles: [], qualifies: true } as const;
    const river = member('river', one);
    const ids = ([1, 2, 3] as const).map((slot) =>
      linked(account('emby', `a${slot}`), river, slot),
    );
    const second = linked(account('jellyfin', 'b'), river, 2);
    done(ask(river, 'free', 'first'));
    expect(done(ask(river, 'plan', 'second'))!.facts.asked).toEqual({
      accounts: [ids[1], ids[2], second],
      because: 'free_ended',
    });
  });

  it('does not say "nothing to turn off" to an old page while accounts are named', () => {
    const river = member('river', NO_PLAN);
    const id = linked(account('emby', 'a'), river);
    done(ask(river, 'free', 'first'));
    const shown = seenOf(river);
    const work = done(ask(river, 'plan', 'second', shown))!;
    records.change((change) =>
      change.endWork(work.id, {
        state: 'stopped',
        refusal: refuse('stopped_by_owner', { copy: null }),
      }),
    );
    expect(refused(() => ask(river, 'plan', 'third', shown))).toEqual(code('changed'));
    // Nor does the present page create it again: free access has ended already. The stopped work
    // has its own question, with "try again".
    expect(refused(() => ask(river, 'plan', 'fourth'))).toEqual(
      refuse('changed', { seen: seenOf(river), account: null, is_on: null }),
    );
    expect(records.account(id)!.is_on).toBe(true);
  });

  it('turns nothing off for a payer who has no free access to end', () => {
    const river = member('river', { plan: plan('sloop') });
    linked(account('emby', 'a'), river);
    expect(done(ask(river, 'plan', 'first'))).toBeNull();
    // The owner lets them keep a second one.
    linked(account('emby', 'b'), river, 2);
    expect(refused(() => ask(river, 'plan', 'second'))).toEqual(code('changed'));
    expect(records.view().work).toEqual([]);
  });

  it('turns nothing on for somebody who has free access already', () => {
    const river = member('river', NO_PLAN);
    const id = linked(account('emby', 'a'), river);
    done(ask(river, 'free', 'first'));
    turnedOff(id, 'plan');
    expect(refused(() => ask(river, 'free', 'second'))).toEqual(code('changed'));
  });

  it('does not end while somebody has two plan roles, and can be given', () => {
    const roles = [...PAID, role('sloop')];
    const river = member('river', { roles });
    linked(account('emby', 'a'), river);
    expect(refused(() => ask(river, 'plan', 'before'))).toEqual(code('changed'));
    expect(done(ask(river, 'free', 'first'))).toBeNull();
    expect(refused(() => ask(river, 'plan', 'second'))).toEqual(
      refuse('changed', { seen: seenOf(river), account: null, is_on: null }),
    );
    expect(records.person(river)!.keep).toBe('free');
    member('river');
    expect(done(ask(river, 'plan', 'third'))).toBeNull();
    expect(records.person(river)!.keep).toBe('plan');
  });

  it('never names the template, also while it is off and no reading has marked it', () => {
    const river = member('river', NO_PLAN);
    const template = linked(
      account('jellyfin', 'x', { account_id: onJellyfin('template') }),
      river,
    );
    const id = linked(account('jellyfin', 'y'), river, 2);
    for (const each of [template, id]) turnedOff(each, 'plan');
    expect(records.view().settings.jellyfin.template_id).toBeNull();
    const on = done(ask(river, 'free', 'first'))!;
    expect(on.facts.asked).toEqual({ accounts: [id] });
    records.change((change) => change.endWork(on.id, { state: 'done', code: null }));
    expect(done(ask(river, 'plan', 'second'))!.facts.asked).toMatchObject({ accounts: [id] });
  });

  describe('names exactly the accounts that were shown', () => {
    /** What the offer shows on the person's page now, if it is offered. */
    const shown = (
      person_id: PersonId,
      which: 'give_free' | 'keep_if_plan_ends' | 'end_free' | 'lost_plan',
    ) => {
      const input = [records.view(), links.list(), CURRENT, backups(), NOW] as const;
      const { needs, by_hand } = offers(records.person(person_id)!, ...input);
      if (which === 'lost_plan') {
        for (const need of needs)
          if (need.code === which && need.answers.includes('give_free'))
            return need.facts.free_turns_on.map(({ id }) => id);
        return null;
      }
      for (const offer of by_hand) {
        if (offer.code !== which) continue;
        if (offer.code === 'give_free' || offer.code === 'keep_if_plan_ends')
          return offer.facts.turns_on.map(({ id }) => id);
        if (offer.code === 'end_free') return offer.facts.turns_off.map(({ id }) => id);
      }
      return null;
    };
    const named = (work: Work | null) => {
      if (work === null) return [];
      if (work.kind !== 'turn_on' && work.kind !== 'turn_off') throw new Error(work.kind);
      return work.facts.asked.accounts;
    };
    const disconnect = () =>
      records.change((change) =>
        change.saveSetting('emby', { ...change.setting('emby'), state: 'not_connected' }),
      );

    // One account in slot 2, in each state that decides, beside an ordinary one in slot 1.
    interface Case {
      readonly name: string;
      readonly server?: MediaServer;
      /** By whom it was turned off. On if nobody. */
      readonly off?: 'plan' | 'owner' | 'emby_ended';
      readonly read?: Partial<AccountRead>;
      readonly then?: () => void;
      readonly turned_on: boolean;
      readonly turned_off: boolean;
    }
    const template = () => choose('jellyfin-second');
    const cases: Case[] = [
      { name: 'on', turned_on: false, turned_off: true },
      { name: 'off by the plan', off: 'plan', turned_on: true, turned_off: true },
      { name: 'off by the owner', off: 'owner', turned_on: false, turned_off: true },
      { name: 'off since Emby ended', off: 'emby_ended', turned_on: false, turned_off: true },
      {
        name: 'off by somebody else',
        read: { is_on: false },
        turned_on: false,
        turned_off: true,
      },
      {
        name: 'on a server that is not connected',
        server: 'emby',
        off: 'plan',
        then: disconnect,
        turned_on: false,
        turned_off: true,
      },
      {
        name: 'missing',
        off: 'plan',
        read: { is_on: false, missing_since: FIRST },
        turned_on: false,
        turned_off: false,
      },
      {
        name: 'protected',
        off: 'plan',
        read: { is_on: false, protected: true },
        turned_on: false,
        turned_off: false,
      },
      {
        name: 'the template, off',
        off: 'plan',
        then: template,
        turned_on: false,
        turned_off: false,
      },
      { name: 'the template, on', then: template, turned_on: false, turned_off: false },
      {
        name: 'the template, off and saved with dashes',
        off: 'plan',
        then: () => choose('JELLY-FIN-SEC-OND'),
        turned_on: false,
        turned_off: false,
      },
    ];
    /** Somebody with both accounts. The first is off by the plan. */
    const arrange = (one: Case, more: Partial<Omit<PersonRead, 'discord_id'>>) => {
      const river = member('river', more);
      const first = linked(account('jellyfin', 'first'), river);
      turnedOff(first, 'plan');
      const server = one.server ?? 'jellyfin';
      const second = linked(account(server, 'second'), river, 2);
      if (one.off) turnedOff(second, one.off);
      if (one.read) account(server, 'second', one.read);
      one.then?.();
      return { river, first, second };
    };

    it.each(cases)('without a plan: $name', (one) => {
      const { river, first, second } = arrange(one, { ...NO_PLAN, ever_qualified: false });
      const given = shown(river, 'give_free');
      expect(given).toEqual(one.turned_on ? [first, second] : [first]);
      const on = done(ask(river, 'free', 'first'));
      expect(named(on)).toEqual(given);
      records.change((change) => change.endWork(on!.id, { state: 'done', code: null }));

      const ended = shown(river, 'end_free');
      expect(ended).toEqual(one.turned_off ? [first, second] : [first]);
      expect(named(done(ask(river, 'plan', 'second')))).toEqual(ended);
    });

    /** Lost the day before the last reading, and nothing was done about it. */
    const LOST = { ...NO_PLAN, qualifies_changed_at: '2030-01-09T00:00:00.000Z' as Occasion };

    it.each(cases)('the plan is lost, and the question is answered: $name', (one) => {
      const { river, first, second } = arrange(one, LOST);
      // It is asked because this one is on. Free access has nothing to do for it.
      linked(account('jellyfin', 'third'), river, 3);
      const given = shown(river, 'lost_plan');
      expect(given).toEqual(one.turned_on ? [first, second] : [first]);
      expect(shown(river, 'give_free')).toBeNull();
      expect(named(done(ask(river, 'free', 'first')))).toEqual(given);
    });

    it('refuses the answer to `lost_plan` when that list changed since it was shown', () => {
      const river = member('river', LOST);
      linked(account('jellyfin', 'on'), river);
      const id = linked(account('jellyfin', 'off'), river, 2);
      turnedOff(id, 'owner');
      expect(shown(river, 'lost_plan')).toEqual([]);
      const before = seenOf(river);
      turnedOff(id, 'plan');
      expect(shown(river, 'lost_plan')).toEqual([id]);
      expect(refused(() => ask(river, 'free', 'first', before))).toEqual(code('changed'));
    });

    it.each(cases)('with a plan for one account: $name', (one) => {
      const roles = [role('verified'), role('tos'), role('sloop')];
      const { river, first, second } = arrange(one, { plan: plan('sloop'), roles });
      const given = shown(river, 'keep_if_plan_ends');
      expect(given).toEqual(one.turned_on ? [first, second] : [first]);
      const on = done(ask(river, 'free', 'first'));
      expect(named(on)).toEqual(given);
      records.change((change) => change.endWork(on!.id, { state: 'done', code: null }));

      const ended = shown(river, 'end_free');
      expect(ended).toEqual(one.turned_off ? [second] : []);
      expect(named(done(ask(river, 'plan', 'second')))).toEqual(ended);
    });
  });

  it('ends by the number that the plan has today, whatever a decrease left uncovered', () => {
    const river = member('river', { plan: plan('brigantine') });
    const [, second] = ([1, 2] as const).map((slot) =>
      linked(account('emby', `a-${slot}`), river, slot),
    );
    member('river', {
      plan: plan('brigantine'),
      plan_was: plan('galleon'),
      plan_smaller: true,
      plan_smaller_accounts: [],
      plan_changed_at: FIRST as Occasion,
    });
    done(ask(river, 'free', 'first'));
    records.change((change) => {
      const plans = PLANS.plans.map((one) =>
        one.id === 'brigantine' ? { ...one, slots: 1 as const } : one,
      );
      change.saveSetting('plans', { ...PLANS, plans });
    });
    const { by_hand } = offers(
      records.person(river)!,
      ...([records.view(), links.list(), CURRENT, backups(), NOW] as const),
    );
    expect(by_hand).toContainEqual({
      code: 'end_free',
      facts: { turns_off: [expect.objectContaining({ id: second })] },
    });
    expect(done(ask(river, 'plan', 'second'))!.facts.asked).toMatchObject({ accounts: [second] });
  });

  it('has nothing to end while the number covers what a decrease left uncovered', () => {
    const river = member('river', { plan: plan('brigantine') });
    const ids = ([1, 2, 3] as const).map((slot) =>
      linked(account('emby', `a-${slot}`), river, slot),
    );
    member('river', {
      plan: plan('brigantine'),
      plan_was: plan('galleon'),
      plan_smaller: true,
      plan_smaller_accounts: [ids[2]!],
      plan_changed_at: FIRST as Occasion,
    });
    done(ask(river, 'free', 'first'));
    const ends = () => {
      const input = [records.view(), links.list(), CURRENT, backups(), NOW] as const;
      return offers(records.person(river)!, ...input).by_hand.flatMap((offer) =>
        offer.code === 'end_free' ? [offer.facts.turns_off.map(({ id }) => id)] : [],
      );
    };
    expect(ends()).toEqual([[ids[2]]]);
    records.change((change) => {
      const plans = PLANS.plans.map((one) =>
        one.id === 'brigantine' ? { ...one, slots: 3 as const } : one,
      );
      change.saveSetting('plans', { ...PLANS, plans });
    });
    expect(records.person(river)!.plan_smaller_accounts).toEqual([ids[2]]);
    expect(ends()).toEqual([[]]);
    expect(done(ask(river, 'plan', 'second'))).toBeNull();
  });

  describe('an account that a decrease left uncovered, and that is not theirs for a time', () => {
    const lost = (person_id: PersonId) => {
      const input = [records.view(), links.list(), CURRENT, backups(), NOW] as const;
      const { needs } = offers(records.person(person_id)!, ...input);
      return needs.flatMap((need) =>
        need.code === 'lost_plan' ? need.facts.accounts.map(({ id }) => id) : [],
      );
    };
    const uncovered = (person_id: PersonId) =>
      smallerPlan(
        records.person(person_id)!,
        records.view().accounts,
        records.setting('plans'),
      ).accounts.map(({ id }) => id);
    /** From a plan for three to one for a single account, with an account in each slot. */
    const decreased = () => {
      const river = member('river');
      linked(account('emby', 'first'), river, 1);
      const second = linked(account('emby', 'second'), river, 2);
      const third = linked(account('jellyfin', 'third'), river, 3);
      member('river', {
        plan: plan('sloop'),
        roles: [role('verified'), role('tos'), role('sloop')],
        plan_was: plan('galleon'),
        plan_smaller: true,
        plan_smaller_accounts: [second, third],
        plan_changed_at: '2030-01-09T00:00:00.000Z' as Occasion,
      });
      expect(uncovered(river)).toEqual([second, third]);
      expect(lost(river)).toEqual([second, third]);
      return { river, second, third };
    };

    it.each<[string, Slot]>([
      ['the same slot', 2],
      ['another slot, beside the other one', 3],
    ])('is not claimed by that decrease when it is linked again in %s', (_where, slot) => {
      const { river, second, third } = decreased();
      done(links.notTheirs({ person_id: river, seen: seenOf(river), account: second }));
      const again = { account: second, person_id: river, slot };
      done(links.accept({ seen: seen(), links: [again] }));
      expect(linkOf(second)).toEqual([river, slot, 'owner']);
      expect(uncovered(river)).toEqual([third]);
      expect(lost(river)).toEqual([third]);
    });

    it('is not claimed after it was moved to somebody else and back, and may leave none', () => {
      const { river, second, third } = decreased();
      const lake = member('lake');
      const give = (id: AccountId, person_id: PersonId, slot: Slot) =>
        done(links.accept({ seen: seen(), links: [{ account: id, person_id, slot }] }));
      for (const [id, slot] of [
        [second, 2],
        [third, 3],
      ] as const) {
        done(links.notTheirs({ person_id: river, seen: seenOf(river), account: id }));
        give(id, lake, slot);
        done(links.notTheirs({ person_id: lake, seen: seenOf(lake), account: id }));
        give(id, river, slot);
      }
      expect(records.person(river)).toMatchObject({
        plan_smaller: true,
        plan_smaller_accounts: [],
      });
      expect([uncovered(river), lost(river)]).toEqual([[], []]);
    });

    it('changes the `seen` of the person by the list alone', () => {
      const { river, third } = decreased();
      const before = seenOf(river);
      // Unlinked and linked again as it was: only the list is another one.
      records.change((change) => {
        change.unlinkAccount(third);
        change.linkAccount(third, river, 3);
      });
      expect(linkOf(third)).toEqual([river, 3, 'owner']);
      expect(seenOf(river)).not.toBe(before);
    });
  });

  it('takes no "turn on" by hand for free access', () => {
    const river = member('river', NO_PLAN);
    const id = linked(account('emby', 'a'), river);
    turnedOff(id, 'plan');
    const asked = { accounts: [id] };
    const work = create({
      person_id: river,
      kind: 'turn_on',
      asked,
      by: 'owner',
      request_id: 'tap',
    });
    expect(refused(() => ask(river, 'free', 'tap'))).toEqual(
      refuse('different_request', { work_id: work.id }),
    );
  });

  it('stays as it is in an observe-only start, also when no work is needed', async () => {
    const river = member('river');
    records.close();
    await start(true);
    expect(refused(() => ask(river, 'free'))).toEqual(refuse('observe_only'));
    // A link writes nothing outside the app, and a rehearsal needs it.
    const id = account('emby', 'river');
    done(links.accept({ seen: seen(), links: [{ account: id, person_id: river, slot: 1 }] }));
    expect(linkOf(id)).toEqual([river, 1, 'owner']);
  });

  it('stays as it is when an observe-only start cannot create the work', async () => {
    const river = member('river', NO_PLAN);
    linked(account('emby', 'a'), river);
    done(ask(river, 'free', 'first'));
    records.close();
    await start(true);
    expect(refused(() => ask(river, 'plan', 'second'))).toEqual(refuse('observe_only'));
    expect(records.person(river)!.keep).toBe('free');
  });
});

describe('leave it', () => {
  const ask = (
    person_id: PersonId,
    question: LeavableQuestion | 'many_new',
    work_id: WorkId | null = null,
    value = seenOf(person_id),
  ) => links.leave({ person_id, seen: value, question, work_id });
  const kept = () => records.view().answers.map((a) => [a.person_id, a.question, a.fact, a.at]);

  it.each([
    ['lost_plan', 'lost_plan', 'turn_off'],
    ['many_new', 'accounts_owed', 'make'],
    ['accounts_owed', 'accounts_owed', 'make'],
  ] as const)('%s saves what it holds and ends the held work', (question, saved, kind) => {
    const river = member('river');
    open = { [saved]: 'the occasion' };
    const id = held(river, kind);
    done(ask(river, question));
    expect(kept()).toEqual([[river, saved, 'the occasion', NOW]]);
    expect(records.work(id)).toMatchObject({ state: 'done', code: 'left_alone' });
    expect(history(river)).toEqual([
      { code: 'question_left', facts: { question } },
      { code: 'work_ended', facts: { kind, state: 'done', code: 'left_alone' } },
    ]);
  });

  it('leaves held work alone that is about another question', () => {
    const river = member('river');
    open = { qualifies_again: 'x' };
    const id = held(river, 'turn_off');
    done(ask(river, 'qualifies_again'));
    expect(records.work(id)!.state).toBe('held');
  });

  it('is refused for a stale page, a repeat, a stranger, and a question that is not asked', () => {
    const river = member('river');
    expect(refused(() => ask(river, 'lost_plan'))).toEqual(code('changed'));
    open = { lost_plan: 'x', work_stopped: 'y' };
    expect(refused(() => ask(river, 'lost_plan', null, OLD))).toEqual(code('changed'));
    expect(refused(() => ask(999 as PersonId, 'lost_plan', null, OLD))).toEqual(code('not_found'));
    expect(refused(() => ask(river, 'work_stopped'))).toEqual(code('bad_request'));
    expect(refused(() => ask(river, 'lost_plan', 1 as WorkId))).toEqual(code('bad_request'));
    expect(refused(() => ask(river, 'work_stopped', 1 as WorkId))).toEqual(code('not_found'));
    const shown = seenOf(river);
    done(ask(river, 'lost_plan', null, shown));
    expect(refused(() => ask(river, 'lost_plan', null, shown))).toEqual(code('changed'));
  });

  it('leaves work that stopped, only of this person, and never work that still runs', () => {
    const [river, lake] = [member('river'), member('lake')];
    open = { work_stopped: 'the work' };
    const { id } = made(river);
    expect(refused(() => ask(river, 'work_stopped', id))).toEqual(code('changed'));
    const refusal = refuse('no_template');
    records.change((change) => change.endWork(id, { state: 'stopped', refusal }));
    expect(refused(() => ask(lake, 'work_stopped', id))).toEqual(code('not_found'));
    done(ask(river, 'work_stopped', id));
    expect(records.work(id)).toMatchObject({ state: 'stopped', code: 'no_template' });
    expect(kept()).toEqual([[river, 'work_stopped', 'the work', NOW]]);
  });

  it('leaves no check whose request is still out', () => {
    const river = member('river');
    const id = linked(account('emby', 'a'), river);
    open = { work_stopped: 'the work' };
    const asked = { accounts: [id] };
    const work = create({ person_id: river, kind: 'turn_on', asked, by: 'owner', request_id: 'x' });
    sendSwitch(work, 'turn_on', id);
    const progress = { waits_for: null, code: null, finished_at: null } as const;
    records.change((change) => change.moveWork(work.id, { ...progress, state: 'checking' }));
    expect(refused(() => ask(river, 'work_stopped', work.id))).toEqual(code('changed'));
  });

  it('ends a check whose result stays unknown', () => {
    const river = member('river');
    open = { work_stopped: 'the work' };
    const { id } = made(river);
    const progress = { waits_for: null, code: null, finished_at: null } as const;
    records.change((change) => change.moveWork(id, { ...progress, state: 'checking' }));
    done(ask(river, 'work_stopped', id));
    expect(records.work(id)).toMatchObject({ state: 'stopped', code: 'result_unknown' });
    expect(history(river).at(-1)).toEqual({
      code: 'work_ended',
      facts: { kind: 'make', state: 'stopped', code: 'result_unknown' },
    });
  });
});

describe('"leave it" sent again', () => {
  const LOST = {
    plan: null,
    plan_was: plan('brigantine'),
    roles: [role('verified'), role('tos')],
    qualifies: false,
    qualifies_changed_at: AFTER_FIRST as Occasion,
    plan_changed_at: AFTER_FIRST as Occasion,
  };
  type Asked = LeavableQuestion | 'many_new';
  const leave = (person_id: PersonId, question: Asked, seen: Seen, work_id: WorkId | null = null) =>
    links.leave({ person_id, seen, question, work_id });
  /** Refused with the present version, which is not the one of the page. */
  const changedNow = (person_id: PersonId, question: Asked, seen: Seen, id?: WorkId) => {
    const refusal = refused(() => leave(person_id, question, seen, id ?? null));
    expect(refusal).toEqual(
      refuse('changed', { seen: seenOf(person_id), account: null, is_on: null }),
    );
  };
  /** Left, then the same again from the old page and from the page as it is now. */
  const twice = (person_id: PersonId, question: Asked, work_id: WorkId | null = null) => {
    const shown = seenOf(person_id);
    done(leave(person_id, question, shown, work_id));
    const after = everything();
    // The time of the first answer stays: `isAnswered` goes by it.
    clock = LATER;
    expect(seenOf(person_id)).not.toBe(shown);
    done(leave(person_id, question, shown, work_id));
    done(leave(person_id, question, seenOf(person_id), work_id));
    expect(everything()).toEqual(after);
    return shown;
  };

  it.each<[Asked, boolean, () => PersonId]>([
    ['lost_plan', false, () => member('river', LOST)],
    ['lost_plan', true, () => member('river', LOST)],
    ['accounts_owed', false, () => member('river')],
    ['accounts_owed', true, () => member('river')],
    ['many_new', true, () => member('river')],
    ['qualifies_again', false, () => member('river')],
    ['paid_but_off', false, () => member('river')],
  ])('is done and writes nothing: %s, with held work: %s', (question, isHeld, who) => {
    const river = who();
    open =
      question === 'lost_plan'
        ? { lost_plan: AFTER_FIRST }
        : { accounts_owed: '2', qualifies_again: 'brigantine', paid_but_off: 'brigantine' };
    if (isHeld) held(river, question === 'lost_plan' ? 'turn_off' : 'make');
    twice(river, question);
  });

  it('is done for work that stopped, and for a check that the first one ended', () => {
    const river = member('river');
    const stopped = made(river).id;
    open = { work_stopped: String(stopped) };
    const refusal = refuse('no_template');
    records.change((change) => change.endWork(stopped, { state: 'stopped', refusal }));
    twice(river, 'work_stopped', stopped);

    const lake = member('lake');
    const checked = made(lake).id;
    open = { work_stopped: String(checked) };
    const progress = { waits_for: null, code: null, finished_at: null } as const;
    records.change((change) => change.moveWork(checked, { ...progress, state: 'checking' }));
    const shown = twice(lake, 'work_stopped', checked);
    expect(records.work(checked)).toMatchObject({ state: 'stopped', code: 'result_unknown' });
    // Not by naming the work of somebody else, and never without naming one.
    expect(refused(() => leave(lake, 'work_stopped', seenOf(lake), stopped))).toEqual(
      code('not_found'),
    );
    changedNow(lake, 'work_stopped', shown, stopped);
    expect(refused(() => leave(lake, 'work_stopped', shown))).toEqual(code('changed'));
    expect(refused(() => leave(lake, 'work_stopped', seenOf(lake)))).toEqual(code('bad_request'));
  });

  it.each<[string, (river: PersonId) => void]>([
    ['another account of theirs', (river) => void linked(account('emby', 'new'), river, 2)],
    ['the name', () => void member('river', { ...LOST, nickname: null, name: 'river_two' })],
    ['free access', (river) => records.change((change) => change.setKeep(river, 'free'))],
    ['new work', (river) => void made(river)],
    [
      'another question that was left',
      (river) =>
        records.change((change) =>
          change.saveAnswer({ person_id: river, question: 'paid_but_off', fact: 'x', at: NOW }),
        ),
    ],
    [
      'the occasion',
      () => void member('river', { ...LOST, qualifies_changed_at: NOW as Occasion }),
    ],
  ])('is `changed` when this changed in between: %s', (_what, change) => {
    const river = member('river', LOST);
    linked(account('jellyfin', 'river'), river);
    open = { lost_plan: AFTER_FIRST };
    held(river, 'turn_off');
    const shown = twice(river, 'lost_plan');
    change(river);
    changedNow(river, 'lost_plan', shown);
  });

  it('is `changed` for a page from before a change that the first answer had seen', () => {
    const river = member('river', LOST);
    const older = seenOf(river);
    linked(account('jellyfin', 'river'), river);
    open = { lost_plan: AFTER_FIRST };
    twice(river, 'lost_plan');
    changedNow(river, 'lost_plan', older);
  });

  it('is `changed` for another question, and for the same one about another number', () => {
    const river = member('river');
    open = { accounts_owed: '2' };
    const shown = twice(river, 'accounts_owed');
    changedNow(river, 'paid_but_off', shown);
    const number = (slots: Slot) =>
      records.change((change) => {
        const plans = PLANS.plans.map((one) => (one.id === 'brigantine' ? { ...one, slots } : one));
        change.saveSetting('plans', { ...PLANS, plans });
      });
    number(3);
    changedNow(river, 'accounts_owed', shown);
    // It is asked anew, about three, and that is not what was left.
    open = {};
    changedNow(river, 'accounts_owed', seenOf(river));
  });

  it('leaves `many_new` only for somebody whose work is held', () => {
    const river = member('river');
    open = { accounts_owed: '2' };
    expect(refused(() => leave(river, 'many_new', seenOf(river)))).toEqual(code('changed'));
    // Held for another question is not held for this one.
    held(river, 'turn_off');
    expect(refused(() => leave(river, 'many_new', seenOf(river)))).toEqual(code('changed'));
    const lake = member('lake');
    held(lake, 'make');
    done(leave(lake, 'many_new', seenOf(lake)));
  });

  it('is `changed` for `many_new` from a page that showed no held work', () => {
    const river = member('river');
    open = { accounts_owed: '2' };
    const shown = seenOf(river);
    expect(refused(() => leave(river, 'many_new', shown))).toEqual(code('changed'));
    // The same page leaves the question of its own. That is no answer to "many new people".
    done(leave(river, 'accounts_owed', shown));
    changedNow(river, 'many_new', shown);
    done(leave(river, 'accounts_owed', shown));
  });

  it('is `changed` for a page that showed a check, when the work stopped by itself since', () => {
    const river = member('river');
    const { id } = made(river);
    open = { work_stopped: String(id) };
    const progress = { waits_for: null, code: null, finished_at: null } as const;
    records.change((change) => change.moveWork(id, { ...progress, state: 'checking' }));
    const checking = seenOf(river);
    const refusal = refuse('no_template');
    records.change((change) => change.endWork(id, { state: 'stopped', refusal }));
    changedNow(river, 'work_stopped', checking, id);
    done(leave(river, 'work_stopped', seenOf(river), id));
    changedNow(river, 'work_stopped', checking, id);
  });

  // Not the page that gave the answer, and done all the same: the question is left now, and the page
  // showed them as they are now without that answer. A `seen` cannot tell these pages apart.
  it('is done for a page from before the work was held', () => {
    const river = member('river');
    open = { accounts_owed: '2' };
    const early = seenOf(river);
    held(river, 'make');
    const shown = seenOf(river);
    changedNow(river, 'accounts_owed', early);
    done(leave(river, 'accounts_owed', shown));
    const after = everything();
    done(leave(river, 'accounts_owed', early));
    expect(everything()).toEqual(after);
    // It showed no held work, so it was not asked about "many new people".
    changedNow(river, 'many_new', early);
    done(leave(river, 'many_new', shown));
  });

  it('is done for a page to which the person has come back', () => {
    const river = member('river');
    open = { accounts_owed: '2' };
    const keep = (value: 'free' | 'plan') =>
      records.change((change) => change.setKeep(river, value));
    const early = seenOf(river);
    keep('free');
    done(leave(river, 'accounts_owed', seenOf(river)));
    changedNow(river, 'accounts_owed', early);
    keep('plan');
    const after = everything();
    done(leave(river, 'accounts_owed', early));
    expect(everything()).toEqual(after);
  });
});

describe('adding somebody by name', () => {
  it('adds a person with free access and the work for one account', () => {
    const { person_id, work } = done(links.addSomeone({ request_id: 'tap', name: 'aunt' }));
    expect(records.person(person_id)).toMatchObject({
      name: 'aunt',
      keep: 'free',
      discord_id: null,
    });
    expect(work).toMatchObject({
      person_id,
      kind: 'make',
      by: 'owner',
      facts: { asked: { accounts: [{ slot: 1, typed_name: null }] } },
    });
    expect(history(person_id)).toEqual([{ code: 'person_added', facts: { name: 'aunt' } }]);
  });

  it('adds nobody twice for the same request', () => {
    const first = done(links.addSomeone({ request_id: 'tap', name: 'aunt' }));
    const before = everything();
    expect(done(links.addSomeone({ request_id: 'tap', name: 'aunt' }))).toEqual(first);
    expect(everything()).toEqual(before);
    expect(refused(() => links.addSomeone({ request_id: 'tap', name: 'uncle' }))).toEqual(
      refuse('different_request', { work_id: first.work.id }),
    );
    // The same name typed again is no second person, however it is written.
    for (const name of ['aunt', 'AUNT'])
      expect(refused(() => links.addSomeone({ request_id: 'another tap', name }))).toEqual(
        refuse('name_taken', { slot: 1, name, server: 'jellyfin' }),
      );
    expect(everything()).toEqual(before);
  });

  describe('a name in use', () => {
    const add = (name: string) => links.addSomeone({ request_id: 'another tap', name });
    const taken = (name: string) => refuse('name_taken', { slot: 1, name, server: 'jellyfin' });

    it('is refused for an account of Jellyfin, unanswered, linked or protected', () => {
      account('jellyfin', 'aunt');
      linked(account('jellyfin', 'uncle'), member('river'));
      account('jellyfin', 'template', { protected: true });
      for (const name of ['aunt', 'Aunt', 'uncle', 'template'])
        expect(refused(() => add(name))).toEqual(taken(name));
    });

    it('is refused for somebody who is not in Discord, and for a member by their username', () => {
      const old = account('emby', 'aunt');
      done(links.notInDiscord({ seen: seen(), accounts: [old] }));
      expect(refused(() => add('AUNT'))).toEqual(taken('AUNT'));
      member('river', { nickname: 'lake' });
      expect(refused(() => add('River'))).toEqual(
        refuse('name_is_member', { slot: 1, name: 'River' }),
      );
      // Only a username is unique in Discord, and only that is what their account gets.
      done(add('lake'));
    });

    it('is refused only while the People list shows whoever has it', () => {
      const added = done(add('aunt'));
      const { person_id } = added;
      const shows = () => onTheList(records.view()).some(({ id }) => id === person_id);
      const again = () => links.addSomeone({ request_id: 'yet another tap', name: 'aunt' });
      // Work under way, then stopped work that is asked about, then an account.
      expect(shows()).toBe(true);
      expect(refused(again)).toEqual(taken('aunt'));
      const refusal = refuse('no_template');
      records.change((change) => change.endWork(added.work.id, { state: 'stopped', refusal }));
      expect(shows()).toBe(true);
      expect(refused(again)).toEqual(taken('aunt'));
      const stopped = String(added.work.id);
      records.change((change) =>
        change.saveAnswer({ person_id, question: 'work_stopped', fact: stopped, at: NOW }),
      );
      const theirs = linked(account('emby', 'other'), person_id);
      expect(shows()).toBe(true);
      expect(refused(again)).toEqual(taken('aunt'));
      records.change((change) => change.unlinkAccount(theirs));
      expect(shows()).toBe(false);
      expect(done(again()).person_id).not.toBe(person_id);
    });

    it('is refused while only a question about several people names whoever has it', () => {
      const { person_id, work } = done(add('aunt'));
      const refusal = refuse('no_template');
      records.change((change) => {
        change.endWork(work.id, { state: 'stopped', refusal });
        const fact = String(work.id);
        change.saveAnswer({ person_id, question: 'work_stopped', fact, at: NOW });
      });
      const shows = () => onTheList(records.view()).some(({ id }) => id === person_id);
      const again = () => links.addSomeone({ request_id: 'yet another tap', name: 'aunt' });
      expect(shows()).toBe(false);
      // Handed in here, so that the test does not depend on which shared question can name them: the
      // list goes by the questions, whoever they are about.
      asked_too = [
        {
          code: 'whose_account',
          about: { kind: 'people', people: [member('river'), person_id] },
          facts: { unanswered: 1, guesses: [], making_paused: false },
          answers: ['go_to_matches'],
        },
      ];
      expect(shows()).toBe(true);
      expect(refused(again)).toEqual(taken('aunt'));
      asked_too = [];
      expect(shows()).toBe(false);
      expect(done(again()).person_id).not.toBe(person_id);
    });

    it('is free where the make would find it free', () => {
      account('emby', 'aunt'); // The make for the owner does not look at Emby.
      account('jellyfin', 'uncle', { missing_since: FIRST });
      member('river', { in_server: false });
      for (const name of ['aunt', 'uncle', 'river'])
        done(links.addSomeone({ request_id: name, name }));
    });

    it('is still answered with the first result when the same request comes again', () => {
      const first = done(add('aunt'));
      account('jellyfin', 'aunt');
      member('aunt');
      expect(done(add('aunt'))).toEqual(first);
    });
  });

  it.each(['', ' aunt', 'a/b', 'a\\b', '<a>', 'a\nb', 'x'.repeat(65)])(
    'refuses the name %j',
    (name) => {
      expect(refused(() => links.addSomeone({ request_id: 'tap', name }))).toEqual(
        refuse('name_not_valid', { slot: 1 }),
      );
    },
  );

  it('adds nobody in an observe-only start', async () => {
    records.close();
    await start(true);
    expect(refused(() => links.addSomeone({ request_id: 'tap', name: 'aunt' }))).toEqual(
      refuse('observe_only'),
    );
  });
});
