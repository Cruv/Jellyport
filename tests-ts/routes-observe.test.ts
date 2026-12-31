// An observe-only start with everything there to write for: whatever `main.ts` joins must be told
// (task 3.2, decision J).
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { NewWork, Records } from '../server/contracts.js';
import type { MediaClient } from '../server/media.js';
import type { MediaGateOptions } from '../server/media-gate.js';
import { ObserveOnlyError } from '../server/observe.js';
import { MINUTE, startRoutes, uuid, type Routes } from './fixtures/routes.js';

/** What each gate was told. Behind the engine and the routes it is a second lock that nobody tries. */
const gates = vi.hoisted((): MediaGateOptions[] => []);
vi.mock(import('../server/media-gate.js'), async (load) => {
  const real = await load();
  return {
    ...real,
    createMediaGate: (options) => {
      gates.push(options);
      return real.createMediaGate(options);
    },
  };
});

/** The records as the app itself opened them, for the last lock: creating work refuses by itself. */
const opened = vi.hoisted((): Records[] => []);
vi.mock(import('../server/db/index.js'), async (load) => {
  const real = await load();
  return {
    ...real,
    openRecords: async (options) => {
      const records = await real.openRecords(options);
      opened.push(records);
      return records;
    },
  };
});

let t: Routes;
afterEach(async () => {
  vi.unstubAllEnvs();
  await t.close();
});

it('writes nothing outside, though work waits, Discord connects anew and a night is due', async () => {
  vi.stubEnv('TZ', 'Etc/UTC');
  const clients: MediaClient[] = [];
  const app: { observeOnly?: boolean; clientFactory?: Routes['world']['clientFactory'] } = {};
  t = await startRoutes({
    helper: true,
    app,
    prepare: (_change, world) => {
      world.files.makeEmby();
      app.clientFactory = (...given) => {
        const client = world.clientFactory(...given);
        clients.push(client);
        return client;
      };
    },
  });
  await t.signIn();
  await t.open();
  await t.everybody();

  const status = async () => (await t.ask('GET /api/settings')).body.backups.status;
  await t.until(async () => (await status()).helper, 20_000);

  // Work that would begin as soon as Jellyfin can be read again.
  const blind = t.world.inject({
    service: 'jellyfin',
    call: 'accounts',
    times: 99,
    fault: { kind: 'status', status: 503 },
  });
  const made = await t.tap('POST /api/people/:id/make-accounts', 'pepper_moth', {
    accounts: [{ slot: 1, typed_name: null }],
  });
  const { id } = made.body;
  await t.until(() => t.work(id).state === 'waiting' && t.work(id).waits_for === 'jellyfin');
  await t.joined.stop();
  blind.remove();

  // Both files are due since a minute ago.
  const since = new Date(Date.now() - MINUTE);
  const at = { hour: since.getUTCHours(), minute: since.getUTCMinutes() };
  const backups = t.records().setting('backups');
  t.records().change((change) =>
    change.saveSetting('backups', { ...backups, jellyfin: at, emby_history: at }),
  );
  // What an earlier start left behind in the shared folder: an ordinary one removes it.
  const left = [`read-${uuid()}-left`, `read-jellyfin-${uuid()}-left`].map((name) =>
    join(t.world.folders.snapshots, name),
  );
  for (const folder of left) {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'copy.db'), 'invented');
  }

  t.world.takeWrites();
  clients.length = 0;
  gates.length = 0;
  opened.length = 0;
  const before = { work: t.work(id), steps: t.records().steps(id) };
  const begun = new Date().toISOString();
  app.observeOnly = true;
  await t.joined.start();
  await t.signIn();
  await t.ask('POST /api/refresh');
  // All of it has had its turn: Discord was read over the new connection, and both nights ran.
  await t.until(() => {
    const { discord } = t.records().view().readings;
    return discord?.code === null && (discord.finished_at ?? '') > begun;
  }, 12_000);
  const night = (file: 'jellyfin_backup' | 'emby_history') =>
    t.records().savedState<{ last_scheduled_date?: string; active?: object }>(file).load();
  // A night is claimed before anything is asked for, and nothing is `active` yet right after that.
  const over = () =>
    (['jellyfin_backup', 'emby_history'] as const).every((file) => {
      const state = night(file);
      return state?.last_scheduled_date !== undefined && !state.active;
    });
  await t.until(async () => {
    if (!over()) return false;
    const { jellyfin, emby_history } = await status();
    return !jellyfin.running && !emby_history.running && over();
  }, 20_000);

  expect(t.world.takeWrites().filter(({ session }) => !session)).toEqual([]);
  expect({ work: t.work(id), steps: t.records().steps(id) }).toEqual(before);
  expect(left.map((folder) => existsSync(folder))).toEqual([true, true]);
  // No route and no engine comes as far as this either.
  expect(opened).toHaveLength(1);
  const work = {
    kind: 'make',
    asked: { accounts: [{ slot: 1, typed_name: null }] },
    person_id: t.person('marlowe').id,
    by: 'owner',
    request_id: uuid(),
  } as NewWork;
  const all = t.records().view().work;
  expect(opened[0]!.change((change) => change.createWork(work))).toEqual({ how: 'observe_only' });
  expect(t.records().view().work).toEqual(all);
  // The two locks behind others: nobody comes as far, so each is looked at by itself.
  expect(gates.map(({ observe_only }) => observe_only)).toEqual([true]);
  const locked = clients.filter((client) => Object.hasOwn(client, 'createJellyfinBackup'));
  expect(locked.length).toBeGreaterThan(0);
  for (const client of locked)
    await expect(client.createJellyfinBackup()).rejects.toThrow(ObserveOnlyError);
}, 60_000);
