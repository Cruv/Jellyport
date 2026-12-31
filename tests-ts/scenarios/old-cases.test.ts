// What the lists of old cases ask of the whole app and no other test shows whole (task 3.4). The
// table with a test for each of their safety items is in the report of the task.
import { afterEach, beforeEach, expect, it } from 'vitest';
import { ROUTES, type Route } from '../../server/http/answers.js';
import { startScenario, uuid, type Scenario } from './scenario.js';

let s: Scenario;
beforeEach(async () => {
  s = await startScenario();
});
afterEach(() => s.close());

type Body = Record<string, unknown>;
/** What the guard asks Jellyfin on each request: which server it is, and whose session. */
const GUARD: readonly string[] = ['public_info', 'me'];
const EXTRA = 'mallory-7f3a';
/** This body with one thing wrong, for each thing in it: left out, added, or of another type. */
function* wrongly(value: unknown): Generator<unknown> {
  if (Array.isArray(value)) {
    for (const [at, one] of value.entries())
      for (const wrong of wrongly(one)) yield value.map((each, n) => (n === at ? wrong : each));
    yield EXTRA;
  } else if (value && typeof value === 'object') {
    yield { ...value, [EXTRA]: 1 };
    for (const [name, one] of Object.entries(value)) {
      const { [name]: _, ...rest } = value as Body;
      yield rest;
      for (const wrong of wrongly(one)) yield { ...value, [name]: wrong };
    }
  } else yield typeof value === 'number' ? String(value) : 7.5;
}

// accounts H1, moves X1, people 3.2-S5 and 2.7-S2: shown before only for a few of the routes.
it('no route takes a field too few, too many or of another type, or repeats or reads anything for it', async () => {
  const [emby, jellyfin] = [s.ids('emby', 'juniper')[0]!, s.ids('jellyfin', 'juniper')[0]!];
  const { id } = s.t.person('juniper');
  const seen = s.t.seen('juniper');
  const work = { seen, request_id: uuid() };
  const pairs = [{ emby, jellyfin }];
  const time = { hour: 3, minute: 0 };
  const { plans, required_role_ids } = (await s.settings()).plans;
  const RIGHT: Partial<Record<Route, Body>> = {
    'POST /api/login': { name: 'admin', password: 'a-wrong-password' },
    'POST /api/people': { request_id: uuid(), name: 'aunt_iris' },
    'POST /api/people/:id/make-accounts': { ...work, accounts: [{ slot: 1, typed_name: null }] },
    'POST /api/people/:id/move': { ...work, pairs },
    'POST /api/people/:id/end-emby': { ...work, pairs },
    'POST /api/people/:id/turn-off': { ...work, accounts: [jellyfin] },
    'POST /api/people/:id/turn-on': { ...work, accounts: [jellyfin] },
    'POST /api/people/:id/keep': { ...work, keep: 'free' },
    'POST /api/people/:id/leave': { seen, question: 'lost_plan' },
    'POST /api/people/:id/not-theirs': { seen, account: jellyfin },
    'POST /api/people/:id/login/send': { ...work, account: jellyfin },
    'POST /api/people/:id/login/show': { seen, account: jellyfin },
    'POST /api/people/:id/login/received': { seen, account: jellyfin },
    'POST /api/work/:id/check': { seen },
    'POST /api/work/:id/again': { seen, names: [{ slot: 1, typed_name: 'juniper_b' }] },
    'POST /api/work/:id/stop': { seen },
    'POST /api/group': {
      request_id: uuid(),
      people: [{ person_id: id, seen }],
      question: 'lost_plan',
      answer: 'leave',
    },
    'POST /api/matches/accept': { seen, links: [{ account: emby, person_id: id, slot: 1 }] },
    'POST /api/matches/no': { seen, account: emby, person_id: id },
    'POST /api/matches/not-in-discord': { seen, accounts: [emby] },
    'PUT /api/settings/jellyfin': {
      seen,
      url: s.world.jellyfin.url,
      key: null,
      public_url: null,
      template_id: null,
    },
    'PUT /api/settings/emby': { seen, url: s.world.emby.url, key: null },
    'PUT /api/settings/discord': { seen, on: false, token: null, server_id: null },
    'PUT /api/settings/plans': { seen, required_role_ids, plans },
    'PUT /api/settings/backups': { seen, jellyfin: time, emby_history: time, keep: 3 },
    'PUT /api/settings/switches': { seen, switch: 'turn_off', on: true },
    'POST /api/settings/emby/disconnect': { seen },
    'POST /api/settings/emby/forget': { seen, server_id: s.world.emby.state.id },
    'POST /api/settings/discord/look': { token: s.world.discord.token, server_id: null },
    'POST /api/backups/run': { file: 'jellyfin' },
    'POST /api/backups/release': { attempt: 'an-attempt' },
  };
  // Every route that changes something is in this table, or has a reason here.
  const others: readonly Route[] = [
    // These have no body.
    'POST /api/logout',
    'POST /api/refresh',
    // These are over once there is an owner. `auth` tries wrong bodies on them before that.
    'POST /api/setup/connect',
    'POST /api/setup/complete',
  ];
  const changing = ROUTES.filter((route) => !route.startsWith('GET '));
  expect([...Object.keys(RIGHT), ...others].sort()).toEqual([...changing].sort());
  // Five seconds after Discord is there the app reads it by itself. That has begun after this wait,
  // and the refresh ends only after it. So nothing is left to be read while the calls are counted.
  await new Promise((resolve) => setTimeout(resolve, 5_100));
  await s.ask('POST /api/refresh');
  const saved = s.t.saved();
  const before = s.world.calls.length;
  let tried = 0;
  for (const [route, right] of Object.entries(RIGHT) as [Route, Body][])
    for (const body of wrongly(right)) {
      const { status, text } = await s.t.ask(route, body as never, { id } as never);
      const said = `${route} ${JSON.stringify(body)}: ${status} ${text}`;
      expect(text, said).toBe('{"code":"bad_request","facts":{}}');
      expect(status, said).toBe(400);
      tried += 1;
    }
  expect(tried).toBeGreaterThan(200);
  expect(s.t.saved()).toEqual(saved);
  // Only the guard asked, whether the owner still may.
  const read = s.world.calls.slice(before).filter(({ call }) => !GUARD.includes(call));
  expect(read.map(({ service, call }) => `${service} ${call}`)).toEqual([]);
}, 30_000);

