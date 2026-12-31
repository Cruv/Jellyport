// "Whose account?", the settings, the nightly files, and what the owner sees (task 3.2).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { startRoutes, uuid, type Routes } from './fixtures/routes.js';
import { RecordsChanger } from '../server/db/change.js';
import type { DiscordId, SettingsAnswer } from '../server/http/answers.js';

let t: Routes;
beforeEach(async () => {
  t = await startRoutes();
  await t.signIn();
  await t.open();
  await t.ask('POST /api/refresh');
});
afterEach(async () => {
  await t.close();
});
const matches = async () => (await t.ask('GET /api/matches')).body;
const settings = async () => (await t.ask('GET /api/settings')).body;
const account = (server: 'emby' | 'jellyfin', name: string) => t.account(server, name).id;
const person = (name: string) => t.person(name).id;

it('takes the answers about whose accounts they are, one result for each', async () => {
  const before = await matches();
  const links = [
    { account: account('emby', 'juniper'), person_id: person('juniper'), slot: 1 },
    { account: account('emby', 'marlowe'), person_id: 9999, slot: 1 },
    { account: 9999, person_id: person('juniper'), slot: 2 },
  ];
  const accepted = await t.ask('POST /api/matches/accept', { seen: before.seen, links });
  expect(accepted.status).toBe(200);
  const [first, second, third] = accepted.body.results;
  expect(first).toMatchObject({ refusal: null, account: account('emby', 'juniper') });
  expect(second!.refusal).not.toBeNull();
  expect(third!.refusal).not.toBeNull();
  expect(t.account('emby', 'juniper')).toMatchObject({ person_id: person('juniper'), slot: 1 });
  expect(t.account('emby', 'marlowe').person_id).toBeNull();
  // The list has changed, so the same tap again is refused.
  expect(await t.refused('POST /api/matches/accept', { seen: before.seen, links })).toMatchObject({
    status: 409,
    code: 'changed',
  });
});

it('takes "no" and "not in Discord", and refuses what the list does not hold', async () => {
  const cobalt = { account: account('emby', 'Cobalt'), person_id: person('cobalt') };
  const no = await t.ask('POST /api/matches/no', { seen: (await matches()).seen, ...cobalt });
  expect(no.status).toBe(200);
  expect(no.body.guesses.map(({ account }) => account.name)).not.toContain('Cobalt');
  expect(no.body.rest.map(({ name }) => name)).toContain('Cobalt');

  const aunt = account('emby', 'Aunt Rosalind');
  const { seen } = await matches();
  const done = await t.ask('POST /api/matches/not-in-discord', { seen, accounts: [aunt] });
  expect(done).toMatchObject({ status: 200 });
  expect(t.account('emby', 'Aunt Rosalind').person_id).not.toBeNull();
  const now = (await matches()).seen;
  for (const accounts of [[], [aunt, aunt], [aunt], [9999]])
    expect(
      (await t.refused('POST /api/matches/not-in-discord', { seen: now, accounts })).status,
    ).toBeGreaterThanOrEqual(400);
  expect((await t.refused('POST /api/matches/no', { seen: now, account: aunt })).code).toBe(
    'bad_request',
  );
  expect(t.writes()).toEqual([]);
});

