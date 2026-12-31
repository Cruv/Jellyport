/**
 * The required roles by name (task S1; decisions E, F and H, and 7, "Sketch check"): what a screen is
 * told of them, over HTTP against the whole app; that it never disagrees with who qualifies; and the
 * names in a history line.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import type { DiscordReading, Records } from '../server/contracts.js';
import { openRecords } from '../server/db/index.js';
import type { DiscordId, PersonSummary, RouteAnswers, Secret } from '../server/http/answers.js';
import { createApp } from '../server/main.js';
import { requiredRoles, whoQualifies } from '../server/people/facts.js';
import { noticesOf, situationOf, worldOf } from '../server/people/questions.js';
import { createReadings } from '../server/readings.js';
import { refuse } from '../server/refuse.js';
import { createRoleNames } from '../server/role-names.js';
import { given } from './fixtures/people-input.js';
import { person, plan, PLANS, role } from './fixtures/people-records.js';
import { startRoutes, uuid, type Routes } from './fixtures/routes.js';

const { browser } = (await import(join(import.meta.dirname, '../scripts/smoke.mjs'))) as {
  browser(base: string): { ask<T>(method: string, path: string, body?: unknown): Promise<T> };
};
let t: Routes | undefined;
let folder: string | undefined;
afterEach(async () => {
  await t?.close();
  if (folder) rmSync(folder, { recursive: true, force: true });
  t = folder = undefined;
});

describe('what a screen is told', () => {
  type App = Routes & {
    of(name: string): Promise<PersonSummary>;
    state(): Promise<Extract<RouteAnswers['GET /api/state'], { unchanged: false }>>;
    setup(): Promise<RouteAnswers['GET /api/settings']['plans']['required_roles']>;
  };
  async function start(): Promise<App> {
    t = await startRoutes();
    await t.signIn();
    await t.open();
    const app = t;
    const state = async () => {
      const { body } = await app.ask('GET /api/state');
      if (body.unchanged) throw new Error('It was not asked for.');
      return body;
    };
    return Object.assign(app, {
      state,
      of: async (name: string) => (await state()).people.find((one) => one.name === name)!,
      setup: async () => (await app.ask('GET /api/settings')).body.plans.required_roles,
    });
  }
  const roles = (app: App) => app.world.discord.roles;
  /** `Verified Crewmember` and `Blackbeard ToS`, in the order of the settings. */
  const both = (app: App, [verified, tos]: readonly [boolean, boolean]) => [
    { id: roles(app).verified, name: 'Verified Crewmember', has: verified },
    { id: roles(app).tos, name: 'Blackbeard ToS', has: tos },
  ];

  it('names every required role for everybody, and says who has it', async () => {
    const app = await start();
    await app.everybody();
    expect((await app.of('juniper')).required_roles).toEqual(both(app, [true, true]));
    // Lacks one, and it is named, in the list and on their own page.
    await app.roles('juniper', 'sloop', 'verified');
    const lacks = await app.of('juniper');
    expect(lacks).toMatchObject({ in_server: true, qualifies: false });
    expect(lacks.notices.map(({ code }) => code)).toContain('required_role_missing');
    expect(lacks.required_roles).toEqual(both(app, [true, false]));
    expect((await app.page('juniper')).person.required_roles).toEqual(both(app, [true, false]));

    // Left: the record still holds the roles of that time, and none of them counts.
    app.world.discord.leave('marlowe');
    await app.ask('POST /api/refresh');
    expect(app.person('marlowe').roles).not.toEqual([]);
    expect(await app.of('marlowe')).toMatchObject({
      in_server: false,
      required_roles: both(app, [false, false]),
    });
    // Never in Discord: there is nothing to say.
    const added = await app.ask('POST /api/people', { request_id: uuid(), name: 'grandpa_joe' });
    expect(added.body.person.person.required_roles).toEqual([]);
    // In no other order than that of the settings, whatever comes first in Discord.
    const [verified, tos] = await app.setup();
    expect([verified, tos]).toEqual([
      { id: roles(app).verified, name: 'Verified Crewmember' },
      { id: roles(app).tos, name: 'Blackbeard ToS' },
    ]);
    app.records().change((change) => {
      const plans = change.setting('plans');
      const required_role_ids = [...plans.required_role_ids].reverse();
      change.saveSetting('plans', { ...plans, required_role_ids });
    });
    expect((await app.setup()).map(({ id }) => id)).toEqual([tos!.id, verified!.id]);
    expect((await app.of('juniper')).required_roles.map(({ id }) => id)).toEqual([
      tos!.id,
      verified!.id,
    ]);
    // One that stood for a plan at the last reading was read with them, so its name is known.
    app.records().change((change) => {
      const plans = change.setting('plans');
      const other = roles(app).galleon as DiscordId;
      const required_role_ids = [other];
      change.saveSetting('plans', {
        required_role_ids,
        plans: plans.plans.filter(({ role_id }) => role_id !== other),
      });
    });
    expect(await app.setup()).toEqual([{ id: roles(app).galleon, name: 'Galleon' }]);
    app.writes();
  }, 30_000);

  it('knows no name before the first whole reading, and keeps the last ones after that', async () => {
    const app = await start();
    await app.everybody();
    await app.joined.restart();
    await app.signIn();
    const unnamed = (roles: readonly { readonly name: string | null }[]) =>
      roles.map(({ name }) => name);
    // The people are known from before, and whether they have a role. Its name is in no record.
    const before = await app.state();
    const juniper = before.people.find(({ name }) => name === 'juniper')!;
    expect(juniper.required_roles).toEqual(
      both(app, [true, true]).map((r) => ({ ...r, name: null })),
    );
    expect(unnamed(await app.setup())).toEqual([null, null]);

    // A reading that is not whole says nothing about names, not even about the ones it saw.
    const { gateway } = app.world.discord;
    gateway.faults.incompleteRoster = true;
    const services = async () => (await app.ask('POST /api/refresh')).body;
    expect(await services()).toMatchObject({
      services: { discord: { refusal: { code: 'discord_offline' } } },
    });
    expect(unnamed(await app.setup())).toEqual([null, null]);
    gateway.faults.incompleteRoster = false;
    await app.until(async () => {
      await app.ask('POST /api/refresh');
      return (await app.setup())[0]!.name !== null;
    });
    expect(unnamed(await app.setup())).toEqual(['Verified Crewmember', 'Blackbeard ToS']);

    // Renamed: seen with the next whole reading, and the page is told that something changed.
    app.world.discord.renameRole('tos', 'House rules');
    gateway.faults.incompleteRoster = true;
    await app.ask('POST /api/refresh');
    expect(unnamed(await app.setup())).toEqual(['Verified Crewmember', 'Blackbeard ToS']);
    const { seen } = await app.state();
    gateway.faults.incompleteRoster = false;
    await app.until(async () => {
      await app.ask('POST /api/refresh');
      return (await app.setup())[1]!.name === 'House rules';
    });
    expect((await app.of('juniper')).required_roles[1]).toMatchObject({
      name: 'House rules',
      has: true,
    });
    const asked = await app.ask('GET /api/state', undefined, { query: `?seen=${seen}` });
    expect(asked.body.unchanged).toBe(false);

    // Deleted: the reading is not whole, so the last name stays while the app runs.
    app.world.discord.deleteRole('tos');
    expect(await services()).toMatchObject({
      services: { discord: { refusal: { code: 'role_missing' } } },
    });
    expect(unnamed(await app.setup())).toEqual(['Verified Crewmember', 'House rules']);
  }, 60_000);

  it('tells nobody who is not signed in', async () => {
    const app = await start();
    await app.everybody();
    const { gateway } = app.world.discord;
    const paths = ['/api/session', '/api/state', '/api/settings', '/api/history', '/api/matches'];
    for (const path of [...paths, `/api/people/${app.person('juniper').id}`]) {
      const { status, text } = await app.send('GET', path);
      expect(status).toBe(path === '/api/session' ? 200 : 401);
      expect(text).not.toMatch(/Crewmember|Blackbeard|required_role|off_since/);
      expect(text).not.toContain(gateway.ids.verified);
    }
  }, 30_000);

  it('says which role was lost, and since when an account is off', async () => {
    const app = await start();
    await app.everybody();
    await app.roles('juniper', 'sloop', 'verified');
    const line = async (name: string) =>
      (await app.page(name)).history.find(({ code }) => code === 'plan_changed')?.facts;
    expect(await line('juniper')).toMatchObject({ qualifies: false, missing: ['Blackbeard ToS'] });
    // The line keeps the name of its time.
    app.world.discord.renameRole('tos', 'House rules');
    await app.roles('juniper', 'sloop');
    await app.roles('juniper', 'verified');
    expect(await line('juniper')).toMatchObject({ plan: null, missing: ['House rules'] });
    const { history } = await app.page('juniper');
    expect(
      history.flatMap((one) => (one.code === 'plan_changed' ? [one.facts.missing] : [])).at(-1),
    ).toEqual(['Blackbeard ToS']);

    const [account] = (await app.page('old_tide')).person.accounts;
    expect(account).toMatchObject({ is_on: true, off: null, off_since: null });
    const off = await app.tap('POST /api/people/:id/turn-off', 'old_tide', {
      accounts: [account!.id],
    });
    await app.ended(off.body.id);
    const { off_at } = app.account(account!.server, account!.name);
    expect(off_at).not.toBeNull();
    const now = (await app.page('old_tide')).person.accounts.find(({ id }) => id === account!.id);
    expect(now).toMatchObject({ is_on: false, off: 'owner', off_since: off_at });
    app.writes();
  }, 40_000);
});

