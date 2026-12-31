/**
 * Readings (F), with the real records, the real gate and the real Discord module, all against the
 * pretend servers. After every test the world has seen no write that the test did not name. Only
 * one names any: the empty command list that the Discord module sends when it connects (G).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  Account,
  AccountRead,
  Discord,
  MediaGate,
  Occasion,
  Person,
  Records,
  SettingValues,
  StepKey,
  Target,
} from '../server/contracts.js';
import { openRecords } from '../server/db/index.js';
import { makeDiscord } from '../server/discord/index.js';
import type {
  AccountId,
  DiscordId,
  MediaServer,
  Secret,
  ServerAccountId,
  ServerId,
  Service,
  Slot,
} from '../server/http/answers.js';
import { createMediaGate } from '../server/media-gate.js';
import { MediaWorkload } from '../server/media-workload.js';
import { smallerPlan } from '../server/people/facts.js';
import { matches } from '../server/people/matches.js';
import { lossOf, needsOf, situationOf, worldOf } from '../server/people/questions.js';
import { seenOfPerson } from '../server/people/seen.js';
import { createReadings, type Readings, type ReadingsOptions } from '../server/readings.js';
import { refuse } from '../server/refuse.js';
import { createRoleNames } from '../server/role-names.js';
import { backups, CURRENT } from './fixtures/people-input.js';
import { startWorld, type Joined, type World } from './fixtures/world.js';

// Machine load must not end a test before its own waiting does.
vi.setConfig({ testTimeout: 30_000 });

let folder: string;
let world: World;
let records: Records;
let gate: Joined<MediaGate>;
let discord: Joined<Discord>;
let opened: Readings[];
let readings: Readings;

type Role = keyof World['discord']['roles'];
const roleId = (role: Role) => world.discord.roles[role] as DiscordId;
const PAID: readonly Role[] = ['verified', 'tos'];

async function open() {
  folder = mkdtempSync(join(tmpdir(), 'jellyport-readings-'));
  world = await startWorld({ people: 0, movies: 3 });
  records = await openRecords({ data_dir: folder, observe_only: false });
  opened = [];
  records.change((change) => {
    for (const server of ['emby', 'jellyfin'] as const) connect(change, server);
    change.saveSetting('plans', {
      required_role_ids: [roleId('verified'), roleId('tos')],
      plans: change.setting('plans').plans.map((plan) => ({
        ...plan,
        role_id: roleId(plan.id as Role),
      })),
    });
    change.saveSetting('discord', connection());
  });
  gate = await world.join(() =>
    createMediaGate({
      // Through `records`, which a test may close and open again.
      records: {
        setting: (name) => records.setting(name),
        stepLogin: (step) => records.stepLogin(step),
      },
      observe_only: false,
      workload: new MediaWorkload(),
      client_factory: null,
      timeout_ms: 2_000,
    }),
  );
  // Observing, so that connecting for the test is no write. One test below has it the other way.
  discord = await world.join(() => makeDiscord({ observe_only: true }));
  expect(await discord.now.apply(connection())).toMatchObject({ ok: true });
  readings = create();
}
const connection = (): SettingValues['discord'] => ({
  on: true,
  token: world.discord.token as Secret,
  application_id: world.discord.application_id as DiscordId,
  server_id: world.discord.server_id as DiscordId,
});
function connect(change: Parameters<Parameters<Records['change']>[0]>[0], server: MediaServer) {
  const at = { state: 'connected' as const, url: world[server].url, key: world[server].key };
  if (server === 'emby')
    change.saveSetting('emby', {
      ...at,
      key: at.key as Secret,
      server_id: world.emby.state.id as ServerId<'emby'>,
    });
  else
    change.saveSetting('jellyfin', {
      ...at,
      key: at.key as Secret,
      server_id: world.jellyfin.state.id as ServerId<'jellyfin'>,
      key_name: null,
      public_url: null,
      template_id: world.jellyfin.template_id as ServerAccountId<'jellyfin'>,
    });
}
function create(options: Partial<ReadingsOptions> = {}): Readings {
  const parts = { records, gate: gate.now, discord: discord.now, role_names: createRoleNames() };
  const made = createReadings({ ...parts, ...options });
  opened.push(made);
  return made;
}

beforeEach(open);
afterEach(async () => {
  vi.useRealTimers();
  const writes = world.takeWrites();
  for (const each of opened) each.close();
  try {
    await world.close();
  } finally {
    records.close();
    rmSync(folder, { recursive: true, force: true });
  }
  expect(writes).toEqual([]);
});

const read = async (service: Service) => {
  const outcome = await readings.run(service);
  expect(outcome).toEqual({ ok: true, value: { at: expect.any(String) } });
  return outcome.ok ? outcome.value.at : '';
};
/** After somebody joined: the event is on its way, and until it is here the count does not fit. */
const readSoon = () => vi.waitFor(() => read('discord'), { timeout: 15_000, interval: 50 });
const fails = async (service: Service, code: string) =>
  expect(await readings.run(service)).toMatchObject({ ok: false, refusal: { code } });
const reading = (service: Service) => records.view().readings[service];
const people = () => records.view().people;
const accounts = () => records.view().accounts;
const person = (name: string): Person => people().find((one) => one.name === name)!;
const account = (server: MediaServer, name: string): Account =>
  accounts().find((one) => one.server === server && one.name === name)!;
/** The lines, oldest first, and forgotten: only what happens next counts. */
let told = 0;
const lines = () =>
  records
    .history({ before: null, person_id: null, find: null, limit: 1000 })
    .filter((line) => line.id > told)
    .reverse();
const history = () => {
  const found = lines().map(({ code, facts }) => ({ code, facts }));
  told = Math.max(told, ...lines().map((line) => line.id));
  return found;
};
beforeEach(() => void (told = 0));

const roles = (name: string, ...given: Role[]) =>
  world.discord.gateway.update(world.discord.id(name), given.map(roleId), true);
const pays = (name: string, plan: Role) => roles(name, plan, ...PAID);
const changePlans = (to: (plans: SettingValues['plans']) => SettingValues['plans']) =>
  records.change((change) => change.saveSetting('plans', to(change.setting('plans'))));
/** What Settings (2.4) erase in the save that changes a role, or the server. */
const erase = (what: 'baseline' | 'first_at too') =>
  records.change((change) => {
    const last = change.view().readings.discord!;
    const erased = { ...last, scope: null, baseline_at: null, code: null };
    change.saveReading(
      what === 'baseline'
        ? erased
        : { ...erased, started_at: null, finished_at: null, first_at: null },
    );
  });
const withRole = (id: string, role_id: DiscordId | null) =>
  changePlans((settings) => ({
    ...settings,
    plans: settings.plans.map((plan) => (plan.id === id ? { ...plan, role_id } : plan)),
  }));
const link = (server: MediaServer, name: string, to: string, slot: Slot = 1) =>
  records.change((change) => change.linkAccount(account(server, name).id, person(to).id, slot));
const state = (server: MediaServer) => world[server].state;
const turn = (server: MediaServer, name: string, on: boolean) =>
  void (state(server).get(name).policy.IsDisabled = !on);
const held = (service: 'emby' | 'jellyfin' | 'discord', call: 'accounts' | 'roles') =>
  world.inject({ service, call, fault: { kind: 'hold' } });
const calls = (service: string, call: string) =>
  world.calls.filter((one) => one.service === service && one.call === call).length;
/** Everything but the reading itself, to show that nothing changed. */
const facts = () => {
  const { readings: _, ...rest } = records.view();
  return structuredClone(rest);
};

// --- work, as `server/work/` will write it down ------------------------------------------------

const targetOf = ({ server, server_id, account_id, name }: Account) =>
  ({ server, server_id, account_id, name }) as Target;
const RUNNING = { state: 'running', waits_for: null, code: null, finished_at: null } as const;
const SWITCH = { item: 0, planned: null, is_on: null };
/** Work that turns this account on or off, with its step still waiting. */
function begin(action: 'turn_on' | 'turn_off', { id, person_id }: Account): StepKey {
  return records.change((change) => {
    const asked = {
      person_id: person_id!,
      by: 'owner',
      request_id: `switch-${records.view().work.length}`,
    } as const;
    const created = change.createWork(
      action === 'turn_off'
        ? { ...asked, kind: action, asked: { accounts: [id], because: 'owner' } }
        : { ...asked, kind: action, asked: { accounts: [id] } },
    );
    if (created.how !== 'created') throw new Error(`No new work: ${created.how}.`);
    const key = { work_id: created.work.id, n: 0, attempt: 1 };
    change.moveWork(created.work.id, RUNNING);
    change.addStep(key, action, SWITCH);
    return key;
  });
}
/** The same, and its request is sent. */
function send(action: 'turn_on' | 'turn_off', to: Account, key = begin(action, to)): StepKey {
  const sent = { key, action, target: targetOf(to), facts: SWITCH, login: null };
  records.change((change) => change.markSent(sent));
  return key;
}
const stop = (key: StepKey) =>
  records.change((change) =>
    change.endWork(key.work_id, { state: 'stopped', refusal: refuse('result_unknown') }),
  );
/** The request did what it wanted, nobody knows it, and the owner leaves it at that. */
function lose(action: 'turn_on' | 'turn_off', to: Account, key = begin(action, to)) {
  send(action, to, key);
  turn(to.server, to.name, action === 'turn_on');
  records.change((change) =>
    change.settleStep(key, { state: 'unknown', refusal: refuse('result_unknown') }),
  );
  stop(key);
}
function settled(key: StepKey, id: Account['id'], on: boolean) {
  const at = new Date().toISOString();
  records.change((change) => {
    change.settleStep<'turn_on' | 'turn_off'>(key, {
      state: 'done',
      value: { item: 0, planned: null, is_on: null },
    });
    change.setAccountOn(
      id,
      on
        ? { is_on: true, off_by: null, off_at: null }
        : { is_on: false, off_by: 'owner', off_at: at },
    );
    change.endWork(key.work_id, { state: 'done', code: null });
  });
}

