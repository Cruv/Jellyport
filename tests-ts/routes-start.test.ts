// The start and the stop of the whole app, its clock, and what is joined to what (task 3.2).
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Discord, RunAutomation, SavedState, Work } from '../server/contracts.js';
import { openRecords } from '../server/db/index.js';
import { backupClients, createApp, startClock, watched, type AppOptions } from '../server/main.js';
import type { PlainText, Secret, ServerId } from '../server/http/answers.js';
import { refuse } from '../server/refuse.js';
import { MINUTE, startRoutes, uuid, type Routes, type RoutesOptions } from './fixtures/routes.js';

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const undo of cleanups.splice(0).reverse()) await undo();
});
const folder = (): string => {
  const made = mkdtempSync(join(tmpdir(), 'jellyport-start-'));
  cleanups.push(() => rmSync(made, { recursive: true, force: true }));
  return made;
};
/** The app in the world, signed in, and closed after the test. */
async function app(options: RoutesOptions = {}): Promise<Routes> {
  const t = await startRoutes(options);
  cleanups.push(() => t.close());
  await t.signIn();
  await t.open();
  return t;
}
const make = (t: Routes, name: string, slots: readonly number[] = [1]) =>
  t.tap('POST /api/people/:id/make-accounts', name, {
    accounts: slots.map((slot) => ({ slot, typed_name: null })),
  });

