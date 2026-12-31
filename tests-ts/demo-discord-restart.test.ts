/**
 * A demo with its people (3.3): how it starts, over a restart on its folder, and over a day in which
 * nobody touches it. The first day in it is that of `scripts/smoke.mjs`, whose browser is used here.
 */
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DemoServers, PRETEND_ROLES, pretendPeople } from '../server/demo.js';
import { bringBack, MORE_MEMBERS } from '../server/discord/demo.js';
import type { RecordsView } from '../server/contracts.js';
import { openRecords } from '../server/db/index.js';
import type { JellyfinBackupState } from '../server/destination-catalogs.js';
import type {
  MatchesAnswer,
  PersonAnswer,
  RouteAnswers,
  SettingsAnswer,
  StateAnswer as AnyState,
  Switch,
} from '../server/http/answers.js';
import { createApp, type AppOptions } from '../server/main.js';

vi.setConfig({ testTimeout: 120_000 });

type StateAnswer = Extract<AnyState, { unchanged: false }>;

const SMOKE = join(import.meta.dirname, '../scripts/smoke.mjs');
const { browser } = (await import(SMOKE)) as {
  browser(base: string): {
    send(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }>;
    // The answers are looked at as what the test expects them to be.
    ask<T>(method: string, path: string, body?: unknown): Promise<T>;
  };
};
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const undo of cleanups.splice(0).reverse()) await undo();
});
const folder = () => {
  const made = mkdtempSync(join(tmpdir(), 'jellyport-demo-'));
  cleanups.push(() => rmSync(made, { recursive: true, force: true }));
  mkdirSync(join(made, 'client'));
  writeFileSync(join(made, 'client/index.html'), '<script type="module" src="/app.js"></script>');
  writeFileSync(join(made, 'client/app.js'), 'export {};');
  return made;
};

/** A demo with its owner signed in, both servers and Discord read. */
async function demo(at: string, options: AppOptions = {}) {
  const app = await createApp({
    demo: true,
    dataDir: join(at, 'data'),
    staticDir: join(at, 'client'),
    secureCookie: false,
    allowedHosts: [],
    log: () => {},
    ...options,
  });
  let open = true;
  const close = async () => {
    if (open) await app.close();
    open = false;
  };
  cleanups.push(close);
  const began = new Date().toISOString();
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  const { ask, send } = browser(url);
  await ask('GET', '/api/session');
  await ask('POST', '/api/login', { name: 'admin', password: 'demo-jellyport' });
  const state = () => ask<StateAnswer>('GET', '/api/state');
  await ask('POST', '/api/refresh');
  await vi.waitFor(
    async () => {
      for (const { last_read_at } of Object.values((await state()).services))
        expect(last_read_at! >= began).toBe(true);
    },
    { timeout: 20_000, interval: 50 },
  );
  const page = async (name: string) => {
    const { id } = (await state()).people.find((one) => one.name === name && one.in_discord)!;
    return ask<PersonAnswer>('GET', `/api/people/${id}`);
  };
  return { ask, send, state, page, close, url };
}
type Demo = Awaited<ReturnType<typeof demo>>;

/** Everybody as the owner sees them, with what is asked, offered, done and remembered. */
async function everybody({ ask, state }: Demo) {
  const { people, needs } = await state();
  const pages = [];
  for (const { id } of people) pages.push(await ask<PersonAnswer>('GET', `/api/people/${id}`));
  // The nightly file of a demo is made anew at each start, and an offer to copy names its time.
  return JSON.parse(
    JSON.stringify({ people, needs, pages }, (key, value) =>
      key === 'history_at' ? 'TIME' : value,
    ),
  ) as { people: typeof people; needs: typeof needs; pages: typeof pages };
}

const history = ({ ask }: Demo) =>
  ask<RouteAnswers['GET /api/history']>('GET', '/api/history').then((answer) => answer.history);
/** Whose accounts are on and whose are off. */
const onAndOff = async ({ state }: Demo) =>
  (await state()).people.flatMap(({ accounts }) => accounts.map(({ id, is_on }) => [id, is_on]));

