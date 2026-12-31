// What `main.ts` joins and nothing else would miss: the clocks, what follows a reading and a new
// file, the shared lock of the two files, and what the stop waits for (task 3.2). Each test sees it
// from outside, over HTTP, in the records or on the pretend servers.
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NewWork } from '../server/contracts.js';
import type { Secret } from '../server/http/answers.js';
import { SettingsService } from '../server/settings-service.js';
import { transfer } from '../server/transfer.js';
import { MINUTE, startRoutes, uuid, type Routes, type RoutesOptions } from './fixtures/routes.js';

/** Which files are in use, as each of the two classes is told by the app. */
const told = vi.hoisted(() => ({}) as Record<'emby' | 'jellyfin', () => ReadonlySet<string>>);
vi.mock(import('../server/source-snapshots.js'), async (load) => {
  const real = await load();
  class SourceSnapshots extends real.SourceSnapshots {
    constructor(...given: ConstructorParameters<typeof real.SourceSnapshots>) {
      super(...given);
      told.emby = () => given[0].in_use();
    }
  }
  return { ...real, SourceSnapshots };
});
vi.mock(import('../server/destination-catalogs.js'), async (load) => {
  const real = await load();
  class DestinationCatalogs extends real.DestinationCatalogs {
    constructor(...given: ConstructorParameters<typeof real.DestinationCatalogs>) {
      super(...given);
      told.jellyfin = () => given[0].in_use();
    }
  }
  return { ...real, DestinationCatalogs };
});

let t: Routes;
afterEach(async () => {
  vi.restoreAllMocks();
  await t.close();
});
/** Signed in, and every account answered. */
async function start(options: RoutesOptions = {}): Promise<void> {
  t = await startRoutes(options);
  await t.signIn();
  await t.open();
  await t.everybody();
}
const withFiles: RoutesOptions = {
  helper: true,
  prepare: (_change, world) => world.files.makeEmby({ at: new Date(Date.now() - 60 * MINUTE) }),
};
type File = 'jellyfin' | 'emby_history';
const status = async () => (await t.ask('GET /api/settings')).body.backups.status;
/** Until a file made after this time was read, asked for whenever nothing else is being read. */
const read = async (file: File, after = 0) => {
  await t.until(async () => {
    const { last_good_at, running } = (await status())[file];
    if (Date.parse(last_good_at ?? '') > after) return true;
    if (!running) await t.ask('POST /api/backups/run', { file });
    return false;
  }, 20_000);
};
/** Work that somebody saved beside the app, so that nothing tells the engine of it. */
const unheardOf = (name: string) =>
  t.make({
    kind: 'make',
    asked: { accounts: [{ slot: 1, typed_name: null }] },
    person_id: t.person(name).id,
    by: 'owner',
    request_id: uuid(),
  } as NewWork).id;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/**
 * Until the start is over: Discord is read once more five seconds after it is there, and each
 * reading calls the engine.
 */
const quiet = () => pause(6_000);

/**
 * Every timer of the app itself that runs again and again, from now on. `refused`: a function of the
 * app that gets none, and fails.
 */
function clocks(refused?: string) {
  const mine: { readonly run: () => void; readonly ms: number; readonly timer: unknown }[] = [];
  const ended = new Set<unknown>();
  const { setInterval: begin, clearInterval: end } = globalThis;
  vi.spyOn(globalThis, 'setInterval').mockImplementation(((run: () => void, ms: number) => {
    // The libraries have timers of their own, and so has the test world.
    const [, caller = ''] = new Error()
      .stack!.split('\n')
      .slice(1)
      .filter((frame) => !/vitest|tinyspy/.test(frame));
    if (refused && caller.includes(refused)) throw new Error(`No clock for ${refused}.`);
    const timer = begin(run, ms);
    if (/\/server\/[\w-]+\.ts/.test(caller)) mine.push({ run, ms, timer });
    return timer;
  }) as typeof setInterval);
  vi.spyOn(globalThis, 'clearInterval').mockImplementation((timer) => {
    ended.add(timer);
    end(timer);
  });
  return {
    /** As if so much time had passed on all that have this step. */
    tick: (ms: number) => mine.filter((one) => one.ms === ms).forEach(({ run }) => run()),
    steps: () => mine.map(({ ms }) => ms).sort((a, b) => a - b),
    running: () => mine.filter(({ timer }) => !ended.has(timer)).map(({ ms }) => ms),
  };
}