it('names the role that somebody in a new demo lacks', async () => {
  folder = mkdtempSync(join(tmpdir(), 'jellyport-roles-'));
  const demo = await createApp({
    demo: true,
    dataDir: join(folder, 'data'),
    secureCookie: false,
    allowedHosts: [],
    log: () => {},
  });
  try {
    const { ask } = browser(await demo.listen({ host: '127.0.0.1', port: 0 }));
    await ask('GET', '/api/session');
    await ask('POST', '/api/login', { name: 'admin', password: 'demo-jellyport' });
    const { people } = await ask<{ people: PersonSummary[] }>('GET', '/api/state');
    const said = (name: string) =>
      people
        .find((one) => one.name === name)!
        .required_roles.map((one) => [one.name, one.has] as const);
    expect(said('no_papers')).toEqual([
      ['Verified Crewmember', true],
      ['Blackbeard ToS', false],
    ]);
    expect(said('juniper').every(([, has]) => has)).toBe(true);
    const { plans } = await ask<RouteAnswers['GET /api/settings']>('GET', '/api/settings');
    expect(plans.required_roles.map(({ name }) => name)).toEqual([
      'Verified Crewmember',
      'Blackbeard ToS',
    ]);
  } finally {
    await demo.close();
  }
}, 60_000);