/** As the owner does it in Setup. The answer is that of the route. */
async function flip({ ask, send }: Demo, which: Switch, on: boolean) {
  const { switches } = await ask<SettingsAnswer>('GET', '/api/settings');
  return send('PUT', '/api/settings/switches', { seen: switches.seen, switch: which, on });
}
/** Every account in "Whose account?" gets its answer: what is proposed, and the rest not in Discord. */
async function answerEverything({ ask }: Demo) {
  const matches = () => ask<MatchesAnswer>('GET', '/api/matches');
  for (;;) {
    const { seen, same_name, guesses } = await matches();
    const links = (same_name.length ? same_name : guesses.slice(0, 1)).map(
      ({ account, person_id, slot }) => ({ account: account.id, person_id, slot }),
    );
    if (!links.length) break;
    await ask('POST', '/api/matches/accept', { seen, links });
  }
  const { seen, rest } = await matches();
  const accounts = rest.map(({ id }) => id);
  await ask('POST', '/api/matches/not-in-discord', { seen, accounts });
}
const NEWCOMERS = ['paper_crane', 'rope_ladder', 'salt_lamp', 'tin_whistle'];
const newcomers = async ({ state }: Demo) =>
  (await state()).people.map(({ name }) => name).filter((name) => NEWCOMERS.includes(name));
const heldNow = async ({ state }: Demo) =>
  (await state()).needs.filter(({ code }) => code === 'many_new').length > 0;

/** From here on the clock of the app goes with the real one, and can be moved on. */
const holdClock = () =>
  vi.useFakeTimers({
    toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    shouldAdvanceTime: true,
  });
/** The app reads by its clock every five minutes, and is given the time to end each reading. */
async function pass(hours: number) {
  for (let minutes = 0; minutes < hours * 60; minutes += 5)
    await vi.advanceTimersByTimeAsync(300_000);
}
/** A sign-in ends after some hours. The same owner with a new one. */
async function signInAgain(t: Demo): Promise<Demo> {
  const { ask, send } = browser(t.url);
  await ask('GET', '/api/session');
  await ask('POST', '/api/login', { name: 'admin', password: 'demo-jellyport' });
  return { ...t, ask, send, state: () => ask<StateAnswer>('GET', '/api/state') };
}

describe('a new demo', () => {
  it('starts as a real first day does, with both switches off', async () => {
    const t = await demo(folder());
    const { switches } = await t.ask<SettingsAnswer>('GET', '/api/settings');
    expect(switches).toMatchObject({
      make: { on_since: null, ever_on: false },
      turn_off: { on_since: null, ever_on: false },
      refused: { make: { code: 'matching_open' } },
    });
    const whose = (await t.state()).needs.filter(({ code }) => code === 'whose_account');
    expect(whose.length).toBeGreaterThan(0);
    expect(JSON.stringify(whose)).not.toContain('"making_paused":true');
    expect((await flip(t, 'make', true)).body.code).toBe('matching_open');
    expect((await history(t)).map(({ code }) => code)).not.toContain('switch_changed');
  });

  it('shows somebody who left the server while it was being set up, and whose account is on', async () => {
    const t = await demo(folder());
    expect(await history(t)).toEqual([
      expect.objectContaining({ code: 'person_left', facts: { name: 'gone_ashore' } }),
    ]);
    // His account is proposed under his name although he is no member any more.
    const { guesses } = await t.ask<MatchesAnswer>('GET', '/api/matches');
    expect(guesses.map(({ account }) => account.name)).toContain('gone_ashore');
    await answerEverything(t);
    const { person } = await t.page('gone_ashore');
    expect(person).toMatchObject({
      notices: [{ code: 'left_discord' }],
      accounts: [{ is_on: true }],
    });
  });

  it('holds a lost backup as the real app writes it for last night', async () => {
    const at = folder();
    await (await demo(at)).close();
    const records = await openRecords({ data_dir: join(at, 'data'), observe_only: false });
    cleanups.push(() => records.close());
    const lost = records.savedState<JellyfinBackupState>('jellyfin_backup').load()!;
    const { jellyfin } = records.connections();
    if (jellyfin.state !== 'connected') throw new Error('Not connected');
    const { url, key, server_id } = jellyfin;
    const { hour, minute } = records.setting('backups').jellyfin;
    const connection = createHash('sha256')
      .update(JSON.stringify([url, key]))
      .digest('hex');
    expect(lost).toMatchObject({
      last_code: 'result_unknown',
      last_outcome: 'interrupted',
      last_error: expect.stringContaining('could not be confirmed'),
      last_scheduled_date: expect.stringMatching(/^\d{4}-\d\d-\d\d$/),
      last_attempt_at: lost.backup_creation!.started_at,
      last_finished_at: lost.backup_creation!.deadline_at,
      last_made_at: null,
      backup_creation: { phase: 'uncertain', connection, binding: { server_id } },
    });
    expect(lost.by_hand).toBeUndefined();
    const night = new Date(lost.last_attempt_at!);
    expect(night.getUTCMinutes()).toBe(minute);
    if (!process.env.TZ) expect(night.getUTCHours()).toBe(hour);
    expect(Date.parse(lost.last_finished_at!)).toBeLessThan(Date.now());
    expect(Date.parse(lost.last_finished_at!)).toBeGreaterThan(Date.now() - 31 * 3_600_000);
  });
});