describe('by itself', () => {
  it('the clock calls the engine, and the own copy is made', async () => {
    const clock = clocks();
    await start();
    await quiet();
    const id = unheardOf('pepper_moth');
    clock.tick(MINUTE);
    await pause(200);
    // Not an hour yet, so nobody looked.
    expect(t.work(id).state).toBe('waiting');
    expect(t.records().steps(id)).toEqual([]);
    const copies = join(t.world.folders.data, 'backups');
    expect(readdirSync(copies).filter((name) => name.endsWith('.db'))).toHaveLength(1);
    t.later(61 * MINUTE);
    clock.tick(MINUTE);
    expect(await t.ended(id)).toMatchObject({ state: 'done' });
    expect((await status()).own_copy).toMatchObject({ good: true });
  }, 30_000);

  it('the engine is called after a reading that nobody asked for', async () => {
    await start();
    await quiet();
    const id = unheardOf('pepper_moth');
    await pause(300);
    expect(t.records().steps(id)).toEqual([]);
    t.world.discord.gateway.update(t.world.discord.id('cobalt'), []);
    await t.until(() => t.work(id).finished_at !== null, 12_000);
    expect(t.work(id).state).toBe('done');
  }, 40_000);

  it('the engine is called after a new file, so that a last copy goes on at once', async () => {
    await start(withFiles);
    await read('jellyfin');
    await read('emby_history');
    const pair = {
      emby: t.account('emby', 'juniper').id,
      jellyfin: t.account('jellyfin', 'juniper').id,
    };
    const copied = await t.onceOffered('POST /api/people/:id/move', 'juniper', { pairs: [pair] });
    expect(await t.ended(copied.body.id)).toMatchObject({ state: 'done' });
    const ends = await t.onceOffered('POST /api/people/:id/end-emby', 'juniper', { pairs: [pair] });
    await t.until(() => t.work(ends.body.id).waits_for === 'next_emby_file');
    // As if Emby had gone off twenty minutes ago, because a file is read only once it is six old.
    // The account itself does not say when any more, once it was seen on and off again.
    for (const off of [false, true]) {
      t.world.emby.state.get('juniper').policy.IsDisabled = off;
      await t.ask('POST /api/refresh');
    }
    const { next_file } = t.work(ends.body.id).facts;
    const turned_off_at = new Date(Date.now() - 20 * MINUTE).toISOString();
    t.records().change((change) =>
      change.saveWorkFacts(ends.body.id, { next_file: { ...next_file!, turned_off_at } }),
    );
    // From here on only the file can tell the engine.
    await quiet();
    const at = new Date(Date.now() - 7 * MINUTE);
    t.world.files.makeEmby({ at });
    await read('emby_history', at.getTime() - 1_000);
    expect(await t.ended(ends.body.id)).toMatchObject({ state: 'done' });
  }, 60_000);

  it('a copy that fails by a fault of our own is a code in the log of the app', async () => {
    await start(withFiles);
    await read('jellyfin');
    await read('emby_history');
    vi.spyOn(transfer, 'copy').mockRejectedValueOnce(new Error('juniper at http://192.0.2.1'));
    const pairs = [
      { emby: t.account('emby', 'juniper').id, jellyfin: t.account('jellyfin', 'juniper').id },
    ];
    const { id } = (await t.onceOffered('POST /api/people/:id/move', 'juniper', { pairs })).body;
    await t.until(() => t.log.length > 0);
    expect(t.log).toEqual([`unexpected work/copy ${id} Error`]);
  }, 40_000);

  it('the engine goes on with the work of before, without a reading or the clock', async () => {
    await start({ timeoutMs: 30_000 });
    await t.joined.stop();
    const { id: account, person_id } = t.account('jellyfin', 'juniper');
    const { id } = t.make({
      kind: 'turn_off',
      asked: { accounts: [account], because: 'owner' },
      person_id: person_id!,
      by: 'owner',
      request_id: uuid(),
    } as NewWork);
    // Every reading of a server waits, Discord is off, and the clock has not come to its first minute.
    const discord = t.records().setting('discord');
    t.records().change((change) => change.saveSetting('discord', { ...discord, on: false }));
    const readings = (['emby', 'jellyfin'] as const).map((service) =>
      t.world.inject({ service, call: 'accounts', times: 99, fault: { kind: 'hold' } }),
    );
    await t.joined.start();
    await Promise.all(readings.map(({ met }) => met));
    expect(await t.ended(id)).toMatchObject({ state: 'done' });
    readings.forEach((each) => each.remove());
  }, 30_000);

  it('folders are paired at the start', async () => {
    t = await startRoutes({ prepare: (change) => change.saveSetting('folders', []) });
    await t.open();
    await t.until(() => t.records().setting('folders').length > 0);
  });

  it('folders are paired once Jellyfin is, when Emby was there before', async () => {
    t = await startRoutes({ empty: true });
    await t.open();
    const { emby, jellyfin } = t.world;
    t.records().change((change) =>
      change.saveSetting('emby', {
        state: 'connected',
        url: emby.url,
        key: emby.key as Secret,
        server_id: emby.state.id as never,
      }),
    );
    await t.session();
    const { url, key, template_id } = jellyfin;
    expect((await t.ask('POST /api/setup/connect', { url, key })).status).toBe(200);
    await t.session();
    expect(t.records().setting('folders')).toEqual([]);
    const body = { template_id, public_url: null };
    expect((await t.ask('POST /api/setup/complete', body)).status).toBe(200);
    await t.until(() => t.records().setting('folders').length > 0);
  });
});