it('saves each setting, hides the keys, and refuses what does not fit', async () => {
  const { world } = t;
  const now = await settings();
  const saves: [Parameters<Routes['ask']>[0], (now: SettingsAnswer) => object][] = [
    [
      'PUT /api/settings/jellyfin',
      ({ jellyfin }) => ({
        seen: jellyfin.seen,
        url: world.jellyfin.url,
        key: null,
        public_url: 'https://other.example.test',
        template_id: world.jellyfin.template_id,
      }),
    ],
    [
      'PUT /api/settings/emby',
      ({ emby }) => ({ seen: emby!.seen, url: world.emby.url, key: world.emby.key }),
    ],
    [
      'PUT /api/settings/discord',
      ({ discord }) => ({
        seen: discord.seen,
        on: true,
        token: null,
        server_id: world.discord.server_id,
      }),
    ],
    [
      'PUT /api/settings/plans',
      ({ plans }) => ({
        seen: plans.seen,
        required_role_ids: plans.required_role_ids,
        plans: plans.plans.map((plan) => ({ ...plan, name: plan.name + ' crew' })),
      }),
    ],
    [
      'PUT /api/settings/backups',
      ({ backups }) => ({
        seen: backups.seen,
        jellyfin: { hour: 2, minute: 30 },
        emby_history: { hour: 4, minute: 15 },
        keep: 3,
      }),
    ],
  ];
  for (const [route, body] of saves) {
    const answer = await t.ask(route, body(await settings()));
    expect([route, answer.status, answer.text.slice(0, 200)]).toEqual([
      route,
      200,
      expect.any(String),
    ]);
    for (const secret of [world.emby.key, world.jellyfin.key, world.discord.token])
      expect(answer.text).not.toContain(secret);
    // A page from before another change is refused.
    const old = { ...body(await settings()), seen: now.switches.seen };
    expect(await t.refused(route, old)).toMatchObject({ status: 409, code: 'changed' });
  }
  expect(t.records().setting('backups')).toMatchObject({ keep: 3 });
  expect(t.records().setting('jellyfin').public_url).toMatch(/^https:\/\/other\.example\.test/);

  const { switches, backups } = await settings();
  expect(
    (await t.refused('PUT /api/settings/backups', { ...saves[4]![1](await settings()), keep: 0 }))
      .code,
  ).toBe('bad_request');
  expect(backups.keep).toBe(3);
  // Accounts wait for an answer, so nothing is made automatically.
  const on = { seen: switches.seen, switch: 'make', on: true };
  expect((await t.refused('PUT /api/settings/switches', on)).code).toBe('matching_open');
  const turn_off = await t.ask('PUT /api/settings/switches', { ...on, switch: 'turn_off' });
  expect(turn_off).toMatchObject({ status: 200 });
  expect(turn_off.body.switches.turn_off.on_since).not.toBeNull();
  expect((await t.refused('PUT /api/settings/switches', { ...on, switch: 'turn_off' })).code).toBe(
    'changed',
  );
  expect(t.writes()).toEqual([]);
}, 40_000);

it('saves nothing for an owner who signed out while the server was asked', async () => {
  // One role is not chosen yet, so that choosing it is a question to Discord.
  const { verified, tos } = t.world.discord.roles;
  const role_ids = (...ids: string[]) => ids as DiscordId[];
  t.records().change((change) =>
    change.saveSetting('plans', {
      ...t.records().setting('plans'),
      required_role_ids: role_ids(verified),
    }),
  );
  await t.ask('POST /api/refresh');
  const { jellyfin, emby, discord, plans } = (await t.ask('GET /api/settings')).body;
  const saved = t.saved();
  const changes = {
    'PUT /api/settings/jellyfin': {
      asks: { service: 'jellyfin', call: 'info' },
      body: {
        seen: jellyfin.seen,
        url: t.world.jellyfin.url,
        key: t.world.jellyfin.key,
        public_url: 'https://other.example.test',
        template_id: jellyfin.template_id,
      },
    },
    'PUT /api/settings/emby': {
      asks: { service: 'emby', call: 'info' },
      body: { seen: emby.seen, url: t.world.emby.url, key: t.world.emby.key },
    },
    // The bot's servers are asked for only when somebody looks something up, never by a reading.
    'PUT /api/settings/discord': {
      asks: { service: 'discord', call: 'servers' },
      body: {
        seen: discord.seen,
        on: true,
        token: t.world.discord.token,
        server_id: t.world.discord.server_id,
      },
    },
    // Only a role that was not chosen before is looked up.
    'PUT /api/settings/plans': {
      asks: { service: 'discord', call: 'servers' },
      body: { seen: plans.seen, required_role_ids: role_ids(verified, tos), plans: plans.plans },
    },
  } as const;
  for (const route of Object.keys(changes) as (keyof typeof changes)[]) {
    const { asks, body } = changes[route];
    const asked = t.world.inject({ ...asks, fault: { kind: 'hold' } });
    const saving = t.ask(route, body);
    await asked.met;
    await t.ask('POST /api/logout', {});
    asked.release();
    const { status, body: answer } = await saving;
    expect([route, status, answer]).toMatchObject([route, 401, { code: 'signed_out' }]);
    expect(t.saved()).toEqual(saved);
    t.forget();
    await t.signIn();
  }
});

it('logs a code for a link that failed by a fault of our own, and saves the others', async () => {
  await t.ask('POST /api/refresh');
  const { seen, same_name } = (await t.ask('GET /api/matches')).body;
  const links = same_name
    .slice(0, 2)
    .map(({ account, person_id, slot }) => ({ account: account.id, person_id, slot }));
  expect(links).toHaveLength(2);
  const broken = vi.spyOn(RecordsChanger.prototype, 'linkAccount').mockImplementationOnce(() => {
    throw new Error('juniper at http://192.0.2.1');
  });
  const { body } = await t.ask('POST /api/matches/accept', { seen, links });
  broken.mockRestore();
  expect(body.results.map(({ refusal }) => refusal?.code ?? null)).toEqual(['unexpected', null]);
  expect(t.log).toEqual(['unexpected people/links']);
});