// ===============================================================================================

/** What a baseline leaves of an earlier change: nothing. */
const NOTHING_BEFORE = {
  qualifies_changed_at: null,
  plan_changed_at: null,
  plan_was: null,
  plan_smaller: false,
  plan_smaller_accounts: null,
};

describe('Discord: the first reading', () => {
  it('saves who is there and what they pay for, with no change time and no history', async () => {
    const at = await read('discord');
    expect(reading('discord')).toMatchObject({
      started_at: at,
      baseline_at: at,
      first_at: at,
      code: null,
    });
    expect(Date.parse(reading('discord')!.finished_at!)).toBeGreaterThanOrEqual(Date.parse(at));
    expect(person('pepper_moth')).toMatchObject({
      discord_id: world.discord.id('pepper_moth'),
      in_server: true,
      keep: 'plan',
      plan: 'brigantine',
      qualifies: true,
      ever_qualified: true,
      roles: expect.arrayContaining([roleId('brigantine'), roleId('verified')]),
    });
    expect(person('q_harrow').nickname).toBe('Quill Harrow');
    expect(person('nightjar77').display_name).toBe('Sable Finch');
    expect(person('old_tide')).toMatchObject({ plan: null, qualifies: false });
    expect(person('two_hats')).toMatchObject({ plan: null, qualifies: false });
    expect(person('gone_ashore')).toBeUndefined();
    for (const one of people())
      expect(one).toMatchObject({
        qualifies_changed_at: null,
        plan_changed_at: null,
        name_changed_at: null,
        plan_was: null,
        plan_smaller: false,
        plan_smaller_accounts: null,
      });
    expect(history()).toEqual([]);
  });

  // The second only if a role was changed past Settings: the reading finds that out itself.
  it.each([
    ['a role was changed in Settings', true],
    ['a role was changed and nothing erased', false],
  ])('is a new one after %s: no change time, and old ones are gone', async (_, erased) => {
    const first = await read('discord');
    pays('pepper_moth', 'sloop');
    pays('old_tide', 'sloop');
    await read('discord');
    expect(person('pepper_moth').plan_changed_at).not.toBeNull();
    expect(person('old_tide').qualifies_changed_at).not.toBeNull();
    history();

    // Sloop is now what was Galleon: everybody on Sloop loses it, and fenwick gets it.
    changePlans(({ plans, ...rest }) => ({
      ...rest,
      plans: plans.map((plan) =>
        plan.id === 'sloop'
          ? { ...plan, role_id: roleId('galleon') }
          : { ...plan, role_id: plan.id === 'galleon' ? null : plan.role_id },
      ),
    }));
    if (erased) erase('baseline');
    const second = await read('discord');
    expect(reading('discord')).toMatchObject({ baseline_at: second, first_at: first });
    expect(person('fenwick')).toMatchObject({
      plan: 'sloop',
    });
    expect(person('juniper')).toMatchObject({ plan: null, qualifies: false, ever_qualified: true });
    for (const one of people()) expect(one).toMatchObject(NOTHING_BEFORE);
    expect(history()).toEqual([]);

    // What is seen from now on is a change again.
    pays('juniper', 'galleon');
    const third = await read('discord');
    expect(reading('discord')).toMatchObject({ baseline_at: second, first_at: first });
    expect(person('juniper')).toMatchObject({ qualifies_changed_at: third, plan: 'sloop' });
    expect(people().filter((one) => one.qualifies_changed_at)).toHaveLength(1);
  });

  it('comes only with a whole answer, and also when the first roles are chosen again', async () => {
    const first = await read('discord');
    withRole('galleon', null);
    erase('baseline');
    world.discord.gateway.faults.incompleteRoster = true;
    await fails('discord', 'discord_offline');
    expect(reading('discord')).toMatchObject({
      started_at: first, // The times stay those of the last whole one.
      scope: null,
      baseline_at: null,
      first_at: first,
      code: 'discord_offline',
    });
    // Back to the first roles: still no baseline, because it was not seen what happened between.
    withRole('galleon', roleId('galleon'));
    pays('pepper_moth', 'sloop');
    world.discord.gateway.faults.incompleteRoster = false;
    const again = await read('discord');
    expect(reading('discord')).toMatchObject({ baseline_at: again, first_at: first });
    expect(person('pepper_moth')).toMatchObject({ plan: 'sloop', plan_changed_at: null });
  });

  it('is not repeated for a new token, a new name or number of a plan, or a restart', async () => {
    const first = await read('discord');
    records.change((change) =>
      change.saveSetting('discord', { ...connection(), token: 'another-token' as Secret }),
    );
    changePlans(({ plans, ...rest }) => ({
      ...rest,
      plans: plans.map((plan) => ({ ...plan, name: `${plan.name} 2`, slots: 3 as const })),
    }));
    records.close();
    records = await openRecords({ data_dir: folder, observe_only: false });
    readings = create();
    pays('old_tide', 'sloop');
    const second = await read('discord');
    expect(reading('discord')).toMatchObject({ baseline_at: first, first_at: first });
    expect(person('old_tide').qualifies_changed_at).toBe(second);
  });

  it.each([
    ['another server chosen in Settings', true],
    ['another server and nothing erased', false],
  ])('starts anew with %s, without history of whom it finds and misses', async (_, erased) => {
    await read('discord');
    // As if the records had come from another server.
    const other = '1' as DiscordId;
    const members = (server_id: DiscordId, name: string) => ({
      state: 'whole' as const,
      server_id,
      started_at: new Date().toISOString(),
      finished_at: new Date().toISOString(),
      roles: [],
      members: [
        {
          discord_id: '2' as DiscordId,
          name,
          nickname: null,
          display_name: null,
          joined_at: null,
          roles: [],
        },
      ],
    });
    const before = reading('discord')!.first_at!;
    records.change((change) =>
      change.saveSetting('discord', { ...connection(), server_id: other }),
    );
    if (erased) erase('first_at too');
    // Its connection is not there yet, and what comes is still about the server before.
    const known = facts();
    await fails('discord', 'discord_offline');
    readings = create({
      discord: {
        readMembers: async () => members(world.discord.server_id as DiscordId, 'too_early'),
        onChange: () => {},
      },
    });
    await fails('discord', 'discord_offline');
    expect(facts()).toEqual(known);

    readings = create({
      discord: { readMembers: async () => members(other, 'newcomer'), onChange: () => {} },
    });
    const at = await read('discord');
    expect(at > before).toBe(true);
    expect(reading('discord')).toMatchObject({ baseline_at: at, first_at: at });
    expect(person('newcomer').in_server).toBe(true);
    expect(person('juniper')).toMatchObject({
      in_server: false,
      qualifies: false,
      qualifies_changed_at: null,
    });
    expect(history()).toEqual([]);
  });
});

describe('Discord: nothing crosses a baseline', () => {
  /** A role was chosen in Settings that none of these people has or had. */
  const chooseAgain = () => {
    withRole('brigantine', null);
    erase('baseline');
  };
  beforeEach(async () => {
    await read('discord');
  });

  it('clears the change of somebody who stays the same', async () => {
    pays('fenwick', 'sloop');
    pays('old_tide', 'sloop');
    await read('discord');
    expect(person('fenwick')).toMatchObject({
      plan_smaller: true,
      plan_smaller_accounts: [],
      plan_was: 'galleon',
    });
    expect(person('fenwick').plan_changed_at).not.toBeNull();
    expect(person('old_tide').qualifies_changed_at).not.toBeNull();
    chooseAgain();
    await read('discord');
    expect(person('fenwick')).toMatchObject({ ...NOTHING_BEFORE, plan: 'sloop', qualifies: true });
    expect(person('old_tide')).toMatchObject({ ...NOTHING_BEFORE, plan: 'sloop', qualifies: true });
  });

  // Galleon before. What is seen at the baseline and after it, and what is known then.
  const SLOOP = {
    qualifies: true,
    plan: 'sloop',
    plan_was: null,
    plan_smaller: false,
    plan_smaller_accounts: null,
  };
  it.each<[string, Role[], Role[], object]>([
    [
      'two plan roles, then the smaller one',
      ['sloop', 'galleon', ...PAID],
      ['sloop', ...PAID],
      SLOOP,
    ],
    ['no plan role, then a smaller one', [...PAID], ['sloop', ...PAID], SLOOP],
    [
      'two plan roles, then none',
      ['sloop', 'galleon', ...PAID],
      [...PAID],
      { ...NOTHING_BEFORE, qualifies: false, plan: null },
    ],
    [
      'two plan roles without a required one, then one plan role',
      ['sloop', 'galleon', 'verified'],
      ['galleon', 'verified'],
      // Known again, but still not qualifying: no loss.
      { qualifies: false, qualifies_changed_at: null, plan: 'galleon', plan_smaller: false },
    ],
  ])('dates no loss and no smaller plan: %s', async (_, at_baseline, later, known) => {
    roles('fenwick', ...at_baseline);
    chooseAgain();
    await read('discord');
    expect(person('fenwick')).toMatchObject({
      ...NOTHING_BEFORE,
      qualifies: false,
      plan: null,
      ever_qualified: true,
    });
    roles('fenwick', ...later);
    await read('discord');
    expect(person('fenwick')).toMatchObject(known);
    const { id } = person('fenwick');
    expect(smallerPlan(person('fenwick'), accounts(), records.setting('plans')).smaller).toBe(
      false,
    );
    expect(
      lines().filter((line) => line.person_id === id && line.facts && 'was' in line.facts),
    ).not.toContainEqual(
      expect.objectContaining({ facts: expect.objectContaining({ was: 'Galleon' }) }),
    );
  });

  it('dates no loss of a role that is required only since, with two plan roles', async () => {
    changePlans((settings) => ({ ...settings, required_role_ids: [roleId('verified')] }));
    erase('baseline');
    roles('fenwick', 'galleon', 'verified');
    await read('discord');
    expect(person('fenwick').qualifies).toBe(true);
    changePlans((settings) => ({
      ...settings,
      required_role_ids: [roleId('verified'), roleId('tos')],
    }));
    erase('baseline');
    roles('fenwick', 'galleon', 'sloop', 'verified');
    await read('discord');
    roles('fenwick', 'galleon', 'verified');
    await read('discord');
    expect(person('fenwick')).toMatchObject({ qualifies: false, qualifies_changed_at: null });
  });

  it('dates no smaller plan of somebody who was on another Discord server before', async () => {
    const { discord_id } = person('fenwick');
    records.change((change) =>
      change.saveSetting('discord', { ...connection(), server_id: '1' as DiscordId }),
    );
    erase('first_at too');
    let there: readonly Role[] | null = null;
    readings = create({
      discord: {
        readMembers: async () => ({
          state: 'whole',
          server_id: '1' as DiscordId,
          started_at: new Date().toISOString(),
          finished_at: new Date().toISOString(),
          roles: [],
          members: there
            ? [
                {
                  discord_id: discord_id!,
                  name: 'fenwick',
                  nickname: null,
                  display_name: null,
                  joined_at: null,
                  roles: there.map(roleId),
                },
              ]
            : [],
        }),
        onChange: () => {},
      },
    });
    await read('discord');
    expect(person('fenwick')).toMatchObject({ ...NOTHING_BEFORE, in_server: false, plan: null });
    there = ['sloop', ...PAID];
    await read('discord');
    expect(person('fenwick')).toMatchObject({ ...SLOOP, in_server: true });
  });
});