describe('the two files', () => {
  it('are read one at a time, whichever was asked for first', async () => {
    await start(withFiles);
    await t.until(async () => (await status()).helper, 20_000);
    expect((await t.ask('POST /api/backups/run', { file: 'emby_history' })).status).toBe(200);
    // The helper looks every two seconds, so this one is still on its way.
    expect((await status()).emby_history.running).toBe(true);
    expect(await t.refused('POST /api/backups/run', { file: 'jellyfin' })).toMatchObject({
      status: 409,
      code: 'busy',
    });
    expect(t.writes()).toEqual([]);
    await t.until(async () => !(await status()).emby_history.running, 20_000);
    expect((await t.ask('POST /api/backups/run', { file: 'jellyfin' })).status).toBe(200);
  }, 40_000);

  it('are kept while work uses them, however many come after', async () => {
    await start({ ...withFiles, timeoutMs: 50_000, repeats: true });
    await read('jellyfin');
    await read('emby_history');
    const hold = t.world.inject({
      service: 'jellyfin',
      call: 'set_marks',
      fault: { kind: 'hold' },
    });
    const pairs = [
      { emby: t.account('emby', 'juniper').id, jellyfin: t.account('jellyfin', 'juniper').id },
    ];
    const { id } = (await t.onceOffered('POST /api/people/:id/move', 'juniper', { pairs })).body;
    await hold.met;
    const used = t.work(id).facts.files!;
    const file = (name: string) => existsSync(join(t.world.folders.snapshots, name));
    const both = () => [file(`${used.history}.db.enc`), file(`jellyfin-${used.items}.db.enc`)];
    expect(both()).toEqual([true, true]);
    // The Emby file has two more holds, of half an hour and of a minute of real time, so that what
    // follows would not miss this one. That each class is told of both files is looked at directly.
    const uses = [used.history, used.items].sort();
    expect([...told.emby()].sort()).toEqual(uses);
    expect([...told.jellyfin()].sort()).toEqual(uses);
    // An opened copy is closed after a while without use. Only the work holds the file then.
    t.later(20 * MINUTE);
    await pause(5_000);
    t.later(-20 * MINUTE);
    for (const minutes of [50, 40, 30]) {
      const at = new Date(Date.now() - minutes * MINUTE);
      t.world.files.makeEmby({ at });
      await read('emby_history', at.getTime() - 1_000);
      const made = Date.parse((await status()).jellyfin.last_good_at!);
      await read('jellyfin', made);
    }
    expect(both()).toEqual([true, true]);
    hold.release();
    expect(await t.ended(id)).toMatchObject({ state: 'done' });
    expect([told.emby().size, told.jellyfin().size]).toEqual([0, 0]);
  }, 90_000);

  it('are each made at their own time', async () => {
    vi.stubEnv('TZ', 'Etc/UTC');
    await start({ helper: true });
    await t.until(async () => (await status()).helper, 20_000);
    const { seen, keep } = (await t.ask('GET /api/settings')).body.backups;
    // Neither time is now, so no file is made meanwhile.
    const at = (hours: number) => {
      const time = new Date(Date.now() + hours * 60 * MINUTE);
      return { hour: time.getUTCHours(), minute: time.getUTCMinutes() };
    };
    const times = { jellyfin: at(5), emby_history: at(9) };
    const saved = await t.ask('PUT /api/settings/backups', { seen, keep, ...times });
    expect(saved.status).toBe(200);
    const now = await status();
    const next = (file: File) => {
      const time = new Date(now[file].next_run_at!);
      return { hour: time.getUTCHours(), minute: time.getUTCMinutes() };
    };
    expect({ jellyfin: next('jellyfin'), emby_history: next('emby_history') }).toEqual(times);
  }, 40_000);
});