// people 3.2-S3: the exact fields were shown for a person and an account only.
it('no answer holds a field of a media server or of Discord as it came', async () => {
  await s.makes('pepper_moth', 1);
  const { people } = await s.state();
  for (const { id } of people) await s.ask('GET /api/people/:id', undefined, { id });
  await s.ask('GET /api/matches');
  await s.ask('GET /api/history');
  await s.settings();
  const names = new Set<string>();
  const look = (value: unknown): void => {
    if (!value || typeof value !== 'object') return;
    if (!Array.isArray(value)) for (const name of Object.keys(value)) names.add(name);
    Object.values(value).forEach(look);
  };
  for (const { text } of s.answers) look(JSON.parse(text));
  expect(names.size).toBeGreaterThan(60);
  // Emby and Jellyfin write each field with a capital, and these are what Discord says of a member.
  const raw = /[A-Z]|^(user|avatar|discriminator|global_name|nick|permissions|joined_at|username)$/;
  expect([...names].filter((name) => raw.test(name))).toEqual([]);
});

// moves E7: the repeat while a server is down.
it('a request that is repeated while Jellyfin is down gets the work it had', async () => {
  const body = {
    seen: s.t.seen('pepper_moth'),
    request_id: uuid(),
    accounts: [{ slot: 1 as const, typed_name: null }],
  };
  const { id } = s.t.person('pepper_moth');
  const first = await s.ask('POST /api/people/:id/make-accounts', body, { id });
  await s.idle();
  // All of Jellyfin but the guard's own question is down, and nothing is asked for at all.
  const down = s.world.inject({
    service: 'jellyfin',
    times: Infinity,
    when: ({ call }) => !GUARD.includes(call),
    fault: { kind: 'status', status: 503 },
  });
  const again = await s.ask('POST /api/people/:id/make-accounts', body, { id });
  expect(again).toMatchObject({ status: 202, body: { id: first.body.id, state: 'done' } });
  await s.idle();
  expect(down.hits).toBe(0);
  down.remove();
  expect(s.logins('pepper_moth')).toEqual(['pepper_moth']);
});