describe('who has a required role', () => {
  const ALL = ['verified', 'tos', 'sloop', 'galleon'].map(role);
  /** Every set of these four roles, in the server and not. */
  const everybody = Array.from({ length: 32 }, (_, n) => ({
    in_server: n >= 16,
    roles: ALL.filter((_role, bit) => n & (1 << bit)),
  }));

  it('is what decides who qualifies, for every set of roles', () => {
    for (const change of everybody) {
      const says = whoQualifies(change, PLANS);
      const lacks = requiredRoles(change, PLANS).filter(({ has }) => !has);
      if (says.state === 'yes') expect(lacks).toEqual([]);
      if (says.state === 'no') expect(lacks.map(({ id }) => id)).toEqual(says.missing_role_ids);
      const one = person({ ...change, plan: plan('sloop') });
      const world = worldOf(...given({ people: [one] }));
      const codes = noticesOf(situationOf(world, one)).map(({ code }) => code);
      // Never the notice with every role, and with one plan role never a missing role without it.
      if (!lacks.length) expect(codes).not.toContain('required_role_missing');
      const pays = says.state === 'no' && says.plan !== null;
      if (pays) expect(codes.includes('required_role_missing')).toBe(lacks.length > 0);
    }
  });
});

describe('the missing roles in a history line', () => {
  const SERVER = '100000000000000001' as DiscordId;
  const [TOS, VERIFIED, SLOOP] = [
    '100000000000000002',
    '100000000000000003',
    '100000000000000004',
  ].map((id) => id as DiscordId) as [DiscordId, DiscordId, DiscordId];
  const open = async (): Promise<Records> =>
    openRecords({ data_dir: folder!, observe_only: false });

  it('are named by this reading, and null where it had no name', async () => {
    folder = mkdtempSync(join(tmpdir(), 'jellyport-roles-'));
    const records = await open();
    records.change((change) => {
      const discord = { on: true, token: 'invented' as Secret, application_id: SERVER };
      change.saveSetting('discord', { ...discord, server_id: SERVER });
      change.saveSetting('plans', {
        required_role_ids: [VERIFIED, TOS],
        plans: [{ id: plan('sloop'), name: 'Sloop', role_id: SLOOP, slots: 1 }],
      });
    });
    let has: DiscordId[] | null = [SLOOP, VERIFIED, TOS];
    let named = [{ id: TOS, name: 'House rules' }];
    const role_names = createRoleNames();
    const readMembers = async (): Promise<DiscordReading> => {
      const at = new Date().toISOString();
      const names = { name: 'river', nickname: null, display_name: null, joined_at: null };
      const members = has
        ? [{ discord_id: '100000000000000009' as DiscordId, ...names, roles: has }]
        : [];
      return {
        state: 'whole',
        server_id: SERVER,
        started_at: at,
        finished_at: at,
        members,
        roles: named,
      };
    };
    const readings = createReadings({
      records,
      gate: { accounts: async () => Promise.reject(new Error('Not asked.')) },
      discord: { readMembers, onChange: () => {} },
      role_names,
    });
    const missing = () =>
      records
        .history({ before: null, person_id: null, find: null, limit: 1 })
        .map((line) => (line.code === 'plan_changed' ? line.facts.missing : line.code));
    try {
      await readings.run('discord');
      has = [SLOOP];
      await readings.run('discord');
      // In the order of the settings. This reading had a name for one of them.
      expect(missing()).toEqual([[null, 'House rules']]);
      expect([role_names.nameOf(VERIFIED), role_names.nameOf(TOS)]).toEqual([null, 'House rules']);
      named = [{ id: VERIFIED, name: 'Crew' }];
      has = [SLOOP, VERIFIED, TOS];
      await readings.run('discord');
      expect(missing()).toEqual([[]]);
      // The names are those of the last whole reading, and nothing of the one before is left.
      expect([role_names.nameOf(VERIFIED), role_names.nameOf(TOS)]).toEqual(['Crew', null]);
      has = null;
      await readings.run('discord');
      // Not in the server: which roles they lack is no question.
      expect(missing()).toEqual([[]]);
    } finally {
      await readings.close();
      records.close();
    }
  });

  it.each<[string, (now: Records) => void, string | null]>([
    ['of another server than the chosen one, and so refused', () => {}, 'discord_offline'],
    [
      'dropped, because the chosen roles changed while it ran',
      (now) =>
        now.change((change) => {
          const plans = change.setting('plans');
          change.saveSetting('plans', { ...plans, required_role_ids: [TOS] });
        }),
      null,
    ],
    [
      'dropped, because the connection changed while it ran',
      (now) =>
        now.change((change) => {
          const discord = change.setting('discord');
          change.saveSetting('discord', { ...discord, token: 'another' as Secret });
        }),
      null,
    ],
  ])('are never those of a reading that was %s', async (_what, meanwhile, refused) => {
    folder = mkdtempSync(join(tmpdir(), 'jellyport-roles-'));
    const records = await open();
    records.change((change) => {
      const discord = { on: true, token: 'invented' as Secret, application_id: SERVER };
      change.saveSetting('discord', { ...discord, server_id: SERVER });
      change.saveSetting('plans', {
        required_role_ids: [VERIFIED, TOS],
        plans: [{ id: plan('sloop'), name: 'Sloop', role_id: SLOOP, slots: 1 }],
      });
    });
    const whole = (name: string, server_id = SERVER): DiscordReading => {
      const at = new Date().toISOString();
      const roles = [{ id: TOS, name }];
      return { state: 'whole', server_id, started_at: at, finished_at: at, members: [], roles };
    };
    const offline: DiscordReading = { state: 'partial', refusal: refuse('discord_offline') };
    const answers: (() => DiscordReading)[] = [() => whole('House rules')];
    const role_names = createRoleNames();
    const readings = createReadings({
      records,
      gate: { accounts: async () => Promise.reject(new Error('Not asked.')) },
      discord: { readMembers: async () => answers.shift()!(), onChange: () => {} },
      role_names,
    });
    try {
      expect(await readings.run('discord')).toMatchObject({ ok: true });
      expect(role_names.nameOf(TOS)).toBe('House rules');
      answers.push(() => {
        meanwhile(records);
        return whole('Wrong', refused ? ('100000000000000005' as DiscordId) : SERVER);
      });
      // One that was dropped is read again. This time Discord does not answer.
      if (!refused) answers.push(() => offline);
      expect(await readings.run('discord')).toMatchObject({
        ok: false,
        refusal: { code: 'discord_offline' },
      });
      expect(answers).toEqual([]);
      expect(role_names.nameOf(TOS)).toBe('House rules');
    } finally {
      await readings.close();
      records.close();
    }
  });

  it('are none in a line that was written before they were', async () => {
    folder = mkdtempSync(join(tmpdir(), 'jellyport-roles-'));
    const facts = { qualifies: false, was: 'Sloop', plan: 'Sloop', missing: ['House rules'] };
    const first = await open();
    first.change((change) => {
      change.addHistory({ person_id: null, code: 'plan_changed', facts });
      change.addHistory({ person_id: null, code: 'plan_changed', facts });
      change.addHistory({ person_id: null, code: 'person_added', facts: { name: 'aunt' } });
    });
    first.close();
    const db = new DatabaseSync(join(folder, 'jellyport-1.db'));
    const { missing: _missing, ...old } = facts;
    db.prepare('UPDATE history SET facts = ? WHERE id = 1').run(JSON.stringify(old));
    db.close();
    const again = await open();
    try {
      const lines = again.history({ before: null, person_id: null, find: null, limit: 9 });
      expect(lines.map((line) => line.facts)).toEqual([
        { name: 'aunt' },
        facts,
        { ...old, missing: [] },
      ]);
    } finally {
      again.close();
    }
  });
});
