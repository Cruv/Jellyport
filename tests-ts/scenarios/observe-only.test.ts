// An observe-only start with everything there to write for (task 3.4, decision J): all services
// connected, both switches on, work in every state, people who are owed accounts and people who lost
// their plan. It looks, through two new connections to Discord and past both nightly times, and
// changes nothing outside. In `/snapshots` only the requests to read a backup go on, as the design has
// it, so that the helper is tried out too.
//
// This tests the first wall: the engine, automation, the routes and the clocks, which begin nothing.
// The walls behind it, which refuse whatever comes all the same, have their own tests in the parts:
// `media-gate-observe`, `nightly-files`, `discord` and `db-records`.
import { createHash, randomUUID } from 'node:crypto';
import {
  constants,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { Work } from '../../server/contracts.js';
import { materializeOldVolume } from '../fixtures/old-volume/index.js';
import type { Route } from '../../server/http/answers.js';
import type { WorldCall } from '../fixtures/world.js';
import { HOUR, MINUTE, startScenario, uuid, type Scenario } from './scenario.js';

let s: Scenario;
afterEach(async () => {
  await s.close();
});

/**
 * Every file of the folder with what is in it. The sign of life of the helper, which writes it anew all
 * the time, has another name until it is whole, and can be gone before it is read.
 */
function filesOf(folder: string): Map<string, string> {
  const names = readdirSync(folder, { recursive: true }) as string[];
  return new Map(
    names
      .filter((name) => !/^helper\.status\.[a-f0-9]{16}\.tmp$/.test(name))
      .filter((name) => statSync(join(folder, name)).isFile())
      .map((name) => [
        name,
        createHash('sha256')
          .update(readFileSync(join(folder, name)))
          .digest('hex'),
      ]),
  );
}
/**
 * What every other start would take away: folders of a reader that was killed, and unknown files. No
 * request is among them: the helper is another program, and takes away one that it cannot read.
 */
function plantLeftovers(folder: string): string[] {
  const id = randomUUID();
  const names = [
    `read-${id}-AbCdEf/library.db`,
    `read-jellyfin-${id}-AbCdEf/catalog.db`,
    ...['db.enc', 'result'].map((end) => `${id}.${end}`),
    ...['db.enc', 'result', 'progress'].map((end) => `jellyfin-${id}.${end}`),
    `jellyfin-cleanup-${id}.result`,
  ];
  const old = new Date(Date.now() - 72 * HOUR);
  for (const name of names) {
    const [first, second] = name.split('/');
    if (second) mkdirSync(join(folder, first!));
    writeFileSync(join(folder, name), 'left by somebody else');
    utimesSync(join(folder, name), old, old);
  }
  return names;
}
/** Without the owner's own sign-ins, and one sign-out for each. Nobody else ever signs in. */
function notTheOwners(writes: readonly WorldCall[], owner: string): readonly WorldCall[] {
  const isHis = ({ call, target }: WorldCall) => call === 'sign_in' && target === owner;
  let ends = writes.filter(isHis).length;
  return writes.filter((write) => !isHis(write) && !(write.call === 'sign_out' && ends-- > 0));
}
const crew = Array.from({ length: 5 }, (_, n) => `crew_${n + 1}`);
/** Whoever is not kept from it would write for each of these. */
const STATES: readonly Work['state'][] = [
  'held',
  'waiting',
  'running',
  'checking',
  'done',
  'stopped',
];

it('changes nothing outside, whatever waits, and writes only its own records', async () => {
  const app: { observeOnly?: boolean } = {};
  s = await startScenario({
    app,
    helper: true,
    repeats: true,
    prepare: (_change, { files, jellyfin, discord: { gateway, roles } }) => {
      files.makeEmby();
      for (const name of crew) {
        jellyfin.state.add({ name });
        gateway.join(name, [roles.sloop, roles.verified, roles.tos], {
          silent: true,
          joined_at: '2020-01-01T00:00:00.000Z',
        });
      }
    },
  });
  const { world, t } = s;
  const { gateway } = world.discord;
  const data = world.folders.data;
  await s.files();
  await s.file('jellyfin', Date.now());

  // --- an ordinary app, with something begun of every kind ---
  const pairs = [s.pair('juniper')];
  await s.next('juniper', 'copy');
  await s.does('POST /api/people/:id/move', 'juniper', { pairs });
  s.watchesMore('juniper');
  await s.next('juniper', 'end_emby');
  await s.does('POST /api/people/:id/end-emby', 'juniper', { pairs });
  for (const name of ['no_oar', 'lost_oar', 'slow_oar']) await s.member(name, 'sloop');
  await s.pass(5);
  await s.switchOn('make');
  await s.switchOn('turn_off');
  for (const name of crew) s.roles(name);
  await s.pass(5);
  await s.pass(16);
  s.roles('marlowe');
  await s.pass(5);

  world.inject({
    service: 'jellyfin',
    call: 'make_account',
    fault: { kind: 'status', status: 403 },
  });
  await s.makes('no_oar', 1);
  world.inject({ service: 'jellyfin', call: 'make_account', fault: { kind: 'lost' } });
  const proof = world.inject({
    service: 'jellyfin',
    call: 'sign_in',
    times: Infinity,
    when: ({ target }) => target === 'lost_oar',
    fault: { kind: 'status', status: 503 },
  });
  await s.makes('lost_oar', 1);
  const blind = world.inject({
    service: 'jellyfin',
    call: 'accounts',
    times: Infinity,
    fault: { kind: 'status', status: 503 },
  });
  await s.makes('slow_oar', 1);
  blind.remove();
  const answer = world.inject({
    service: 'jellyfin',
    call: 'make_account',
    fault: { kind: 'hold' },
  });
  const accounts = [{ slot: 1, typed_name: null }];
  await t.tap('POST /api/people/:id/make-accounts', 'pepper_moth', { accounts });
  await answer.met;
  // Two backups of ours are there, and from now on one is to be kept.
  const { seen, jellyfin: at, emby_history } = (await s.settings()).backups;
  const nights = { seen, jellyfin: at, emby_history, keep: 1 };
  expect((await s.ask('PUT /api/settings/backups', nights)).status).toBe(200);
  // An ordinary end leaves nothing running, and nothing that was sent and has no answer.
  await s.kill();
  answer.remove();
  proof.remove();
  const all = () => {
    const { work } = t.records().view();
    return work.map((one) => ({ ...one, steps: t.records().steps(one.id) }));
  };
  const before = all();
  expect(new Set(before.map(({ state }) => state))).toEqual(new Set(STATES));
  expect(before.find(({ state }) => state === 'running')!.steps).toMatchObject([
    { action: 'make_account', state: 'sent' },
  ]);
  expect(before.map(({ waits_for }) => waits_for)).toEqual(
    expect.arrayContaining(['jellyfin', 'next_emby_file']),
  );
  // Somebody new pays meanwhile, and Marlowe is seen without a plan for the second time.
  await s.member('new_sail', 'sloop');
  // The files of the old app lie beside ours, as after a swap.
  const old = mkdtempSync(join(tmpdir(), 'jellyport-old-'));
  materializeOldVolume('full', old);
  // File by file, and none may be there already. Since Node 24 `cpSync` refuses a folder that exists.
  for (const name of readdirSync(old))
    copyFileSync(join(old, name), join(data, name), constants.COPYFILE_EXCL);
  rmSync(old, { recursive: true });
  const files = filesOf(data);
  const { snapshots } = world.folders;
  const leftovers = plantLeftovers(snapshots);
  const shared = filesOf(snapshots);
  type Backups = { backup_cleanup: object; owned_backups: unknown[] };
  const backups = () => t.records().savedState<Backups>('jellyfin_backup').load()!;
  expect(backups().owned_backups).toHaveLength(2);
  const cleanup = backups().backup_cleanup;
  world.takeWrites();
  const messages = gateway.messages.length;
  expect(world.files.changes()).toEqual([]);

  // --- the same, told only to look ---
  app.observeOnly = true;
  await t.joined.start();
  t.forget();
  await t.signIn();
  const connections = () => gateway.traffic.connections;
  for (const minutes of [5, 16]) {
    await s.pass(minutes);
    const now = connections();
    gateway.disconnect();
    await t.until(() => connections() > now, 12_000);
    await t.until(async () => (await s.state()).services.discord.connected, 12_000);
  }
  await s.nextEmbyFile();
  // Past the time of each nightly file, and until its own clock has had its turn.
  for (const [file, saved] of [
    ['jellyfin', 'jellyfin_backup'],
    ['emby_history', 'emby_history'],
  ] as const) {
    const { next_run_at } = (await s.settings()).backups.status[file];
    const night = () =>
      t.records().savedState<{ last_scheduled_date?: string; active?: object }>(saved).load();
    const last = night()?.last_scheduled_date ?? '';
    await s.pass(Math.ceil((Date.parse(next_run_at!) - Date.now()) / MINUTE) + 1);
    // The night is claimed before anything is asked for, so nothing is `active` yet right after that.
    // The app says that it is running from the one to the end of the other.
    const over = () => (night()?.last_scheduled_date ?? '') > last && !night()?.active;
    await t.until(
      async () => over() && !(await s.settings()).backups.status[file].running && over(),
      20_000,
    );
  }
  s.minute();
  await s.pass(5);
  // The owner is told so before anything is saved, by every route that would begin something.
  const saved = t.saved();
  const jellyfin = s.ids('jellyfin', 'fenwick');
  const workOf = (state: Work['state']) => {
    const { id, person_id } = before.find((work) => work.state === state)!;
    const { name } = t
      .records()
      .view()
      .people.find((person) => person.id === person_id)!;
    return { id, seen: t.seen(name) };
  };
  const { id: checking, seen: seenChecking } = workOf('checking');
  const { id: stopped, seen: seenStopped } = workOf('stopped');
  const taps: [Route, string, object][] = [
    ['POST /api/people/:id/make-accounts', 'new_sail', { accounts }],
    ['POST /api/people/:id/move', 'juniper', { pairs }],
    ['POST /api/people/:id/end-emby', 'juniper', { pairs }],
    ['POST /api/people/:id/turn-off', 'fenwick', { accounts: jellyfin }],
    ['POST /api/people/:id/turn-on', 'fenwick', { accounts: jellyfin }],
    ['POST /api/people/:id/keep', 'old_tide', { keep: 'free' }],
    ['POST /api/people/:id/login/send', 'fenwick', { account: jellyfin[0] }],
  ];
  const held = crew.map((name) => ({ person_id: t.person(name).id, seen: t.seen(name) }));
  const question = { question: 'lost_plan', answer: 'turn_off' };
  const refusals = [
    ...(await Promise.all(taps.map(([route, name, body]) => t.tap(route, name, body)))),
    await s.ask('POST /api/people', { request_id: uuid(), name: 'grandpa_joe' }),
    await s.ask('POST /api/group', { request_id: uuid(), people: held, ...question }),
    await s.ask('POST /api/work/:id/check', { seen: seenChecking }, { id: checking }),
    await s.ask('POST /api/work/:id/again', { seen: seenStopped, names: null }, { id: stopped }),
    await s.ask('POST /api/backups/run', { file: 'jellyfin' }),
  ];
  for (const { status, body } of refusals)
    expect({ status, body }).toMatchObject({ status: 403, body: { code: 'observe_only' } });
  await s.idle();
  expect(t.saved()).toEqual(saved);

  expect(notTheOwners(world.takeWrites(), world.jellyfin.admin.username)).toEqual([]);
  expect(gateway.messages).toHaveLength(messages);
  expect(world.files.changes()).toEqual([]);
  // No work was begun, ended or added, and no step of it.
  expect(all()).toEqual(before);
  // In the shared folder nothing is gone or different but the sign of life of the helper. What is new
  // was asked for to be read. No older backup was looked for to be deleted.
  const now = filesOf(snapshots);
  const isSignOfLife = (name: string) => name === 'helper.status';
  expect(
    [...shared].filter(([name, hash]) => !isSignOfLife(name) && now.get(name) !== hash),
  ).toEqual([]);
  for (const name of now.keys())
    if (!shared.has(name))
      expect(name).toMatch(/^(jellyfin-)?[a-f0-9-]{36}\.(request|result|progress|db\.enc)$/);
  expect(backups().backup_cleanup).toEqual(cleanup);

  // Its own records and its own copy are all that it wrote, and it did look: Marlowe's loss is seen.
  await t.joined.stop();
  const after = filesOf(data);
  const changed = [...new Set([...files.keys(), ...after.keys()])]
    .filter((name) => files.get(name) !== after.get(name))
    .sort();
  for (const name of changed)
    expect(name).toMatch(
      /^jellyport-1\.(db|db-wal|db-shm|lock)$|^backups\/jellyport-1\.[\dTZ-]+\.db$/,
    );
  expect(changed.some((name) => name.startsWith('jellyport-1.db'))).toBe(true);
  expect(changed.some((name) => name.startsWith('backups/'))).toBe(true);
  expect(t.person('new_sail')).toMatchObject({ qualifies: true, plan: 'sloop' });
  expect(t.person('marlowe').qualifies).toBe(false);

  // An ordinary start on the same folder has much to do, so all this was not quiet by itself. Marlowe
  // joins those who are held, and nobody of them is turned off (F3).
  app.observeOnly = false;
  await t.joined.start();
  t.forget();
  await t.signIn();
  await s.pass(5);
  await t.until(() => all().filter(({ state }) => state === 'done').length > 3, 12_000);
  expect(s.wrote()).toEqual(
    expect.arrayContaining([
      'jellyfin set_policy pepper_moth',
      'jellyfin make_account slow_oar',
      'jellyfin make_account new_sail',
    ]),
  );
  // And it does tidy up the shared folder.
  await t.until(() => {
    const left = filesOf(snapshots);
    return leftovers.filter((name) => name.startsWith('read-')).every((name) => !left.has(name));
  }, 12_000);
}, 120_000);