describe('the start', () => {
  const code = async (options: AppOptions) => {
    try {
      const made = await createApp({ log: () => {}, ...options });
      await made.close();
      return 'started';
    } catch (error) {
      return (error as { code?: string }).code;
    }
  };

  it('refuses without a data folder, and with a host that is none, before it opens anything', async () => {
    vi.stubEnv('JELLYPORT_DATA_DIR', undefined);
    cleanups.push(() => vi.unstubAllEnvs());
    expect(await code({ demo: true })).toBe('data_dir_missing');
    expect(await code({ demo: false })).toBe('data_dir_missing');
    expect(await code({ demo: false, dataDir: ' ' })).toBe('data_dir_missing');
    const dataDir = join(folder(), 'data');
    expect(await code({ demo: true, dataDir, allowedHosts: ['http://jellyport.test/'] })).toBe(
      'allowed_hosts_invalid',
    );
    expect(existsSync(dataDir)).toBe(false);
  });

  const FLAGS = ['JELLYPORT_DEMO', 'JELLYPORT_OBSERVE_ONLY', 'JELLYPORT_SECURE_COOKIE'] as const;
  describe.each(FLAGS)('reads %s', (name) => {
    /** Starts with this value, and says what the log and the cookie show of it. */
    const started = async (value: string | undefined) => {
      for (const one of FLAGS) vi.stubEnv(one, undefined);
      vi.stubEnv(name, value);
      cleanups.push(() => vi.unstubAllEnvs());
      const dataDir = folder();
      // Until it is paired the cookie is one of the setup, which runs over plain HTTP.
      if (name === 'JELLYPORT_SECURE_COOKIE') {
        const records = await openRecords({ data_dir: dataDir, observe_only: false });
        records.change((change) => {
          change.saveSetting('signin', { state: 'configured' });
          change.saveSetting('jellyfin', {
            state: 'connected',
            url: 'http://127.0.0.1:1' as PlainText,
            key: 'invented' as Secret,
            server_id: 'a'.repeat(32) as ServerId<'jellyfin'>,
            key_name: null,
            public_url: null,
            template_id: null,
          });
        });
        records.close();
      }
      const log: string[] = [];
      const made = await createApp({ dataDir, log: (line) => log.push(line) });
      try {
        const url = await made.listen({ host: '127.0.0.1', port: 0 });
        const answer = await fetch(url + '/api/session');
        const secure = answer.headers.getSetCookie().some((line) => /; *secure/i.test(line));
        return { log, secure };
      } finally {
        await made.close();
      }
    };

    it.each(['true', 'TRUE', ' True ', 'tRuE\n'])(
      'as on when it is %j, and says so',
      async (value) => {
        expect(await started(value)).toEqual({
          log: {
            JELLYPORT_DEMO: ['start demo'],
            JELLYPORT_OBSERVE_ONLY: ['start observe_only'],
            JELLYPORT_SECURE_COOKIE: [],
          }[name],
          secure: name === 'JELLYPORT_SECURE_COOKIE',
        });
      },
    );
    it.each([undefined, '', '  ', 'false', 'FALSE', ' False '])(
      'as off when it is %j',
      async (value) => {
        expect(await started(value)).toEqual({ log: [], secure: false });
      },
    );
    it.each(['1', '0', 'yes', 'no', 'on', 'ture', 'true;', '"true"', 'true false'])(
      'and refuses %j before it opens anything',
      async (value) => {
        vi.stubEnv(name, value);
        cleanups.push(() => vi.unstubAllEnvs());
        const dataDir = join(folder(), 'data');
        expect(await code({ dataDir })).toBe('flag_invalid');
        expect(existsSync(dataDir)).toBe(false);
      },
    );
  });

  it('never opens the folder of the real thing for a demo, nor that of a demo for real', async () => {
    const all = (path: string) =>
      readdirSync(path, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => join(entry.parentPath, entry.name))
        .sort()
        .map((file) => [file, readFileSync(file, 'latin1')]);
    const real = folder();
    (await openRecords({ data_dir: real, observe_only: false })).close();
    const before = all(real);
    expect(await code({ demo: true, dataDir: real })).toBe('demo_folder_refused');
    expect(all(real)).toEqual(before);
    const demo = folder();
    expect(await code({ demo: true, dataDir: demo })).toBe('started');
    const pretend = all(demo);
    // A folder never changes sides. Refused before anything is opened, so nobody is looked up.
    for (const observeOnly of [false, true])
      expect(await code({ demo: false, observeOnly, dataDir: demo })).toBe('demo_data_found');
    expect(all(demo)).toEqual(pretend);
    expect(await code({ demo: true, dataDir: demo })).toBe('started');
  });

  it('runs a demo that can be signed in to, read and started again, and reaches nobody', async () => {
    // Every way out of this process ends here, but for our own address.
    const { fetch: real } = globalThis;
    const outside: string[] = [];
    vi.stubGlobal('fetch', async (...given: Parameters<typeof fetch>) => {
      const address = String(given[0] instanceof Request ? given[0].url : given[0]);
      if (new URL(address).hostname === '127.0.0.1') return real(...given);
      outside.push(address);
      throw new Error('Nothing goes out.');
    });
    cleanups.push(() => vi.unstubAllGlobals());
    const dataDir = folder();
    for (let round = 0; round < 2; round++) {
      const demo = await createApp({ demo: true, dataDir, secureCookie: false, allowedHosts: [] });
      try {
        const url = await demo.listen({ host: '127.0.0.1', port: 0 });
        const first = await fetch(url + '/api/session');
        const { token } = (await first.json()) as { token: string };
        let cookie = first.headers.getSetCookie()[0]!.split(';')[0]!;
        const login = await fetch(url + '/api/login', {
          method: 'POST',
          headers: { cookie, 'x-csrf-token': token, 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'admin', password: 'demo-jellyport' }),
        });
        expect(login.status).toBe(200);
        cookie = login.headers
          .getSetCookie()
          .map((line) => line.split(';')[0])
          .join('; ');
        const get = (path: string) => fetch(url + path, { headers: { cookie } });
        const settings = (await (await get('/api/settings')).json()) as Record<string, never>;
        expect(settings).toMatchObject({
          jellyfin: { status: { connected: true } },
          emby: { status: { connected: true } },
        });
        const matches = await (await get('/api/matches')).text();
        expect(matches).toContain('juniper');
        // A demo never asks for a backup or an import.
        const { token: change } = (await (await get('/api/session')).json()) as { token: string };
        for (const file of ['jellyfin', 'emby_history']) {
          const run = await fetch(url + '/api/backups/run', {
            method: 'POST',
            headers: { cookie, 'x-csrf-token': change, 'content-type': 'application/json' },
            body: JSON.stringify({ file }),
          });
          expect([file, run.status >= 400]).toEqual([file, true]);
          expect(Object.keys((await run.json()) as object).sort()).toEqual(['code', 'facts']);
        }
      } finally {
        await demo.close();
      }
    }
    expect(outside).toEqual([]);
  }, 30_000);

  it('serves the built interface, and nothing beside it', async () => {
    const staticDir = join(folder(), 'client');
    mkdirSync(staticDir);
    writeFileSync(join(staticDir, 'index.html'), '<title>Jellyport</title>');
    writeFileSync(join(staticDir, 'app.js'), 'export {};');
    writeFileSync(join(staticDir, '..', 'private.txt'), 'private');
    const t = await app({ app: { staticDir } });
    const page = await t.send('GET', '/');
    expect([page.status, page.text]).toEqual([200, '<title>Jellyport</title>']);
    expect((await t.send('GET', '/app.js')).text).toBe('export {};');
    for (const path of ['/private.txt', '/..%2fprivate.txt', '/%2e%2e/private.txt', '/none.js']) {
      const { status, text } = await t.send('GET', path);
      expect([path, status >= 400, text.includes('private')]).toEqual([path, true, false]);
    }
  });

  it('tells the commit it was built from to somebody signed in, and to nobody else', async () => {
    const revision = 'a1b2c3d4e5'.repeat(4);
    /** What a visitor and the owner are told by an app that was built from this. */
    const told = async (buildRevision: string | null | undefined) => {
      const t = await startRoutes({ app: { buildRevision } });
      try {
        const session = async (headers: Record<string, string> = {}) =>
          ((await t.send('GET', '/api/session', { headers })).body as { build_revision: unknown })
            .build_revision;
        const visitor = await session();
        await t.signIn();
        return { visitor, owner: await session(t.mine()) };
      } finally {
        await t.close();
      }
    };
    expect(await told(` ${revision}\n`)).toEqual({ visitor: null, owner: revision });
    // Whatever else a file holds is not told, and a start from the sources has no such file.
    for (const other of ['main', revision.slice(1), `${revision}0`, null, undefined])
      expect([other, await told(other)]).toEqual([other, { visitor: null, owner: null }]);
  }, 30_000);

  it('waits for no server: one that never answers holds up only its own', async () => {
    const t = await app();
    await t.joined.stop();
    const hold = t.world.inject({
      service: 'emby',
      call: 'accounts',
      times: 50,
      fault: { kind: 'hold' },
    });
    await t.joined.start();
    await t.signIn();
    // Jellyfin and Discord are read although Emby is silent.
    await t.until(() => {
      const { jellyfin, discord } = t.records().view().readings;
      return !!jellyfin && !!discord;
    });
    expect((await t.ask('GET /api/state')).status).toBe(200);
    hold.remove();
  }, 20_000);
});