it('disconnects Emby, and forgets it only by its own name', async () => {
  const { emby } = await settings();
  const off = await t.ask('POST /api/settings/emby/disconnect', { seen: emby!.seen });
  expect(off).toMatchObject({ status: 200, body: { emby: { status: { connected: false } } } });
  const { seen } = off.body.emby!;
  const wrong = { seen, server_id: 'f'.repeat(32) };
  expect((await t.refused('POST /api/settings/emby/forget', wrong)).status).toBeGreaterThan(399);
  const stale = { seen: emby!.seen, server_id: t.world.emby.state.id };
  expect((await t.refused('POST /api/settings/emby/forget', stale)).code).toBe('changed');
  expect((await t.refused('POST /api/settings/emby/disconnect', { seen: emby!.seen })).code).toBe(
    'changed',
  );
  const gone = await t.ask('POST /api/settings/emby/forget', { ...stale, seen });
  expect(gone.status).toBe(200);
  expect(
    t
      .records()
      .view()
      .accounts.some(({ server }) => server === 'emby'),
  ).toBe(false);
  expect(t.writes()).toEqual([]);
});

it('looks a Discord bot up, and not more than twenty times a minute', async () => {
  const look = { token: null, server_id: t.world.discord.server_id };
  const found = await t.ask('POST /api/settings/discord/look', look);
  expect(found).toMatchObject({ status: 200 });
  expect(found.text).toContain(t.world.discord.roles.sloop);
  expect(found.text).not.toContain(t.world.discord.token);
  let last = await t.ask('POST /api/settings/discord/look', { token: null, server_id: 'x' });
  expect(last).toMatchObject({ status: 400, body: { code: 'bad_request' } });
  for (let n = 0; n < 20; n++) last = await t.ask('POST /api/settings/discord/look', look);
  expect(last).toMatchObject({ status: 429, body: { code: 'too_many_tries' } });
}, 40_000);

it('runs and releases a backup only when it can be', async () => {
  // No helper here, so nothing can be read.
  const run = await t.refused('POST /api/backups/run', { file: 'emby_history' });
  expect(run.status).toBeGreaterThanOrEqual(400);
  expect((await t.refused('POST /api/backups/run', { file: 'own' })).code).toBe('bad_request');
  expect((await t.refused('POST /api/backups/release', { attempt: 'none' })).status).toBe(409);
  expect((await t.refused('POST /api/backups/release', {})).code).toBe('bad_request');
  expect(t.writes()).toEqual([]);
});

it('shows the state, and says when it has not changed', async () => {
  const state = (await t.ask('GET /api/state')).body;
  if (state.unchanged) throw new Error('It was not asked for.');
  // The fields of the design and no other, whatever the servers say about somebody.
  expect(Object.keys(state.people[0]!).sort()).toEqual(
    [
      ...['accounts', 'display_name', 'id', 'in_discord', 'in_server', 'keep', 'name', 'nickname'],
      ...['notices', 'plan', 'qualifies', 'required_roles', 'seen'],
    ].sort(),
  );
  const [listed] = (await matches()).can_be_picked;
  expect(Object.keys(listed!.account).sort()).toEqual(
    [
      ...['id', 'is_on', 'missing_since', 'name', 'off', 'off_since', 'protected', 'server'],
      ...['set_up', 'slot'],
    ].sort(),
  );
  const same = await t.ask('GET /api/state', undefined, { query: `?seen=${state.seen}` });
  expect(same.body).toEqual({ unchanged: true, seen: state.seen });
  const free = { seen: t.seen('old_tide'), request_id: uuid(), keep: 'free' };
  const given = await t.ask('POST /api/people/:id/keep', free, { id: person('old_tide') });
  expect(given.status).toBe(202);
  const other = await t.ask('GET /api/state', undefined, { query: `?seen=${state.seen}` });
  expect(other.body).toMatchObject({ unchanged: false });
  // A server that cannot be read is said, and holds nobody else up.
  await t.world.emby.stop();
  const refreshed = await t.ask('POST /api/refresh');
  expect(refreshed.status).toBe(200);
  expect(refreshed.text).toContain('media_offline');
  expect(
    (await t.refused('GET /api/state', undefined, { query: `?seen=${'x'.repeat(200)}` })).status,
  ).toBe(400);
  expect((await t.refused('GET /api/people/:id', undefined, { id: 9999 })).code).toBe('not_found');
});