describe('the four who join a demo later', () => {
  it('do so once switch 1 is on and every account has its answer, also after a restart', async () => {
    const at = folder();
    let t = await demo(at);
    await answerEverything(t);
    await t.ask('POST', '/api/refresh');
    // As long as it is off nobody joins, and nothing has to be remembered of it.
    expect(await newcomers(t)).toEqual([]);
    expect((await flip(t, 'make', true)).status).toBe(200);
    await t.close();
    t = await demo(at);
    await vi.waitFor(async () => expect(await heldNow(t)).toBe(true), {
      timeout: 20_000,
      interval: 50,
    });
    expect(await newcomers(t)).toHaveLength(4);

    // Off again: they stay members, nothing is held any more, and the owner is asked about each.
    expect((await flip(t, 'make', false)).status).toBe(200);
    await t.ask('POST', '/api/refresh');
    expect(await newcomers(t)).toHaveLength(4);
    expect(await heldNow(t)).toBe(false);
    for (const name of NEWCOMERS)
      expect((await t.page(name)).needs.map(({ code }) => code)).toEqual(['accounts_owed']);
    const codes = (await history(t)).filter(({ code }) => code === 'switch_changed');
    expect(codes.map(({ facts }) => facts)).toEqual([
      { switch: 'make', on: false, because: 'owner' },
      { switch: 'make', on: true, because: 'owner' },
    ]);
  });

  it('do not when switch 1 was on for a moment only, but do once it is on again', async () => {
    const t = await demo(folder());
    await answerEverything(t);
    for (const on of [true, false]) expect((await flip(t, 'make', on)).status).toBe(200);
    await t.ask('POST', '/api/refresh');
    expect(await newcomers(t)).toEqual([]);

    expect((await flip(t, 'make', true)).status).toBe(200);
    await t.ask('POST', '/api/refresh');
    expect(await newcomers(t)).toHaveLength(4);
  });

  it('do not while an account has no answer any more, but do once it has one again', async () => {
    const t = await demo(folder());
    await answerEverything(t);
    const { person } = await t.page('marlowe');
    const { id: account } = person.accounts.find(({ server }) => server === 'jellyfin')!;
    expect((await flip(t, 'make', true)).status).toBe(200);
    await t.ask('POST', `/api/people/${person.id}/not-theirs`, { seen: person.seen, account });
    await t.ask('POST', '/api/refresh');
    expect(await newcomers(t)).toEqual([]);

    await answerEverything(t);
    await t.ask('POST', '/api/refresh');
    expect(await newcomers(t)).toHaveLength(4);
  });
});