describe('what is joined to what', () => {
  it('makes no second account once the files are too old, though the plain rule would', async () => {
    const t = await app({
      helper: true,
      prepare: (_change, world) => world.files.makeEmby(),
    });
    await t.everybody();
    for (const file of ['jellyfin', 'emby_history'] as const)
      await t.until(async () => {
        const status = (await t.ask('GET /api/settings')).body.backups.status[file];
        if (!status.last_good_at && !status.running) await t.ask('POST /api/backups/run', { file });
        return status.last_good_at !== null;
      }, 20_000);
    t.writes();
    const pairs = ['fenwick_2', 'fenwick_3'].map((name, n) => ({
      emby: t.account('emby', name).id,
      jellyfin: { slot: n + 2, typed_name: null },
    }));
    const hold = t.world.inject({
      service: 'jellyfin',
      call: 'set_marks',
      fault: { kind: 'hold' },
    });
    const move = await t.tap('POST /api/people/:id/move', 'fenwick', { pairs });
    expect(move.status).toBe(202);
    await hold.met;
    t.later(60 * 60 * MINUTE);
    hold.release();
    await t.until(() => ['stopped', 'waiting'].includes(t.work(move.body.id).state));
    const made = t.writes().filter(({ call }) => call === 'make_account');
    expect(made.map(({ target }) => target)).toEqual(['fenwick_2']);
  }, 40_000);

  it('asks automation after a complete reading, one at a time, and never when it only looks', async () => {
    let runs = 0;
    let inside = 0;
    let most = 0;
    const automation = (): RunAutomation => async () => {
      runs++;
      most = Math.max(most, ++inside);
      await new Promise((resolve) => setTimeout(resolve, 60));
      inside--;
    };
    const t = await app({ app: { automation } });
    await t.until(() => runs > 0);
    t.world.discord.gateway.update(t.world.discord.id('juniper'), []);
    t.world.discord.gateway.update(t.world.discord.id('cobalt'), []);
    const before = runs;
    await t.until(() => runs > before);
    expect(most).toBe(1);
    await t.close();
    cleanups.length = 0;
    const seen = runs;
    const looking = await app({ app: { automation, observeOnly: true } });
    await looking.ask('POST /api/refresh');
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(runs).toBe(seen);
  }, 20_000);

  it('goes on after an automation that failed, and logs no more than a code', async () => {
    let runs = 0;
    const t = await app({
      app: {
        automation: () => async () => {
          runs++;
          throw new Error('juniper at http://192.0.2.1');
        },
      },
    });
    await t.until(() => t.log.includes('unexpected automation'));
    expect(t.log.join()).not.toMatch(/juniper|192/);
    expect(runs).toBeGreaterThan(0);
    expect((await t.ask('GET /api/state')).status).toBe(200);
  }, 20_000);

  it('says when another file is the newest, and not when only the times changed', () => {
    type Kept = { generations: { id: string }[]; at: number };
    let kept = null as Kept | null;
    const state: SavedState<Kept> = {
      load: () => kept,
      save: (value) => void (kept = value),
    };
    let told = 0;
    const seen = watched(state, () => told++);
    seen.save({ generations: [], at: 1 });
    expect(told).toBe(0);
    seen.save({ generations: [{ id: 'a' }], at: 2 });
    seen.save({ generations: [{ id: 'a' }], at: 3 });
    expect(told).toBe(1);
    seen.save({ generations: [{ id: 'b' }, { id: 'a' }], at: 4 });
    expect(told).toBe(2);
    expect(seen.load()).toMatchObject({ at: 4 });
  });

  it('never lets a client ask for a backup in an observe-only start', async () => {
    let asked = 0;
    const factory = (() => ({
      createJellyfinBackup: async () => void asked++,
    })) as unknown as Parameters<typeof backupClients>[0];
    const client = (observe_only: boolean) =>
      backupClients(factory, observe_only)('http://127.0.0.1:1/', 'key', 'jellyfin');
    await expect(client(true).createJellyfinBackup!()).rejects.toThrow();
    expect(asked).toBe(0);
    await client(false).createJellyfinBackup!();
    expect(asked).toBe(1);
  });

  it('calls the engine once an hour, and when the wait of a last copy is over', () => {
    vi.useFakeTimers();
    let work: Work[] = [];
    let runs = 0;
    const stop = startClock({ view: () => ({ work }) as never }, () => runs++);
    vi.advanceTimersByTime(59 * MINUTE);
    expect(runs).toBe(0);
    vi.advanceTimersByTime(MINUTE);
    expect(runs).toBe(1);
    vi.advanceTimersByTime(60 * MINUTE);
    expect(runs).toBe(2);
    // An End Emby waits for its file for three days.
    const three_days = 72 * 60 * MINUTE;
    work = [
      {
        id: 1,
        kind: 'end_emby',
        state: 'waiting',
        waits_for: 'next_emby_file',
        finished_at: null,
        facts: {
          next_file: { turned_off_at: new Date(Date.now() - three_days + 90_000).toISOString() },
        },
      } as unknown as Work,
    ];
    runs = 0;
    vi.advanceTimersByTime(MINUTE);
    const early = runs;
    vi.advanceTimersByTime(2 * MINUTE);
    expect([early, runs > 0]).toEqual([0, true]);
    stop();
    const last = runs;
    vi.advanceTimersByTime(120 * MINUTE);
    expect(runs).toBe(last);
  });
});