describe('Discord: a change that was seen', () => {
  const FACTS = { qualifies: true, was: 'Sloop', plan: 'Sloop', missing: [] };
  beforeEach(async () => {
    await read('discord');
  });

  it('dates a plan that is gained, changed or lost, and only that', async () => {
    pays('old_tide', 'sloop');
    pays('fenwick', 'sloop');
    pays('juniper', 'galleon');
    roles('pepper_moth', 'verified', 'tos');
    roles('cobalt', 'sloop', 'verified');
    const at = await read('discord');
    expect(person('old_tide')).toMatchObject({
      qualifies: true,
      qualifies_changed_at: at,
      plan: 'sloop',
      plan_was: null,
      plan_changed_at: at,
      plan_smaller: false,
      ever_qualified: true,
    });
    expect(person('fenwick')).toMatchObject({
      qualifies_changed_at: null,
      plan: 'sloop',
      plan_was: 'galleon',
      plan_changed_at: at,
      plan_smaller: true,
    });
    expect(person('juniper')).toMatchObject({
      plan: 'galleon',
      plan_was: 'sloop',
      plan_changed_at: at,
      plan_smaller: false,
    });
    expect(person('pepper_moth')).toMatchObject({
      qualifies: false,
      qualifies_changed_at: at,
      plan: null,
      plan_was: 'brigantine',
      plan_smaller: false,
      ever_qualified: true,
    });
    // Without a required role the plan is still known.
    expect(person('cobalt')).toMatchObject({
      qualifies: false,
      qualifies_changed_at: at,
      plan: 'sloop',
      plan_changed_at: null,
    });
    expect(person('marlowe')).toMatchObject({ qualifies_changed_at: null, plan_changed_at: null });
    expect(
      Object.fromEntries(
        lines().map(({ person_id, code, facts }) => [
          people().find((one) => one.id === person_id)!.name,
          { code, facts },
        ]),
      ),
    ).toEqual({
      old_tide: { code: 'plan_changed', facts: { ...FACTS, was: null } },
      fenwick: { code: 'plan_changed', facts: { ...FACTS, was: 'Galleon' } },
      juniper: { code: 'plan_changed', facts: { ...FACTS, plan: 'Galleon' } },
      pepper_moth: {
        code: 'plan_changed',
        facts: { ...FACTS, qualifies: false, was: 'Brigantine', plan: null },
      },
      cobalt: {
        code: 'plan_changed',
        facts: { ...FACTS, qualifies: false, missing: ['Blackbeard_ToS'] },
      },
    });
    history();

    const known = facts();
    await read('discord');
    expect(facts()).toEqual(known); // The time of a change stays that of the change.
    expect(history()).toEqual([]);
  });

  it('sees a smaller plan also after a time without one', async () => {
    roles('fenwick', ...PAID);
    await read('discord');
    expect(person('fenwick')).toMatchObject({ plan: null, plan_was: 'galleon' });
    pays('fenwick', 'sloop');
    const at = await read('discord');
    expect(person('fenwick')).toMatchObject({
      plan: 'sloop',
      plan_was: 'galleon',
      plan_smaller: true,
      plan_changed_at: at,
      qualifies_changed_at: at,
    });
  });

  it('makes no decrease of an old upgrade when a number is changed in Setup', async () => {
    pays('juniper', 'galleon');
    pays('fenwick', 'brigantine');
    const at = await read('discord');
    const slots = (id: string, slots: Slot) =>
      changePlans((settings) => ({
        ...settings,
        plans: settings.plans.map((plan) => (plan.id === id ? { ...plan, slots } : plan)),
      }));
    slots('sloop', 3);
    slots('galleon', 1);
    await read('discord');
    expect(person('juniper')).toMatchObject({ plan_smaller: false, plan_changed_at: at });
    expect(person('fenwick')).toMatchObject({ plan_smaller: true, plan_changed_at: at });
    expect(smallerPlan(person('juniper'), accounts(), records.setting('plans')).smaller).toBe(
      false,
    );
  });

  describe('what a decrease leaves uncovered', () => {
    /** An invented account of Fenwick, by its place: E2 is in slot 2 on Emby. Its state is no matter. */
    const have = (place: string, more: Partial<AccountRead> = {}, name = place) => {
      const [server, slot] = [place[0] === 'E' ? 'emby' : 'jellyfin', Number(place[1])] as const;
      return records.change((change) => {
        const id = change.readAccount({
          server,
          server_id: world[server].state.id,
          account_id: `invented-${name}`,
          name,
          protected: false,
          is_on: true,
          last_seen_at: '2030-01-01T00:00:00.000Z',
          missing_since: null,
          ...more,
        } as AccountRead);
        change.linkAccount(id, person('fenwick').id, slot as Slot);
        return id;
      });
    };
    const three = () => ['E1', 'J1', 'E2', 'J2', 'J3'].forEach((place) => have(place));
    const named = (ids: readonly AccountId[]) =>
      ids.map((id) => accounts().find((one) => one.id === id)!.name);
    /** What is recorded, and what of it is uncovered today. */
    const decrease = () => {
      const { plan_smaller, plan_smaller_accounts } = person('fenwick');
      const now = smallerPlan(person('fenwick'), accounts(), records.setting('plans'));
      expect(now.smaller).toBe(plan_smaller);
      return [
        plan_smaller_accounts && named(plan_smaller_accounts),
        named(now.accounts.map(({ id }) => id)),
      ];
    };
    const NO_DECREASE = [null, []];
    const slots = (id: string, count: Slot) =>
      changePlans((settings) => ({
        ...settings,
        plans: settings.plans.map((plan) => (plan.id === id ? { ...plan, slots: count } : plan)),
      }));
    const pay = async (plan: Role) => {
      pays('fenwick', plan);
      await read('discord');
    };

    it('is recorded with it, on both servers and in any state', async () => {
      have('E1');
      have('E2', { is_on: false });
      have('J2', { protected: true });
      have('J3', { missing_since: '2030-01-01T00:00:00.000Z' });
      expect(decrease()).toEqual(NO_DECREASE);
      await pay('sloop');
      expect(decrease()).toEqual([
        ['E2', 'J2', 'J3'],
        ['E2', 'J2', 'J3'],
      ]);
    });

    it('is not added to by a number, and what the plan covers again leaves it for good', async () => {
      three();
      await pay('brigantine');
      expect(decrease()).toEqual([['J3'], ['J3']]);
      slots('brigantine', 1);
      await read('discord');
      expect(decrease()).toEqual([['J3'], ['J3']]);
      // Two plan roles leave it as it was.
      slots('brigantine', 2);
      roles('fenwick', 'brigantine', 'sloop', ...PAID);
      await read('discord');
      expect(decrease()).toEqual([['J3'], ['J3']]);
      const before = seenOfPerson(records.view(), person('fenwick'));
      slots('brigantine', 3);
      const raised = seenOfPerson(records.view(), person('fenwick'));
      await read('discord');
      expect(decrease()).toEqual([[], []]);
      expect(seenOfPerson(records.view(), person('fenwick'))).not.toBe(raised);
      slots('brigantine', 2);
      await read('discord');
      expect(decrease()).toEqual([[], []]);
      // The number is as it was, and the list is not.
      expect(seenOfPerson(records.view(), person('fenwick'))).not.toBe(before);
    });

    it('is shorter by one account when the plan covers one of two again', async () => {
      three();
      await pay('sloop');
      slots('sloop', 2);
      await read('discord');
      expect(decrease()).toEqual([['J3'], ['J3']]);
      slots('sloop', 1);
      await read('discord');
      expect(decrease()).toEqual([['J3'], ['J3']]);
    });

    describe('and the plan covers for a while', () => {
      /** The loss and the question, as if the decrease was seen an hour ago. */
      const claimed = () => {
        const { id: _, ...known } = person('fenwick');
        const hour_ago = new Date(Date.now() - 3_600_000).toISOString() as Occasion;
        records.change((change) =>
          change.readPerson({
            ...known,
            discord_id: known.discord_id!,
            plan_changed_at: hour_ago,
          }),
        );
        const now = new Date().toISOString();
        const view = records.view();
        const it = situationOf(
          worldOf(view, matches(view, now), CURRENT, backups(), now),
          person('fenwick'),
        );
        const loss = lossOf(it)!;
        expect(loss).toMatchObject({ why: 'plan_smaller', confirmed: true });
        return {
          loss: named(loss.accounts.map(({ id }) => id)),
          asks: needsOf(it).some(({ code }) => code === 'lost_plan'),
        };
      };
      const NOTHING = { loss: [], asks: false };
      const keep = (how: 'free' | 'plan') =>
        records.change((change) => change.setKeep(person('fenwick').id, how));
      const number = async (count: Slot) => {
        slots('brigantine', count);
        await read('discord');
      };

      it('is not claimed after a raise and a lowering', async () => {
        three();
        await pay('brigantine');
        expect(claimed()).toEqual({ loss: ['J3'], asks: true });
        await number(3);
        expect(claimed()).toEqual(NOTHING);
        await number(2);
        expect(decrease()).toEqual([[], []]);
        expect(claimed()).toEqual(NOTHING);
      });

      it('is not claimed when free access ended while the number was raised', async () => {
        three();
        keep('free');
        await pay('brigantine');
        expect(named(person('fenwick').plan_smaller_accounts!)).toEqual(['J3']);
        await number(3);
        keep('plan');
        await read('discord');
        await number(2);
        expect(decrease()).toEqual([[], []]);
        expect(claimed()).toEqual(NOTHING);
      });

      it('is not claimed when it was turned off, and on again by the owner', async () => {
        three();
        await pay('brigantine');
        const { id } = account('jellyfin', 'J3');
        const off = { is_on: false, off_by: 'plan', off_at: '2030-01-01T00:00:00.000Z' } as const;
        records.change((change) => change.setAccountOn(id, off));
        await number(3);
        records.change((change) =>
          change.setAccountOn(id, { is_on: true, off_by: null, off_at: null }),
        );
        await number(2);
        expect(decrease()).toEqual([[], []]);
        expect(claimed()).toEqual(NOTHING);
      });

      it('is not claimed when a lower slot was emptied and filled again', async () => {
        have('E1');
        have('E2');
        await pay('sloop');
        expect(claimed()).toEqual({ loss: ['E2'], asks: true });
        records.change((change) => change.unlinkAccount(account('emby', 'E1').id));
        await read('discord');
        expect(decrease()).toEqual([[], []]);
        have('E1', {}, 'another');
        await read('discord');
        expect(decrease()).toEqual([[], []]);
        expect(claimed()).toEqual(NOTHING);
      });
    });

    it('has no account that was made while the number was raised', async () => {
      have('J1');
      have('J2');
      await pay('brigantine');
      expect(decrease()).toEqual([[], []]);
      slots('brigantine', 3);
      await read('discord');
      have('J3');
      await read('discord');
      slots('brigantine', 2);
      await read('discord');
      expect(decrease()).toEqual([[], []]);
      slots('brigantine', 1);
      await read('discord');
      expect(decrease()).toEqual([[], []]);
    });

    it('has no account that the owner linked afterwards, also in the slot of one of them', async () => {
      have('J1');
      have('J2');
      await pay('sloop');
      expect(decrease()).toEqual([['J2'], ['J2']]);
      have('E2');
      have('J3');
      await read('discord');
      expect(decrease()).toEqual([['J2'], ['J2']]);
    });

    it('loses an account that is unlinked, also when somebody else gets it', async () => {
      three();
      await pay('sloop');
      const [second, third] = [account('emby', 'E2').id, account('jellyfin', 'J3').id];
      records.change((change) => {
        change.unlinkAccount(second);
        change.unlinkAccount(third);
        change.linkAccount(third, person('juniper').id, 3);
      });
      await read('discord');
      expect(decrease()).toEqual([['J2'], ['J2']]);
      // Nor does a later reading put it back.
      await read('discord');
      expect(decrease()).toEqual([['J2'], ['J2']]);
    });

    it('is recorded anew with a second decrease, and forgotten with an upgrade', async () => {
      three();
      await pay('brigantine');
      expect(decrease()).toEqual([['J3'], ['J3']]);
      await pay('sloop');
      expect(decrease()).toEqual([
        ['E2', 'J2', 'J3'],
        ['E2', 'J2', 'J3'],
      ]);
      await pay('brigantine');
      expect(decrease()).toEqual(NO_DECREASE);
    });

    it('goes by the number of the moment it is seen, also one lowered just before', async () => {
      three();
      slots('sloop', 2);
      await pay('sloop');
      expect(decrease()).toEqual([['J3'], ['J3']]);
      // Two plans with the same number, until one is lowered before the change is read.
      slots('brigantine', 2);
      await pay('brigantine');
      expect(decrease()).toEqual(NO_DECREASE);
      slots('sloop', 1);
      await pay('sloop');
      expect(decrease()).toEqual([
        ['E2', 'J2', 'J3'],
        ['E2', 'J2', 'J3'],
      ]);
    });

    it('goes by the plan alone while a required role is missing', async () => {
      three();
      roles('fenwick', 'brigantine', 'verified');
      await read('discord');
      const { plan_smaller_accounts, qualifies } = person('fenwick');
      expect([qualifies, named(plan_smaller_accounts!)]).toEqual([false, ['J3']]);
    });

    it.each<[string, () => void]>([
      ['with the plan', () => roles('fenwick', ...PAID)],
      ['at a baseline', () => erase('baseline')],
    ])('is forgotten %s', async (_when, happens) => {
      three();
      await pay('sloop');
      expect(decrease()[0]).toEqual(['E2', 'J2', 'J3']);
      happens();
      await read('discord');
      expect(decrease()).toEqual(NO_DECREASE);
    });
  });

  it('leaves the plan as it was with two plan roles', async () => {
    roles('fenwick', 'galleon', 'sloop', ...PAID);
    await read('discord');
    expect(person('fenwick')).toMatchObject({
      plan: 'galleon',
      qualifies: true,
      plan_was: null,
      plan_changed_at: null,
      qualifies_changed_at: null,
      roles: expect.arrayContaining([roleId('sloop')]),
    });
    expect(history()).toEqual([]);
    pays('fenwick', 'galleon');
    await read('discord');
    expect(person('fenwick')).toMatchObject({ plan_changed_at: null, plan_smaller: false });
  });

  it('keeps somebody who left, comes back or has a new name, by their ID', async () => {
    await read('jellyfin');
    link('jellyfin', 'juniper', 'juniper');
    const { id, discord_id } = person('juniper');
    const member = world.discord.gateway.members.get(discord_id!)!;
    member.username = 'juniper_tree';
    world.discord.leave('pepper_moth');
    world.discord.gateway.join('fresh_face', [roleId('sloop'), ...PAID.map(roleId)]);
    const at = await readSoon();
    expect(person('juniper_tree')).toMatchObject({ id, name_changed_at: at });
    expect(account('jellyfin', 'juniper')).toMatchObject({ person_id: id, slot: 1 });
    expect(person('pepper_moth')).toMatchObject({
      in_server: false,
      qualifies: false,
      qualifies_changed_at: at,
      plan: null,
      plan_was: 'brigantine',
    });
    expect(person('fresh_face')).toMatchObject({
      in_server: true,
      name_changed_at: null,
      qualifies: true,
      qualifies_changed_at: at,
      plan_changed_at: at,
    });
    const seen = history();
    expect(seen).toHaveLength(5);
    expect(seen).toEqual(
      expect.arrayContaining([
        { code: 'person_renamed', facts: { was: 'juniper', name: 'juniper_tree' } },
        { code: 'person_left', facts: { name: 'pepper_moth' } },
        { code: 'person_joined', facts: { name: 'fresh_face' } },
      ]),
    );

    const back = { ...member, id: person('pepper_moth').discord_id!, username: 'pepper_moth' };
    const { members } = world.discord.gateway;
    const ordered = [...members.values(), back].sort((a, b) => Number(BigInt(a.id) - BigInt(b.id)));
    members.clear();
    for (const each of ordered) members.set(each.id, each);
    // The pretend server tells nobody that he is back. With one less, its count fits all the same.
    members.delete(world.discord.id('marlowe'));
    const before = people().length;
    await read('discord');
    expect(people()).toHaveLength(before);
    expect(person('pepper_moth')).toMatchObject({ in_server: true, plan: 'sloop' });
    expect(history()).toContainEqual({ code: 'person_joined', facts: { name: 'pepper_moth' } });
  });

  it('says nothing about somebody whom the owner added by name', async () => {
    records.change((change) => change.addPerson('Aunt Rosalind', null));
    const known = person('Aunt Rosalind');
    await read('discord');
    expect(person('Aunt Rosalind')).toEqual(known);
  });
});