describe('a demo that is left alone for more than a day', () => {
  /** Nothing was made, turned off or sent, and nobody was asked about but by the readings. */
  async function changedNothing(t: Demo, before: Awaited<ReturnType<typeof onAndOff>>) {
    expect(await onAndOff(t)).toEqual(before);
    const { pages } = await everybody(t);
    return pages.flatMap(({ work }) => work);
  }

  it.each<[string, readonly Switch[]]>([
    ['switch 1 on', ['make']],
    ['both switches on', ['make', 'turn_off']],
  ])('with %s, does nothing by itself but hold the four who join', async (_what, on) => {
    holdClock();
    let t = await demo(folder());
    await answerEverything(t);
    const before = await onAndOff(t);
    const began = (await history(t))[0]!.at;
    for (const which of on) expect((await flip(t, which, true)).status).toBe(200);
    await pass(27);
    t = await signInAgain(t);
    const lines = (await history(t)).filter(({ at }) => at > began);
    const both = NEWCOMERS.flatMap(() => ['person_joined', 'plan_changed']);
    expect(lines.map(({ code }) => code).sort()).toEqual(
      [...both, ...on.map(() => 'switch_changed')].sort(),
    );
    const work = await changedNothing(t, before);
    expect(work.map(({ kind, by, state }) => [kind, by, state])).toEqual(
      NEWCOMERS.map(() => ['make', 'automatic', 'held']),
    );
    expect(await heldNow(t)).toBe(true);
  });

  it('turns nobody off either when switch 2 comes on at the very start', async () => {
    holdClock();
    let t = await demo(folder());
    const before = await onAndOff(t);
    expect((await flip(t, 'turn_off', true)).status).toBe(200);
    await pass(27);
    t = await signInAgain(t);
    const { last_read_at } = (await t.state()).services.discord;
    expect(Date.now() - Date.parse(last_read_at!)).toBeLessThan(600_000); // It read all the time.
    expect(await changedNothing(t, before)).toEqual([]);
  });
});