describe('the stop', () => {
  it('ends what waits, writes down what was sent, and does nothing after', async () => {
    // The clients of the gate itself, with their real patience: only these it can cut off.
    const t = await app({ app: { clientFactory: undefined } });
    await t.everybody();
    t.writes();
    // An account is being made, a reading hangs, and somebody has just tapped.
    const made = t.world.inject({
      service: 'jellyfin',
      call: 'make_account',
      fault: { kind: 'hold' },
    });
    const work = (await make(t, 'pepper_moth', [1, 2])).body;
    await made.met;
    const reading = t.world.inject({ service: 'emby', call: 'accounts', fault: { kind: 'hold' } });
    const refresh = t.ask('POST /api/refresh').catch(() => 'cut');
    await reading.met;
    const begun = Date.now();
    await t.joined.stop();
    expect(Date.now() - begun).toBeLessThan(8_000);
    await refresh;
    expect(t.log).toEqual([]);
    const [step] = t.records().steps(work.id);
    expect(step).toMatchObject({
      action: 'make_account',
      state: expect.stringMatching(/unknown|sent/),
    });
    const saved = t.saved();
    const writes = t.world.writes.length;
    made.remove();
    reading.remove();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(t.saved()).toEqual(saved);
    expect(t.world.writes).toHaveLength(writes);
    // The next start looks what became of it, and makes it no second time.
    await t.joined.start();
    await t.ended(work.id);
    const calls = t.writes().filter(({ call }) => call === 'make_account');
    expect(calls.map(({ target }) => target)).toEqual(['pepper_moth', 'pepper_moth_2']);
  }, 40_000);

  it('refuses what is tapped while it stops, with a code', async () => {
    const t = await app();
    await t.ask('POST /api/refresh');
    const hold = t.world.inject({ service: 'jellyfin', call: 'me', fault: { kind: 'hold' } });
    t.later(10 * MINUTE);
    const tapped = t.ask('POST /api/people', { request_id: uuid(), name: 'grandpa_joe' });
    await hold.met;
    const stopped = t.joined.stop();
    hold.release();
    expect(await tapped).toMatchObject({ status: 409, body: { code: 'busy' } });
    await stopped;
    const names = t
      .records()
      .view()
      .people.map(({ name }) => name);
    expect(names).not.toContain('grandpa_joe');
  }, 20_000);

  it('closes the records after a while whatever else does not end, and closes once', async () => {
    const stuck = {
      apply: async () => ({ ok: true, value: undefined }),
      readMembers: async () => ({ state: 'partial', refusal: refuse('discord_offline') }),
      readMember: async () => ({ state: 'not_known', refusal: refuse('discord_offline') }),
      sendLogin: async () => ({ state: 'not_sent', refusal: refuse('discord_offline') }),
      sendEmbyOff: async () => ({ state: 'not_sent', refusal: refuse('discord_offline') }),
      lookUp: async () => ({ ok: false, refusal: refuse('discord_offline') }),
      onChange: () => {},
      close: () => new Promise<void>(() => {}),
    } as unknown as Discord;
    const log: string[] = [];
    const dataDir = folder();
    const made = await createApp({
      demo: true,
      dataDir,
      makeDiscord: () => stuck,
      log: (line) => log.push(line),
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const closed = made.close();
    expect(made.close()).toBe(closed);
    await vi.advanceTimersByTimeAsync(24_900);
    expect(log).toEqual(['start demo']);
    await vi.advanceTimersByTimeAsync(200);
    await closed;
    expect(log).toEqual(['start demo', 'stop limit discord']);
    expect(readdirSync(dataDir).filter((name) => name.endsWith('-wal'))).toEqual([]);
  }, 20_000);
});