describe('Discord: an answer that is not whole', () => {
  let at: string;
  beforeEach(async () => {
    at = await read('discord');
  });
  /** The last good facts and their time stay, and the code stands beside them. */
  const unchanged = async (code: string) => {
    const [known, last] = [facts(), reading('discord')];
    await fails('discord', code);
    expect(facts()).toEqual(known);
    expect(reading('discord')).toEqual({ ...last, code });
    expect(history()).toEqual([]);
  };

  it.each(['incompleteRoster', 'failedRoster'] as const)(
    'changes nobody: %s, and the next whole one works',
    async (fault) => {
      world.discord.leave('juniper');
      roles('fenwick', ...PAID);
      world.discord.gateway.faults[fault] = true;
      const outcome = await (async () => {
        const [known, last] = [facts(), reading('discord')];
        const failed = await readings.run('discord');
        expect(facts()).toEqual(known);
        expect(reading('discord')).toMatchObject({ ...last, code: expect.any(String) });
        return failed;
      })();
      expect(outcome.ok).toBe(false);
      expect(history()).toEqual([]);
      world.discord.gateway.faults[fault] = false;
      await readSoon();
      expect(person('juniper').in_server).toBe(false);
      expect(person('fenwick').qualifies).toBe(false);
      expect(reading('discord')).toMatchObject({ baseline_at: at, code: null });
    },
  );

  it('changes nobody while a chosen role is missing', async () => {
    world.discord.leave('juniper');
    pays('fenwick', 'brigantine');
    world.discord.deleteRole('galleon');
    await unchanged('role_missing');
    await unchanged('role_missing');
    // The owner chooses again. Now it is a baseline.
    withRole('galleon', null);
    await read('discord');
    expect(person('fenwick')).toMatchObject({ plan: 'brigantine', plan_changed_at: null });
  });

  it('changes nobody while a required role is missing', async () => {
    world.discord.deleteRole('tos');
    for (const { username } of world.people.filter((one) => one.in_server)) roles(username);
    await unchanged('role_missing');
    expect(people().filter((one) => one.qualifies).length).toBeGreaterThan(5);
  });

  it('counts a chosen role that became an administrator role as there', async () => {
    world.discord.gateway.faults.administratorRole = roleId('galleon');
    await read('discord');
    expect(person('fenwick')).toMatchObject({ plan: 'galleon', qualifies: true });
  });

  it('changes nobody when Discord is gone, or was never connected', async () => {
    await world.discord.stop();
    await unchanged('discord_offline');
    await discord.stop();
    readings = create({ discord: await discord.start() });
    await unchanged('discord_offline');
    await world.discord.start();
  });
});

