// An observe-only start with everything there to write for (task 3.4, decision J): all services
// connected, both switches on, work in every state, people who are owed accounts and people who lost
// their plan. It looks, through two new connections to Discord and past both nightly times, and
// changes nothing outside. `/snapshots` is not outside in this sense: the design lets the requests to
// read the Emby backup go on, so that the helper is tried out too.
import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { Work } from '../../server/contracts.js';
import { materializeOldVolume } from '../fixtures/old-volume/index.js';
import { MINUTE, startScenario, uuid, type Scenario } from './scenario.js';

let s: Scenario;
afterEach(async () => {
  await s.close();
});

/** Every file of the data folder with what is in it. */
function filesOf(folder: string): Map<string, string> {
  const names = readdirSync(folder, { recursive: true }) as string[];
  return new Map(
    names
      .filter((name) => statSync(join(folder, name)).isFile())
      .map((name) => [
        name,
        createHash('sha256')
          .update(readFileSync(join(folder, name)))
          .digest('hex'),
      ]),
  );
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
  await t.joined.stop();
  answer.remove();
  proof.remove();
  // An ordinary end leaves nothing running. A killed container does.
  const running = t.make({
    kind: 'turn_off',
    asked: { accounts: s.ids('emby', 'blank_page'), because: 'owner' },
    person_id: t.person('blank_page').id,
    by: 'owner',
    request_id: uuid(),
  });
  const to = { state: 'running', waits_for: null, code: null, finished_at: null } as const;
  t.records().change((change) => change.moveWork(running.id, to));
  const all = () => {
    const { work } = t.records().view();
    return work.map((one) => ({ ...one, steps: t.records().steps(one.id) }));
  };
  const before = all();
  expect(new Set(before.map(({ state }) => state))).toEqual(new Set(STATES));
  expect(before.map(({ waits_for }) => waits_for)).toEqual(
    expect.arrayContaining(['jellyfin', 'next_emby_file']),
  );
  // Somebody new pays meanwhile, and Marlowe is seen without a plan for the second time.
  await s.member('new_sail', 'sloop');
  // The files of the old app lie beside ours, as after a swap.
  const old = mkdtempSync(join(tmpdir(), 'jellyport-old-'));
  materializeOldVolume('full', old);
  cpSync(old, data, { recursive: true, errorOnExist: true, force: false });
  rmSync(old, { recursive: true });
  const files = filesOf(data);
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
    await t.until(() => {
      const now = night();
      return (now?.last_scheduled_date ?? '') > last && !now?.active;
    }, 20_000);
  }
  s.minute();
  await s.pass(5);
  // The owner is told so before anything is saved.
  for (const [route, name, body] of [
    ['POST /api/people/:id/make-accounts', 'new_sail', { accounts }],
    ['POST /api/people/:id/turn-off', 'fenwick', { accounts: s.ids('jellyfin', 'fenwick') }],
  ] as const) {
    const refused = await t.tap(route, name, body);
    expect(refused).toMatchObject({ status: 403, body: { code: 'observe_only' } });
  }
  const run = await s.ask('POST /api/backups/run', { file: 'jellyfin' });
  expect(run).toMatchObject({ status: 403, body: { code: 'observe_only' } });

  expect(world.takeWrites().filter(({ session }) => !session)).toEqual([]);
  expect(gateway.messages).toHaveLength(messages);
  expect(world.files.changes()).toEqual([]);
  // No work was begun, ended or added, and no step of it.
  expect(all()).toEqual(before);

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
      'emby set_policy blank_page',
    ]),
  );
}, 120_000);