it('pages and searches the history, and shows a person only their own', async () => {
  const say = (name: string, times: number) =>
    t.records().change((change) => {
      for (let n = 0; n < times; n++)
        change.addHistory({
          person_id: person(name),
          code: 'question_left',
          facts: { question: 'accounts_owed' },
          by: 'owner',
        } as unknown as Parameters<typeof change.addHistory>[0]);
    });
  say('juniper', 60);
  say('cobalt', 2);
  const page = async (query: string) =>
    (await t.ask('GET /api/history', undefined, { query })).body;
  const first = await page(`?person=${person('juniper')}`);
  expect(first).toMatchObject({ more: true });
  expect(first.history).toHaveLength(50);
  const rest = await page(`?person=${person('juniper')}&before=${first.history.at(-1)!.id}`);
  expect(rest.more).toBe(false);
  const ids = [...first.history, ...rest.history].map(({ id }) => id);
  expect(new Set(ids).size).toBe(ids.length);
  const found = await page('?find=COBALT');
  expect(found.history).toHaveLength(2);
  const own = (await t.page('cobalt')).history;
  expect(own.map(({ code }) => code)).toEqual(['question_left', 'question_left']);
  for (const query of [
    '?before=x',
    '?person=-1',
    '?find=%00',
    `?find=${'a'.repeat(101)}`,
    '?all=1',
  ])
    expect((await t.refused('GET /api/history', undefined, { query })).code).toBe('bad_request');
});

it('keeps secrets out of the database file and of every answer, and the pairing over a restart', async () => {
  const { world } = t;
  const secrets = [world.emby.key, world.jellyfin.key, world.discord.token];
  t.records().change(() => {});
  for (const file of ['jellyport-1.db', 'jellyport-1.db-wal']) {
    let bytes = '';
    try {
      bytes = readFileSync(join(world.folders.data, file), 'latin1');
    } catch {
      continue;
    }
    for (const secret of [...secrets, world.jellyfin.admin.password])
      expect(bytes.includes(secret)).toBe(false);
  }
  await t.joined.restart();
  // Sessions are in memory only. The pairing is still there: it asks for a sign-in, not a setup.
  expect(await t.refused('GET /api/state')).toMatchObject({ status: 401, code: 'signed_out' });
  await t.signIn();
  const session = await t.session();
  const all = [
    session,
    await t.ask('GET /api/state'),
    await t.ask('GET /api/settings'),
    await t.ask('GET /api/matches'),
    await t.ask('GET /api/history'),
    await t.ask('GET /api/people/:id', undefined, { id: person('juniper') }),
  ];
  for (const { status, text } of all) {
    expect(status).toBe(200);
    for (const secret of secrets) expect(text).not.toContain(secret);
    expect(text).not.toMatch(/jellyport_session=/);
  }
});

it('refuses wrong bodies before anything is read, and repeats nothing of them', async () => {
  await t.world.takeWrites();
  const count = t.world.calls.length;
  const control = 'mall\u0007ory';
  const id = person('pepper_moth');
  const seen = t.seen('pepper_moth');
  const right = { seen, request_id: uuid(), accounts: [{ slot: 1, typed_name: null }] };
  const wrong: object[] = [
    { ...right, extra: 'mallory' },
    { ...right, seen: undefined },
    { ...right, seen: 'm'.repeat(200) },
    { ...right, accounts: [{ slot: 4, typed_name: null }] },
    { ...right, accounts: [{ slot: 1, typed_name: null, protected: false }] },
    { ...right, accounts: [{ slot: 1, typed_name: 'm'.repeat(300) }] },
    { ...right, accounts: Array.from({ length: 21 }, () => right.accounts[0]) },
    { ...right, by: 'automatic' },
    [],
  ];
  for (const body of wrong) {
    const answer = await t.ask('POST /api/people/:id/make-accounts', body, { id });
    expect(answer).toMatchObject({ status: 400, body: { code: 'bad_request', facts: {} } });
    expect(answer.text).not.toMatch(/mallory|mmmm/);
  }
  const named = [{ slot: 1, typed_name: control }];
  const answer = await t.ask(
    'POST /api/people/:id/make-accounts',
    { ...right, accounts: named },
    { id },
  );
  expect(answer.status).toBe(400);
  expect(answer.text).not.toContain('ory');
  // Only the session was asked about, never a list of accounts.
  const read = t.world.calls.slice(count).map(({ call }) => call);
  expect(read.filter((call) => call === 'accounts')).toEqual([]);
  for (const role of ['1', 'x'.repeat(18), '9'.repeat(30)]) {
    const { plans } = await settings();
    const body = { seen: plans.seen, plans: plans.plans, required_role_ids: [role] };
    expect((await t.refused('PUT /api/settings/plans', body)).code).toBe('bad_request');
  }
  expect(t.writes()).toEqual([]);
});