it('writes nothing to Discord but the empty command list of a new connection', async () => {
  await discord.stop();
  const real = await world.join(() => makeDiscord({ observe_only: false }));
  expect(await real.now.apply(connection())).toMatchObject({ ok: true });
  const cleared = [{ service: 'discord', call: 'set_commands', body: [] }];
  const connecting = world.takeWrites();
  expect(connecting).toMatchObject(cleared);
  expect(connecting).toHaveLength(1);
  const role_names = createRoleNames();
  readings = createReadings({ records, gate: gate.now, discord: real.now, role_names });
  opened.push(readings);
  await read('discord');
  await read('discord');
  expect(world.takeWrites()).toEqual([]);

  world.discord.gateway.faults.incompleteRoster = true;
  await fails('discord', 'discord_offline');
  await fails('discord', 'discord_offline');
  expect(world.takeWrites()).toEqual([]);
  world.discord.gateway.faults.incompleteRoster = false;
  await read('discord');
  const again = world.takeWrites();
  expect(again).toMatchObject(cleared);
  expect(again).toHaveLength(1);
});

describe('Discord: a reading begun with something else', () => {
  it('is dropped when a role was changed meanwhile, and read again', async () => {
    await read('discord');
    const hold = held('discord', 'roles');
    pays('pepper_moth', 'galleon');
    const running = readings.run('discord');
    await hold.met;
    await new Promise((resolve) => setTimeout(resolve, 10)); // Later, also in whole milliseconds.
    const changed = new Date().toISOString();
    withRole('brigantine', null);
    erase('baseline');
    hold.release();
    const outcome = await running;
    // Merged with the old roles, it would have been a change that was seen.
    expect(person('pepper_moth')).toMatchObject({ plan: 'galleon', plan_changed_at: null });
    expect(outcome).toMatchObject({ ok: true });
    expect(outcome.ok && outcome.value.at >= changed).toBe(true);
    expect(reading('discord')!.baseline_at! >= changed).toBe(true);
  });

  it('is dropped when Discord was switched off meanwhile, and nothing is saved', async () => {
    await read('discord');
    const [known, last] = [facts(), reading('discord')];
    const hold = held('discord', 'roles');
    world.discord.leave('juniper');
    const running = readings.run('discord');
    await hold.met;
    records.change((change) => change.saveSetting('discord', { ...connection(), on: false }));
    hold.release();
    expect(await running).toMatchObject({ refusal: { code: 'not_connected' } });
    expect(people()).toEqual(known.people);
    expect(reading('discord')).toEqual(last);
  });
});

describe('Emby and Jellyfin: what was found', () => {
  it('saves every account of both, protected or not, without history', async () => {
    const at = await read('jellyfin');
    await read('emby');
    expect(reading('jellyfin')).toMatchObject({
      started_at: at,
      baseline_at: null,
      first_at: null,
      code: null,
    });
    expect(accounts()).toHaveLength(state('emby').accounts.size + state('jellyfin').accounts.size);
    expect(account('jellyfin', 'juniper')).toMatchObject({
      server_id: state('jellyfin').id,
      account_id: state('jellyfin').get('juniper').id,
      is_on: true,
      protected: false,
      person_id: null,
      last_seen_at: at,
      missing_since: null,
    });
    // Off already: somebody else did it, and nobody is named for it.
    expect(account('jellyfin', 'driftwood')).toMatchObject({ is_on: false, off_by: null });
    expect(account('jellyfin', 'admin').protected).toBe(true);
    expect(account('jellyfin', 'Member template').protected).toBe(true);
    expect(account('emby', 'Harbour Master').protected).toBe(true);
    expect(history()).toEqual([]);
    // Only what is needed is asked for: no title, no history, no single account.
    expect(
      new Set(world.calls.filter((one) => one.service !== 'discord').map((c) => c.call)),
    ).toEqual(new Set(['info', 'accounts']));
  });

  it('writes no history at its first reading, also of an account that a make added', async () => {
    const { id } = state('jellyfin').get('juniper');
    records.change((change) =>
      change.readAccount({
        server: 'jellyfin',
        server_id: state('jellyfin').id as ServerId<'jellyfin'>,
        account_id: id as ServerAccountId<'jellyfin'>,
        name: 'another_name',
        protected: false,
        last_seen_at: new Date().toISOString(),
        missing_since: null,
        is_on: false,
      }),
    );
    await read('jellyfin');
    expect(account('jellyfin', 'juniper').is_on).toBe(true);
    expect(history()).toEqual([]);
    turn('jellyfin', 'juniper', false);
    await read('jellyfin');
    expect(history()).toHaveLength(1);
  });

  it('keeps nothing of an answer but the facts it needs', async () => {
    world.inject({
      service: 'emby',
      call: 'accounts',
      fault: {
        kind: 'alter',
        answer: (body) =>
          (body as object[]).map((user) => ({ ...user, ConnectUserName: 'private-value' })),
      },
    });
    await read('emby');
    expect(JSON.stringify(records.view())).not.toContain('private-value');
    expect(JSON.stringify(records.view())).not.toContain(world.emby.key);
  });

  it('notes a new name, a missing and a returned account, and a new administrator', async () => {
    await read('discord');
    await read('emby');
    link('emby', 'juniper', 'juniper');
    link('emby', 'fenwick', 'fenwick');
    link('emby', 'bramble', 'bramble');
    history();
    state('emby').get('juniper').name = 'juniper_tree';
    const gone = state('emby').get('fenwick');
    state('emby').accounts.delete(gone.id);
    state('emby').get('bramble').policy.IsAdministrator = true;
    const at = await read('emby');
    expect(account('emby', 'juniper_tree')).toMatchObject({
      slot: 1,
      person_id: person('juniper').id,
    });
    expect(account('emby', 'fenwick')).toMatchObject({
      missing_since: at,
      person_id: person('fenwick').id,
      slot: 1,
      is_on: true,
    });
    expect(account('emby', 'bramble')).toMatchObject({ protected: true, slot: 1 });
    expect(history()).toEqual(
      expect.arrayContaining([
        {
          code: 'account_renamed',
          facts: { server: 'emby', was: 'juniper', account: 'juniper_tree' },
        },
        { code: 'account_gone', facts: { server: 'emby', account: 'fenwick' } },
        { code: 'account_protected', facts: { server: 'emby', account: 'bramble' } },
      ]),
    );

    // Missing again, also after a restart: the first time stays, and so do link and answers.
    records.change((change) =>
      change.addNotTheirs({
        account_id: account('emby', 'fenwick').id,
        person_id: person('juniper').id,
      }),
    );
    records.close();
    records = await openRecords({ data_dir: folder, observe_only: false });
    readings = create();
    await read('emby');
    expect(account('emby', 'fenwick').missing_since).toBe(at);
    expect(history()).toEqual([]);

    const { id } = account('emby', 'fenwick');
    state('emby').accounts.set(gone.id, gone);
    await read('emby');
    expect(account('emby', 'fenwick')).toMatchObject({
      id,
      missing_since: null,
      person_id: person('fenwick').id,
      slot: 1,
    });
    expect(records.view().not_theirs).toHaveLength(1);
    expect(history()).toEqual([
      { code: 'account_back', facts: { server: 'emby', account: 'fenwick' } },
    ]);
  });

  it('takes a known name with a new ID for a new account', async () => {
    await read('discord');
    await read('jellyfin');
    link('jellyfin', 'juniper', 'juniper');
    const old = account('jellyfin', 'juniper');
    state('jellyfin').accounts.delete(old.account_id);
    const added = state('jellyfin').add({ name: 'juniper' });
    await read('jellyfin');
    const both = accounts().filter((one) => one.server === 'jellyfin' && one.name === 'juniper');
    expect(both).toHaveLength(2);
    expect(both).toContainEqual({ ...old, missing_since: expect.any(String) });
    expect(both.find((one) => one.account_id === added.id)).toMatchObject({
      person_id: null,
      slot: null,
      copied_from: null,
      copied_at: null,
      set_up_at: null,
    });
  });

  it('says who turned it off only when this app did, and forgets it when it is on', async () => {
    await read('jellyfin');
    records.change((change) => {
      for (const name of ['juniper', 'fenwick'])
        change.setAccountOn(account('jellyfin', name).id, {
          is_on: false,
          off_by: 'plan',
          off_at: '2030-01-01T00:00:00.000Z',
        });
    });
    turn('jellyfin', 'juniper', false);
    turn('jellyfin', 'marlowe', false);
    await read('jellyfin');
    // Seen off: whoever turned it off stays.
    expect(account('jellyfin', 'juniper')).toMatchObject({
      is_on: false,
      off_by: 'plan',
      off_at: '2030-01-01T00:00:00.000Z',
    });
    // Seen on: somebody else turned it on.
    expect(account('jellyfin', 'fenwick')).toMatchObject({
      is_on: true,
      off_by: null,
      off_at: null,
    });
    // Turned off by somebody else: nobody is named for it.
    expect(account('jellyfin', 'marlowe')).toMatchObject({ is_on: false, off_by: null });
    expect(history()).toEqual(
      expect.arrayContaining([
        { code: 'account_on_by_others', facts: { server: 'jellyfin', account: 'fenwick' } },
        { code: 'account_off_by_others', facts: { server: 'jellyfin', account: 'marlowe' } },
      ]),
    );
    await read('jellyfin');
    expect(history()).toEqual([]);
  });

  it('records several hundred accounts at once, whatever they are called', async () => {
    const names = ['<b>"; DROP TABLE people;--', '  ', 'Ünïcode 名前', "o'brien"];
    for (const name of names) state('emby').add({ name });
    for (let n = 0; n < 300; n++) state('emby').add({ name: `crew_${n}` });
    const before = calls('emby', 'accounts');
    await read('emby');
    expect(calls('emby', 'accounts')).toBe(before + 1);
    expect(accounts().filter((one) => one.server === 'emby')).toHaveLength(
      state('emby').accounts.size,
    );
    expect(accounts().map((one) => one.name)).toEqual(expect.arrayContaining(names));
  });
});