describe('a demo', () => {
  it('has the people, roles and plans of the pretend world, read by the real readings', async () => {
    const { state } = await demo(folder());
    const { people } = await state();
    const inside = [...pretendPeople(40), ...MORE_MEMBERS].filter(({ in_server }) => in_server);
    const shown = new Map(people.filter((one) => one.in_discord).map((one) => [one.name, one]));
    for (const { username, roles } of inside) {
      const plans = (['galleon', 'brigantine', 'sloop'] as const).filter((r) => roles.includes(r));
      // The app does not choose between the roles of two plans, so they give nothing.
      const qualifies = plans.length === 1 && roles.includes('verified') && roles.includes('tos');
      const one = shown.get(username);
      // Somebody with neither plan nor account does not have to be shown.
      if (!one) expect([username, plans]).toEqual([username, []]);
      else expect([username, one.qualifies]).toEqual([username, qualifies]);
      if (one && qualifies) expect(one.plan).toBe(PRETEND_ROLES[plans[0]!]);
    }
  });

  it('shows the same people after a restart, and keeps what was done', async () => {
    const at = folder();
    const first = await demo(at);
    const child = spawn(process.execPath, [SMOKE, first.url], { stdio: 'ignore' });
    cleanups.push(() => child.kill('SIGKILL'));
    expect(await new Promise((resolve) => child.on('close', resolve))).toBe(0);
    const { ask } = browser(first.url);
    await ask('GET', '/api/session');
    await ask('POST', '/api/login', { name: 'admin', password: 'demo-jellyport' });
    await ask('POST', '/api/refresh');
    const before = await everybody({ ...first, ask, state: () => ask('GET', '/api/state') });
    const accounts = before.people.flatMap((one) => one.accounts);
    expect(accounts.some((one) => one.server === 'jellyfin' && !one.is_on)).toBe(true);
    await first.close();
    const files = readdirSync(join(at, 'data')).sort();
    for (let round = 0; round < 2; round++) {
      const again = await demo(at);
      expect(await everybody(again)).toEqual(before);
      await again.close();
      expect(readdirSync(join(at, 'data')).sort()).toEqual(files);
    }

    // Nor does switch 2 turn anybody off after all that the owner did on that day.
    holdClock();
    const last = await demo(at);
    const on = await onAndOff(last);
    const work = (await everybody(last)).pages.flatMap((page) => page.work);
    expect((await flip(last, 'turn_off', true)).status).toBe(200);
    await pass(2);
    expect(await onAndOff(last)).toEqual(on);
    expect((await everybody(last)).pages.flatMap((page) => page.work)).toEqual(work);
  });

  it('finishes a last copy after a restart that it was waiting through', async () => {
    const at = folder();
    const first = await demo(at);
    const tap = async (t: Demo, action: string, body: object) => {
      const { person } = await t.page('juniper');
      const request = { seen: person.seen, request_id: randomUUID(), ...body };
      return t.ask<{ id: number }>('POST', `/api/people/${person.id}/${action}`, request);
    };
    const work = async (t: Demo, id: number, state: string) =>
      vi.waitFor(
        async () => {
          const found = (await t.page('juniper')).work.find((one) => one.id === id);
          expect(found?.state).toBe(state);
        },
        { timeout: 20_000, interval: 50 },
      );
    const { seen, same_name } = await first.ask<{
      seen: string;
      same_name: { account: { id: number; name: string }; person_id: number; slot: number }[];
    }>('GET', '/api/matches');
    const links = same_name
      .filter(({ account }) => account.name === 'juniper')
      .map(({ account, person_id, slot }) => ({ account: account.id, person_id, slot }));
    expect(links).toHaveLength(2);
    await first.ask('POST', '/api/matches/accept', { seen, links });
    const { accounts } = (await first.page('juniper')).person;
    const idOn = (server: string) => accounts.find((one) => one.server === server)!.id;
    const pairs = [{ emby: idOn('emby'), jellyfin: idOn('jellyfin') }];
    await work(first, (await tap(first, 'move', { pairs })).id, 'done');
    const { id } = await tap(first, 'end-emby', { pairs });
    await work(first, id, 'waiting');
    await first.close();

    const again = await demo(at);
    expect(
      (await again.page('juniper')).person.accounts.find((one) => one.server === 'emby'),
    ).toMatchObject({ is_on: false });
    await again.ask('POST', '/api/refresh');
    await work(again, id, 'done');
  });

  it('starts observe-only as well, on a new folder and on its own', async () => {
    const at = folder();
    for (let round = 0; round < 2; round++) {
      const { state, close } = await demo(at, { observeOnly: true });
      expect((await state()).people.length).toBeGreaterThan(40);
      await close();
    }
  });
});

describe('the pretend servers of a demo that starts again', () => {
  it('get back what was copied, but not what cannot be matched', () => {
    const servers = new DemoServers();
    const { emby, jellyfin } = servers;
    const by = (server: typeof emby, name: string) =>
      [...server.accounts.values()].find((one) => one.name === name)!;
    const from = by(emby, 'juniper');
    const to = by(jellyfin, 'juniper');
    const own = structuredClone([...to.marks]);
    const row = (copied: boolean) =>
      ({
        accounts: [
          {
            server: 'jellyfin',
            account_id: to.id,
            name: 'juniper',
            is_on: true,
            copied_from: copied ? { account_id: from.id } : null,
          },
        ],
        work: [],
      }) as unknown as Pick<RecordsView, 'accounts' | 'work'>;
    bringBack(servers, row(false));
    expect([...to.marks]).toEqual(own);
    bringBack(servers, row(true));
    const names = (server: typeof emby, ids: Iterable<string>) =>
      new Set([...ids].map((id) => server.titles.find((title) => title.Id === id)!.Name));
    const twiceOrNever = [...names(emby, from.marks.keys())].filter(
      (name) => jellyfin.titles.filter((title) => title.Name === name).length !== 1,
    );
    expect(twiceOrNever).toHaveLength(2);
    expect(names(jellyfin, to.marks.keys())).toEqual(
      new Set([...names(emby, from.marks.keys())].filter((name) => !twiceOrNever.includes(name!))),
    );
  });
});