describe('the stop', () => {
  it('ends a start that failed half-way: nothing of it runs, asks or holds a file', async () => {
    t = await startRoutes({ helper: true });
    await t.joined.stop();
    // The very last thing a start does is its own clock.
    const clock = clocks('startClock');
    const asked = t.world.calls.length;
    await expect(t.joined.start()).rejects.toThrow('No clock for startClock.');
    expect(clock.running()).toEqual([]);
    // It had begun everything else. The shortest is of the stop, which ends as well.
    expect(clock.steps()).toEqual([200, 2_000, 2_000, MINUTE, 5 * MINUTE, 60 * MINUTE]);
    const left = readdirSync(t.world.folders.data).filter((name) => /-(wal|shm)$/.test(name));
    expect(left).toEqual([]);
    const calls = t.world.calls.length;
    expect(calls).toBeGreaterThan(asked);
    await quiet();
    expect(t.world.calls.slice(calls)).toEqual([]);
    expect(t.world.calls.filter(({ state }) => state === 'open')).toEqual([]);
    // And the same folder can be started again.
    vi.restoreAllMocks();
    await t.joined.start();
    await t.signIn();
  }, 60_000);

  it('asks the settings what they still do only once the web has ended', async () => {
    await start({ timeoutMs: 20_000 });
    const { jellyfin } = (await t.ask('GET /api/settings')).body;
    const settled = vi.spyOn(SettingsService.prototype, 'settled');
    const hold = t.world.inject({ service: 'jellyfin', call: 'info', fault: { kind: 'hold' } });
    const { url } = t.world.jellyfin;
    const public_url = 'https://other.example.test';
    const { seen, template_id } = jellyfin;
    const body = { seen, url, key: null, public_url, template_id };
    const saving = t.ask('PUT /api/settings/jellyfin', body);
    await hold.met;
    const stopped = t.joined.stop();
    await pause(500);
    // What this save begins afterwards would be missed by whoever had asked by now.
    expect(settled).not.toHaveBeenCalled();
    hold.release();
    expect((await saving).status).toBe(200);
    await stopped;
    expect(settled).toHaveBeenCalledTimes(1);
  }, 30_000);

  it('waits for the engine: an answer that comes meanwhile is written down', async () => {
    await start({ timeoutMs: 10_000 });
    const hold = t.world.inject({
      service: 'jellyfin',
      call: 'make_account',
      fault: { kind: 'hold' },
    });
    const accounts = [{ slot: 1, typed_name: null }];
    const made = await t.tap('POST /api/people/:id/make-accounts', 'pepper_moth', { accounts });
    await hold.met;
    const stopped = t.joined.stop();
    await pause(500);
    expect(t.records().steps(made.body.id)).toMatchObject([{ state: 'sent' }]);
    hold.release();
    await stopped;
    expect(t.records().steps(made.body.id)[0]).toMatchObject({ state: 'done' });
    expect(t.log).toEqual([]);
  }, 30_000);

  it('waits for the settings: what follows a save is saved too', async () => {
    t = await startRoutes({
      timeoutMs: 20_000,
      prepare: (change) => change.saveSetting('folders', []),
    });
    await t.open();
    await t.until(() => t.records().setting('folders').length > 0);
    t.records().change((change) => change.saveSetting('folders', []));
    await t.joined.stop();
    const hold = t.world.inject({ service: 'jellyfin', call: 'folders', fault: { kind: 'hold' } });
    await t.joined.start();
    await hold.met;
    // Nothing else is under way, so only this can hold up the stop.
    await quiet();
    const stopped = t.joined.stop();
    await pause(500);
    expect(t.records().setting('folders')).toEqual([]);
    hold.release();
    await stopped;
    expect(t.records().setting('folders').length).toBeGreaterThan(0);
  }, 30_000);

  it('ends every clock of the app', async () => {
    const clock = clocks();
    await start({ helper: true });
    // The clock of the engine, the own copy, the two files, and the readings.
    expect(clock.steps()).toEqual([2_000, 2_000, MINUTE, MINUTE, 5 * MINUTE, 60 * MINUTE]);
    expect(clock.running()).toHaveLength(6);
    await t.joined.stop();
    expect(clock.running()).toEqual([]);
  }, 30_000);

  it('cuts a request that is still being answered after five seconds', async () => {
    await start({ timeoutMs: 60_000, stopMs: 25_000 });
    const { emby } = (await t.ask('GET /api/settings')).body;
    const hold = t.world.inject({ service: 'emby', call: 'info', fault: { kind: 'hold' } });
    const body = { seen: emby.seen, url: t.world.emby.url, key: t.world.emby.key };
    const saving = t.ask('PUT /api/settings/emby', body).then(
      ({ status }) => status,
      () => 'cut',
    );
    await hold.met;
    const begun = performance.now();
    await t.joined.stop();
    const took = performance.now() - begun;
    expect(await saving).toBe('cut');
    expect(took).toBeGreaterThan(4_500);
    expect(took).toBeLessThan(8_000);
    hold.release();
    await pause(100);
  }, 60_000);
});