describe('Emby and Jellyfin: an answer that is not whole', () => {
  const FAULTS = {
    'an error': [{ kind: 'status', status: 500 }, 'media_offline'],
    busy: [{ kind: 'status', status: 503 }, 'media_offline'],
    'a refused key': [{ kind: 'status', status: 401 }, 'media_refused'],
    'half an answer': [{ kind: 'cut' }, null],
    'no answer': [{ kind: 'lost' }, 'media_offline'],
    'nobody in it': [{ kind: 'alter', answer: () => [] }, 'unexpected'],
    'one that is damaged': [
      { kind: 'alter', answer: (body: unknown) => [...(body as object[]).slice(1), {}] },
      null,
    ],
  } as const;
  it.each(Object.keys(FAULTS) as (keyof typeof FAULTS)[])(
    'marks nobody missing: %s',
    async (name) => {
      const [fault, code] = FAULTS[name];
      await read('jellyfin');
      const [known, last] = [facts(), reading('jellyfin')];
      state('jellyfin').accounts.delete(state('jellyfin').get('juniper').id);
      turn('jellyfin', 'marlowe', false);
      const injected = world.inject({
        service: 'jellyfin',
        call: 'accounts',
        times: Infinity,
        fault,
      });
      const outcome = await readings.run('jellyfin');
      expect(outcome).toMatchObject({
        ok: false,
        refusal: { code: code ?? expect.any(String) },
      });
      expect(facts()).toEqual(known);
      expect(reading('jellyfin')).toEqual({
        ...last,
        code: !outcome.ok && outcome.refusal.code,
      });
      expect(history()).toEqual([]);

      injected.remove();
      await read('jellyfin');
      expect(account('jellyfin', 'juniper').missing_since).not.toBeNull();
      expect(account('jellyfin', 'marlowe').is_on).toBe(false);
      expect(reading('jellyfin')!.code).toBeNull();
    },
  );

  it('keeps what it knew of an account whose answer does not say whether it is on', async () => {
    const silent = (...names: string[]) =>
      world.inject({
        service: 'jellyfin',
        call: 'accounts',
        fault: {
          kind: 'alter',
          answer: (body) =>
            (body as { Name: string; Policy: object }[]).map((user) =>
              names.includes(user.Name) ? { ...user, Policy: undefined } : user,
            ),
        },
      });
    // Never seen before, one that is on: off, without a line, and protected.
    silent('marlowe');
    await read('jellyfin');
    expect(account('jellyfin', 'marlowe')).toMatchObject({ is_on: false, protected: true });
    expect(history()).toEqual([]);

    records.change((change) =>
      change.setAccountOn(account('jellyfin', 'driftwood').id, {
        is_on: false,
        off_by: 'plan',
        off_at: '2030-01-01T00:00:00.000Z',
      }),
    );
    for (let n = 0; n < 2; n++) {
      silent('juniper', 'driftwood');
      await read('jellyfin');
      expect(account('jellyfin', 'juniper')).toMatchObject({ is_on: true, protected: true });
      expect(account('jellyfin', 'driftwood')).toMatchObject({
        is_on: false,
        off_by: 'plan',
        protected: true,
      });
    }
    expect(
      history()
        .map(({ code, facts }) => [code, (facts as { account: string }).account])
        .filter(([, name]) => name !== 'marlowe')
        .sort(),
    ).toEqual([
      ['account_protected', 'driftwood'],
      ['account_protected', 'juniper'],
    ]);
  });

  it('keeps the accounts of one server while the other is down, and says which', async () => {
    await read('emby');
    await read('jellyfin');
    await world.emby.stop();
    expect(await readings.run('emby')).toMatchObject({
      refusal: { code: 'media_offline', facts: { server: 'emby' } },
    });
    turn('jellyfin', 'juniper', false);
    await read('jellyfin');
    expect(account('jellyfin', 'juniper').is_on).toBe(false);
    expect(reading('jellyfin')!.code).toBeNull();
    expect(account('emby', 'juniper')).toMatchObject({ is_on: true, missing_since: null });
    await world.emby.start();
  });

  it('is "not set up" without Emby, and nothing is saved or asked', async () => {
    records.change((change) =>
      change.saveSetting('emby', {
        state: 'not_connected',
        url: null,
        key: null,
        server_id: change.setting('emby').server_id,
      }),
    );
    const before = world.calls.length;
    expect(await readings.run('emby')).toEqual({
      ok: false,
      refusal: refuse('not_connected', { service: 'emby' }),
    });
    expect(world.calls).toHaveLength(before);
    expect(reading('emby')).toBeNull();
  });

  it('saves nothing of another server at the same address', async () => {
    await read('jellyfin');
    const known = facts();
    world.inject({
      service: 'jellyfin',
      call: 'info',
      fault: { kind: 'alter', answer: (body) => ({ ...(body as object), Id: 'f'.repeat(32) }) },
    });
    turn('jellyfin', 'juniper', false);
    await fails('jellyfin', 'wrong_server');
    expect(facts()).toEqual(known);
  });
});

describe('Emby and Jellyfin: a reading begun with something else', () => {
  it('is dropped when the key was changed meanwhile, and read again', async () => {
    await read('jellyfin');
    const hold = held('jellyfin', 'accounts');
    const before = calls('jellyfin', 'accounts');
    const running = readings.run('jellyfin');
    await hold.met;
    state('jellyfin').accounts.delete(state('jellyfin').get('juniper').id);
    records.change((change) =>
      change.saveSetting('jellyfin', {
        ...change.setting('jellyfin'),
        key: 'another-invented-key' as Secret,
      } as SettingValues['jellyfin']),
    );
    hold.release();
    // The old key was right and the list whole. What counts is the key that is saved now.
    expect(await running).toMatchObject({ refusal: { code: 'media_refused' } });
    expect(calls('jellyfin', 'accounts') + calls('jellyfin', 'info')).toBeGreaterThan(before + 1);
    expect(account('jellyfin', 'juniper').missing_since).toBeNull();
  });

  it('protects the template that was chosen meanwhile, and no longer the one before', async () => {
    await read('jellyfin');
    const hold = held('jellyfin', 'accounts');
    const running = readings.run('jellyfin');
    await hold.met;
    records.change((change) =>
      change.saveSetting('jellyfin', {
        ...change.setting('jellyfin'),
        template_id: account('jellyfin', 'marlowe').account_id as ServerAccountId<'jellyfin'>,
      }),
    );
    hold.release();
    await running;
    expect(account('jellyfin', 'marlowe').protected).toBe(true);
    expect(account('jellyfin', 'Member template').protected).toBe(false);
  });
});

it('drops a list when the template was changed between its last answer and the save', async () => {
  let left = 1;
  const asked = vi.fn(async (server: MediaServer) => {
    const list = await gate.now.accounts(server);
    if (left-- > 0)
      records.change((change) =>
        change.saveSetting('jellyfin', {
          ...change.setting('jellyfin'),
          template_id: state('jellyfin').get('marlowe').id as ServerAccountId<'jellyfin'>,
        }),
      );
    return list;
  });
  readings = create({ gate: { accounts: asked as unknown as MediaGate['accounts'] } });
  await read('jellyfin');
  expect(asked).toHaveBeenCalledTimes(2);
  expect(account('jellyfin', 'marlowe').protected).toBe(true);
});

describe('work that settles while a reading runs', () => {
  beforeEach(async () => {
    await read('discord');
    await read('jellyfin');
    link('jellyfin', 'juniper', 'juniper');
    link('jellyfin', 'driftwood', 'driftwood');
    history();
  });
  /** Reads the list, does something, and only then lets the list arrive. */
  async function meanwhile(act: () => void) {
    const hold = held('jellyfin', 'accounts');
    const running = readings.run('jellyfin');
    await hold.met;
    act();
    hold.release();
    expect(await running).toMatchObject({ ok: true });
  }

  it('is newer: an account that was turned off is not on again', async () => {
    const { id } = account('jellyfin', 'juniper');
    await meanwhile(() => {
      const key = send('turn_off', account('jellyfin', 'juniper'));
      turn('jellyfin', 'juniper', false);
      settled(key, id, false);
    });
    expect(account('jellyfin', 'juniper')).toMatchObject({ is_on: false, off_by: 'owner' });
    expect(history()).toEqual([]);
    await read('jellyfin');
    expect(account('jellyfin', 'juniper')).toMatchObject({ is_on: false, off_by: 'owner' });
    expect(history()).toEqual([]);
  });

  it('is newer too when it was sent before the reading began', async () => {
    const { id } = account('jellyfin', 'juniper');
    const key = send('turn_off', account('jellyfin', 'juniper'));
    await meanwhile(() => {
      turn('jellyfin', 'juniper', false);
      settled(key, id, false);
    });
    expect(account('jellyfin', 'juniper')).toMatchObject({ is_on: false, off_by: 'owner' });
    expect(history()).toEqual([]);
  });

  it('is newer: an account that was turned on is not off again', async () => {
    const { id } = account('jellyfin', 'driftwood');
    await meanwhile(() => {
      const key = send('turn_on', account('jellyfin', 'driftwood'));
      turn('jellyfin', 'driftwood', true);
      settled(key, id, true);
    });
    expect(account('jellyfin', 'driftwood').is_on).toBe(true);
    expect(history()).toEqual([]);
  });

  it('is asked first while the result is open, and everybody else is read', async () => {
    const key = send('turn_off', account('jellyfin', 'juniper'));
    turn('jellyfin', 'juniper', false);
    turn('jellyfin', 'marlowe', false);
    state('jellyfin').get('juniper').name = 'juniper_tree';
    await read('jellyfin');
    // It is our own doing, not that of somebody else. The rest of the account is read.
    expect(account('jellyfin', 'juniper_tree')).toMatchObject({ is_on: true, slot: 1 });
    expect(account('jellyfin', 'marlowe').is_on).toBe(false);
    expect(history().map((line) => line.code)).not.toContain('account_on_by_others');

    records.change((change) => {
      change.settleStep(key, { state: 'unknown', refusal: refuse('result_unknown') });
    });
    await read('jellyfin');
    expect(account('jellyfin', 'juniper_tree').is_on).toBe(true);
    // Ended without a result: nobody looks for it any more, so a reading may say how it is.
    history();
    records.change((change) =>
      change.endWork(key.work_id, { state: 'stopped', refusal: refuse('result_unknown') }),
    );
    await read('jellyfin');
    expect(account('jellyfin', 'juniper_tree')).toMatchObject({ is_on: false, off_by: null });
    // It was most likely this app, so nobody else is named for it.
    expect(history()).toEqual([]);
  });

  describe('after a switch of our own whose result was never known', () => {
    const juniper = () => account('jellyfin', 'juniper');
    /** The lines that this reading writes about on and off. */
    const says = async () => {
      await read('jellyfin');
      return history().map((line) => line.code);
    };

    it('names nobody for what it wanted, and others for the opposite', async () => {
      lose('turn_off', juniper());
      expect(await says()).toEqual([]);
      expect(juniper()).toMatchObject({ is_on: false, off_by: null });
      turn('jellyfin', 'juniper', true);
      expect(await says()).toEqual(['account_on_by_others']);
      // This may be the lost request that lands late. Nobody can tell.
      turn('jellyfin', 'juniper', false);
      expect(await says()).toEqual([]);
      turn('jellyfin', 'juniper', true);
      expect(await says()).toEqual(['account_on_by_others']);
    });

    it('does the same for turning on, until a later switch is known to have worked', async () => {
      const driftwood = () => account('jellyfin', 'driftwood');
      lose('turn_on', driftwood());
      expect(await says()).toEqual([]);
      expect(driftwood().is_on).toBe(true);
      const key = send('turn_off', driftwood());
      turn('jellyfin', 'driftwood', false);
      settled(key, driftwood().id, false);
      turn('jellyfin', 'driftwood', true);
      expect(await says()).toEqual(['account_on_by_others']);
    });

    it('names nobody when the next switch found it as wanted already', async () => {
      lose('turn_off', juniper());
      const key = begin('turn_off', juniper());
      records.change((change) => {
        change.settleStep<'turn_off'>(key, { state: 'already', target: targetOf(juniper()) });
        change.endWork(key.work_id, { state: 'done', code: null });
      });
      expect(await says()).toEqual([]);
      expect(juniper().is_on).toBe(false);
    });

    it('names nobody when the next switch was refused', async () => {
      lose('turn_off', juniper());
      const key = send('turn_on', juniper());
      records.change((change) =>
        change.settleStep(key, {
          state: 'refused',
          refusal: refuse('media_refused', { server: 'jellyfin' }),
        }),
      );
      stop(key);
      expect(await says()).toEqual([]);
      expect(juniper().is_on).toBe(false);
    });

    it('goes by when a request was sent, not by the number of its work', async () => {
      const first = send('turn_off', juniper());
      records.change((change) =>
        change.settleStep(first, {
          state: 'refused',
          refusal: refuse('media_refused', { server: 'jellyfin' }),
        }),
      );
      stop(first);
      const newer = send('turn_on', juniper());
      settled(newer, juniper().id, true);
      await new Promise((resolve) => setTimeout(resolve, 10)); // Later in whole milliseconds.
      const again = { ...first, attempt: 2 };
      records.change((change) => {
        change.moveWork(first.work_id, { ...RUNNING, state: 'waiting' });
        change.moveWork(first.work_id, RUNNING);
        change.addStep(again, 'turn_off', SWITCH);
      });
      lose('turn_off', juniper(), again);
      expect(await says()).toEqual([]);
      expect(juniper().is_on).toBe(false);
    });
  });

  it('is newer: an account that was set up meanwhile is not off', async () => {
    turn('jellyfin', 'juniper', false); // Until the template is applied.
    await meanwhile(() => {
      turn('jellyfin', 'juniper', true);
      const known = account('jellyfin', 'juniper');
      const step = { item: 0, planned: null };
      records.change((change) => {
        const created = change.createWork({
          person_id: known.person_id!,
          kind: 'make',
          asked: { accounts: [{ slot: 1, typed_name: null }] },
          by: 'owner',
          request_id: 'set-up',
        });
        if (created.how !== 'created') throw new Error('No new work.');
        const { id: work_id } = created.work;
        const key = { work_id, n: 0, attempt: 1 };
        change.moveWork(work_id, {
          state: 'running',
          waits_for: null,
          code: null,
          finished_at: null,
        });
        change.addStep(key, 'apply_template', step);
        change.markSent<'apply_template'>({
          key,
          action: 'apply_template',
          target: targetOf(known) as Target<'jellyfin'>,
          facts: step,
          login: null,
        });
        change.settleStep<'apply_template'>(key, { state: 'done', value: step });
        change.endWork(work_id, { state: 'done', code: null });
      });
    });
    expect(account('jellyfin', 'juniper').is_on).toBe(true);
    expect(history()).toEqual([]);
  });

  it('is newer: an account that was made meanwhile is not off', async () => {
    const name = 'pepper_moth';
    const { id, policy } = state('jellyfin').add({ name });
    policy.IsDisabled = true; // Not how the make will leave it.
    await meanwhile(() => {
      policy.IsDisabled = false;
      const login = { name, password: 'invented-password-1' as Secret };
      const step = { item: 0, absent_at: null, made: null };
      const account_id = id as ServerAccountId<'jellyfin'>;
      records.change((change) => {
        const created = change.createWork({
          person_id: person(name).id,
          kind: 'make',
          asked: { accounts: [{ slot: 1, typed_name: null }] },
          by: 'owner',
          request_id: 'make',
        });
        if (created.how !== 'created') throw new Error('No new work.');
        const { id: work_id } = created.work;
        const key = { work_id, n: 0, attempt: 1 };
        const server_id = state('jellyfin').id as ServerId<'jellyfin'>;
        change.moveWork(work_id, {
          state: 'running',
          waits_for: null,
          code: null,
          finished_at: null,
        });
        change.addStep(key, 'make_account', step);
        change.markSent<'make_account'>({
          key,
          action: 'make_account',
          target: { server: 'jellyfin', server_id, slot: 1, name },
          facts: step,
          login,
        });
        change.settleStep<'make_account'>(key, {
          state: 'done',
          value: { ...step, made: account_id },
        });
        change.adoptMadeAccount(key, {
          server: 'jellyfin',
          server_id,
          account_id,
          name,
        });
        change.endWork(work_id, { state: 'done', code: null });
      });
    });
    expect(account('jellyfin', name)).toMatchObject({
      is_on: true,
      missing_since: null,
      linked_by: 'made',
    });
    expect(history()).toEqual([]);
  });

  it('is newer: an account made after the list was read is not missing', async () => {
    await meanwhile(() => {
      const { id } = state('jellyfin').add({ name: 'late_one' });
      // Any row that a make adds. The reading saw a list without it.
      records.change((change) =>
        change.readAccount({
          server: 'jellyfin',
          server_id: state('jellyfin').id as ServerId<'jellyfin'>,
          account_id: id as ServerAccountId<'jellyfin'>,
          name: 'late_one',
          protected: false,
          last_seen_at: new Date().toISOString(),
          missing_since: null,
          is_on: true,
        }),
      );
    });
    expect(account('jellyfin', 'late_one').missing_since).toBeNull();
    await read('jellyfin');
    expect(account('jellyfin', 'late_one').missing_since).toBeNull();
  });
});

describe('one at a time', () => {
  it('reads once more for whoever asks during a reading, and once for all of them', async () => {
    const before = calls('jellyfin', 'accounts');
    const hold = held('jellyfin', 'accounts');
    const first = readings.run('jellyfin');
    await hold.met;
    state('jellyfin').add({ name: 'late_one' });
    const later = [readings.run('jellyfin'), readings.run('jellyfin'), readings.run('jellyfin')];
    // Another server is not kept waiting.
    await read('emby');
    expect(calls('jellyfin', 'accounts')).toBe(before + 1);
    hold.release();
    await first;
    expect(account('jellyfin', 'late_one')).toBeUndefined();
    const outcomes = await Promise.all(later);
    expect(account('jellyfin', 'late_one')).toBeDefined();
    expect(new Set(outcomes)).toHaveLength(1);
    expect(calls('jellyfin', 'accounts')).toBe(before + 2);
  });

  it('says so when the mistake is in its own code, and goes on', async () => {
    const at = await read('emby');
    const known = facts();
    const accounts = vi
      .fn((server: MediaServer) => gate.now.accounts(server))
      .mockRejectedValueOnce(new Error('a mistake in our own code'));
    readings = create({ gate: { accounts: accounts as unknown as MediaGate['accounts'] } });
    const first = readings.run('emby');
    expect(readings.run('emby')).toBe(first);
    expect(await first).toEqual({ ok: false, refusal: refuse('unexpected') });
    expect(facts()).toEqual(known);
    expect(reading('emby')).toMatchObject({ started_at: at, code: 'unexpected' });
    await read('emby');
    expect(reading('emby')!.code).toBeNull();
  });

  it('says so when the save fails, wholly undone, and also when nothing can be saved', async () => {
    await read('emby');
    const known = facts();
    state('emby').get('juniper').name = 'juniper_tree';
    let broken: 'one save' | 'all' = 'one save';
    const change: Records['change'] = (use) =>
      records.change((inside) => {
        if (broken === 'all') throw new Error('the disk is full');
        const done = use(inside);
        if (inside.view().readings.emby?.code === null) throw new Error('a mistake while saving');
        return done;
      });
    readings = create({
      records: {
        setting: (name: Parameters<Records['setting']>[0]) => records.setting(name),
        view: () => records.view(),
        change,
      } as unknown as Records,
    });
    await fails('emby', 'unexpected');
    expect(facts()).toEqual(known);
    expect(reading('emby')!.code).toBe('unexpected');
    broken = 'all';
    await fails('emby', 'unexpected');
  });

  it('gives up a server that hangs, and asks it nothing more', async () => {
    const short = await world.join(() =>
      createMediaGate({
        records,
        observe_only: false,
        workload: new MediaWorkload(),
        client_factory: null,
        timeout_ms: 200,
      }),
    );
    readings = create({ gate: short.now });
    const hold = world.inject({ service: 'emby', call: 'info', fault: { kind: 'hold' } });
    const before = world.calls.length;
    await fails('emby', 'media_offline');
    expect(world.calls.slice(before).map((call) => call.call)).toEqual(['info']);
    hold.release();
  });

  it('saves nothing after it was closed', async () => {
    await read('jellyfin');
    const all = records.view();
    const hold = held('jellyfin', 'accounts');
    turn('jellyfin', 'juniper', false);
    const running = readings.run('jellyfin');
    await hold.met;
    let ended = false;
    const closing = readings.close().then(() => void (ended = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(ended).toBe(false); // It waits for the reading, which it does not end.
    hold.release();
    await closing;
    expect((await running).ok).toBe(false);
    const asked = world.calls.length;
    expect((await readings.run('jellyfin')).ok).toBe(false);
    expect(world.calls).toHaveLength(asked);
    expect(records.view()).toEqual(all);
  });
});

describe('when it reads', () => {
  const until = (check: () => void) => vi.waitFor(check, { timeout: 12_000, interval: 20 });

  it('five seconds after the start and after an event, also one during a reading', async () => {
    const on_read = vi.fn();
    readings = create({ on_read });
    readings.start();
    await until(() => expect(reading('emby')).not.toBeNull());
    expect(reading('discord')).toBeNull();
    await until(() =>
      expect(on_read.mock.calls.flat().sort()).toEqual(['discord', 'emby', 'jellyfin']),
    );

    const hold = held('discord', 'roles');
    const { gateway } = world.discord;
    const asked = Date.now();
    gateway.update(world.discord.id('pepper_moth'), [roleId('sloop'), ...PAID.map(roleId)]);
    await hold.met;
    expect(Date.now() - asked).toBeGreaterThan(4_800);
    const before = calls('discord', 'roles');
    gateway.update(world.discord.id('fenwick'), [roleId('sloop'), ...PAID.map(roleId)]);
    // Longer than the five seconds: it waits for the reading that runs, and never beside it.
    await new Promise((resolve) => setTimeout(resolve, 5_300));
    expect(calls('discord', 'roles')).toBe(before);
    hold.release();
    await until(() => expect(on_read).toHaveBeenCalledTimes(5));
    expect(person('pepper_moth').plan).toBe('sloop');
    expect(person('fenwick').plan).toBe('sloop');
  });

  it('tells only of complete readings, and of none once it is closed', async () => {
    const on_read = vi.fn();
    readings = create({ on_read });
    world.inject({ service: 'jellyfin', call: 'accounts', fault: { kind: 'status', status: 500 } });
    const hold = held('emby', 'accounts');
    // Whoever waits for the same reading may close it before its turn comes.
    const asked = readings.run('emby').then(() => readings.close());
    readings.start();
    await until(() => expect(reading('jellyfin')?.code).toBe('media_offline'));
    hold.release();
    await asked;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(reading('emby')!.code).toBeNull();
    expect(on_read).not.toHaveBeenCalled();
  });

  it('goes on when what it tells fails, at once or later', async () => {
    const lost = vi.fn();
    process.on('unhandledRejection', lost);
    try {
      // No `vi.fn`: it looks at the promise itself, so that nobody would see it fail.
      const told: Service[] = [];
      const on_read = (service: Service): Promise<void> => {
        told.push(service);
        const mistake = new Error('a mistake of who was told');
        if (told.length === 1) throw mistake;
        return Promise.reject(mistake);
      };
      readings = create({ on_read });
      readings.start();
      // Discord comes five seconds after the other two.
      await until(() => expect(told).toHaveLength(3));
      await new Promise((resolve) => setTimeout(resolve, 20));
      for (const service of ['discord', 'emby', 'jellyfin'] as const) {
        expect(reading(service)!.code).toBeNull();
        await read(service);
      }
      expect(lost).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', lost);
    }
  });

  it('after Discord connected again', async () => {
    readings.start();
    await until(() => expect(reading('discord')?.code).toBeNull());
    const first = reading('discord')!.started_at!;
    world.discord.gateway.update(world.discord.id('fenwick'), [], true); // Nobody said so.
    world.discord.gateway.disconnect();
    await until(() => expect(reading('discord')!.started_at! > first).toBe(true));
    expect(person('fenwick').qualifies).toBe(false);
  });

  it('every five minutes, Emby every hour, and never again once it is closed', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'] });
    const seen: string[] = [];
    let listener = () => {};
    const no = { ok: false, refusal: refuse('unexpected') } as const;
    readings = create({
      gate: {
        accounts: ((server: MediaServer) => {
          seen.push(server);
          return Promise.resolve({ whole: false, server, read_at: '', refusal: no.refusal });
        }) as MediaGate['accounts'],
      },
      discord: {
        readMembers: async () => {
          seen.push('discord');
          return { state: 'partial', refusal: no.refusal };
        },
        onChange: (told) => void (listener = told),
      },
    });
    const count = () => {
      const found = seen.splice(0);
      return ['discord', 'jellyfin', 'emby'].map(
        (service) => found.filter((one) => one === service).length,
      );
    };
    readings.start();
    readings.start(); // Once is enough.
    await vi.advanceTimersByTimeAsync(4_900);
    expect(count()).toEqual([0, 1, 1]);
    await vi.advanceTimersByTimeAsync(200);
    expect(count()).toEqual([1, 0, 0]);
    await vi.advanceTimersByTimeAsync(5 * 60_000 - 5_100);
    expect(count()).toEqual([1, 1, 0]);
    await vi.advanceTimersByTimeAsync(55 * 60_000);
    expect(count()).toEqual([11, 11, 1]);

    // Many events are one reading, five seconds after the first of them.
    for (let n = 0; n < 8; n++) {
      listener();
      await vi.advanceTimersByTimeAsync(600);
    }
    expect(count()).toEqual([0, 0, 0]);
    await vi.advanceTimersByTimeAsync(300);
    expect(count()).toEqual([1, 0, 0]);

    listener();
    readings.close();
    listener();
    readings.start();
    expect(vi.getTimerCount()).toBe(0);
    // One that is closed before it ever started stays so too.
    const never = create();
    never.close();
    never.start();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);
    expect(count()).toEqual([0, 0, 0]);
  });
});

it('never keeps a key, a token or a role in the scope', async () => {
  for (const service of ['discord', 'emby', 'jellyfin'] as const) await read(service);
  const scopes = (['discord', 'emby', 'jellyfin'] as const).map((one) => reading(one)!.scope!);
  for (const scope of scopes) expect(scope).toMatch(/^[0-9a-f]{64}(\.[0-9a-f]{64})?$/);
  withRole('galleon', null);
  changePlans(({ plans, required_role_ids }) => ({
    plans: [...plans].reverse(),
    required_role_ids: [...required_role_ids].reverse(),
  }));
  withRole('galleon', roleId('galleon'));
  const { baseline_at } = reading('discord')!;
  await read('discord');
  // The same choice in another order is the same choice.
  expect(reading('discord')).toMatchObject({ scope: scopes[0], baseline_at });
});
