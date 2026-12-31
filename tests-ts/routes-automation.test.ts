// Automation joined to the whole app (3.1 and 3.2, decision F): nothing is given to `createApp` in its
// place, so the app makes the real one, and its own readings and engine do the rest. Only the three
// services are stand-ins. What is asked over HTTP between a change and what follows only reads.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAutomation } from '../server/automation.js';
import type { MediaServer, Need, Switch, Time } from '../server/http/answers.js';
import { MINUTE, startRoutes, type Routes, type RoutesOptions } from './fixtures/routes.js';

vi.setConfig({ testTimeout: 60_000 });

/**
 * The real automation, watched: how often one was made, and which Discord reading each finished round
 * had before it. Without it nobody could tell "it decided to do nothing" from "it was never asked".
 */
const watched = vi.hoisted(() => ({ made: 0, rounds: [] as (string | null)[] }));
vi.mock(import('../server/automation.js'), async (load) => {
  const real = await load();
  return {
    ...real,
    createAutomation: (options) => {
      watched.made++;
      const automation = real.createAutomation(options);
      return async () => {
        const { discord } = options.records.view().readings;
        await automation();
        watched.rounds.push(discord?.started_at ?? null);
      };
    },
  };
});

let t: Routes;
/** The clock of the readings, called by hand instead of every five minutes. */
let clock: (() => void) | null = null;

/** Signed in, every account answered, and so everything read. */
async function start(options: RoutesOptions = {}): Promise<void> {
  const begin = globalThis.setInterval;
  vi.spyOn(globalThis, 'setInterval').mockImplementation(((run: () => void, ms: number) => {
    // The other clocks have other steps.
    if (ms === 5 * MINUTE && new Error().stack!.includes('/server/readings.ts')) clock = run;
    return begin(run, ms);
  }) as typeof setInterval);
  t = await startRoutes(options);
  await t.signIn();
  await t.open();
  await t.everybody();
}
afterEach(async () => {
  await t.close();
  vi.restoreAllMocks();
  clock = null;
  watched.made = 0;
  watched.rounds.length = 0;
});

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Whether Discord was read as a whole, in a reading that began at this time or later. */
const readSince = (from: Time) => {
  const { discord } = t.records().view().readings;
  return discord?.code === null && (discord.started_at ?? '') >= from;
};
/** Automation had its turn after a Discord reading that began at this time or later. */
const decidedSince = (from: Time) =>
  t.until(() => watched.rounds.some((read) => read !== null && read >= from), 15_000);
/** The app reads by its own clock, and automation decides about what was read. */
async function look(): Promise<void> {
  const from = new Date().toISOString();
  clock!();
  await decidedSince(from);
}
/** The same where nothing decides. After a start the clock may come before Discord is connected. */
async function looksOnly(): Promise<void> {
  const from = new Date().toISOString();
  await t.until(() => {
    clock!();
    return readSince(from);
  }, 15_000);
}
const PAID = ['verified', 'tos'] as const;
type Role = (typeof PAID)[number] | 'sloop' | 'brigantine' | 'galleon';
/** Their roles from now on. `silent`: no event says so, and only the clock brings a reading. */
const has = (roles: readonly Role[], name: string, silent = true) => {
  const { gateway, id, roles: ids } = t.world.discord;
  gateway.update(
    id(name),
    roles.map((role) => ids[role]),
    silent,
  );
};
const turnOn = async (...switches: Switch[]) => {
  for (const which of switches) {
    const { seen } = (await t.ask('GET /api/settings')).body.switches;
    const { status, text } = await t.ask('PUT /api/settings/switches', {
      seen,
      switch: which,
      on: true,
    });
    expect([status, text]).toEqual([200, expect.any(String)]);
  }
};
/** What was sent that changes somebody or something. */
const sent = () => t.writes().map(({ service, call }) => `${service} ${call}`);
const isOff = (server: MediaServer, name: string) =>
  t.world[server].state.get(name).policy.IsDisabled === true;
const automatic = () =>
  t
    .records()
    .view()
    .work.filter(({ by }) => by === 'automatic');
/** The question with this code on the page of this person. */
const asked = async <C extends Need['code']>(name: string, code: C) =>
  (await t.page(name)).needs.find((need): need is Extract<Need, { code: C }> => need.code === code);
/** Somebody who pays from the start of a test on, instead of all along. */
const paysLater: RoutesOptions = {
  prepare: (_change, { discord }) =>
    discord.gateway.update(
      discord.id('pepper_moth'),
      PAID.map((role) => discord.roles[role]),
      true,
    ),
};

describe('with its switch on', () => {
  it('turns off who lost the plan, once a second reading confirms it', async () => {
    await start();
    await turnOn('turn_off');
    t.writes();
    // The first reading by an event, as when Discord says it, and the second by the clock.
    const from = new Date().toISOString();
    has(PAID, 'juniper', false);
    await decidedSince(from);
    expect(t.person('juniper').qualifies).toBe(false);
    expect(automatic()).toEqual([]);
    expect(sent()).toEqual([]);

    t.later(16 * MINUTE);
    await look();
    const [work, ...more] = automatic();
    expect(more).toEqual([]);
    expect(await t.ended(work!.id)).toMatchObject({ kind: 'turn_off', state: 'done', code: null });
    expect([isOff('emby', 'juniper'), isOff('jellyfin', 'juniper')]).toEqual([true, true]);
    expect(sent().sort()).toEqual(['emby set_policy', 'jellyfin set_policy']);

    const page = await t.page('juniper');
    expect(page.needs).toEqual([]);
    expect(page.work).toMatchObject([{ id: work!.id, kind: 'turn_off', by: 'automatic' }]);
    expect(page.history.filter(({ code }) => code === 'account_turned_off')).toHaveLength(2);
  });

  it('makes the accounts of the plan, by the template, for who comes to qualify', async () => {
    await start(paysLater);
    // What a new account does not have by itself, so that only the template can have given it.
    const { state, template_id } = t.world.jellyfin;
    const by_template = { EnableContentDownloading: false, MaxActiveSessions: 2 };
    Object.assign(state.get(template_id).policy, by_template);
    await turnOn('make');
    await look();
    expect(automatic()).toEqual([]);
    t.writes();
    has([...PAID, 'brigantine'], 'pepper_moth');
    await look();
    const [work, ...more] = automatic();
    expect(more).toEqual([]);
    expect(await t.ended(work!.id)).toMatchObject({ kind: 'make', state: 'done', code: null });
    expect((await t.page('pepper_moth')).needs).toEqual([]);

    const steps = t.records().steps(work!.id);
    const each = ['make_account', 'apply_template', 'send_login'];
    expect(steps.map(({ action }) => action)).toEqual([...each, ...each]);
    const made = t
      .records()
      .view()
      .accounts.filter(({ person_id }) => person_id === t.person('pepper_moth').id);
    expect(made).toHaveLength(2);
    for (const { name } of made) expect(state.get(name).policy).toMatchObject(by_template);
  });
});

it('makes nothing while an account has no answer, and turns off all the same', async () => {
  await start(paysLater);
  await turnOn('make', 'turn_off');
  t.world.jellyfin.state.add({ name: 'stray_gull' });
  await look();
  await t.until(() =>
    t
      .records()
      .view()
      .accounts.some(({ name }) => name === 'stray_gull'),
  );
  t.writes();

  // Four, because the engine asks for the answers again before each make: one alone would be passed
  // over by that as well. More than three would be held, if they were not passed over before.
  const { gateway, roles } = t.world.discord;
  const pays = [...PAID, 'sloop'] as const;
  const owed = ['pepper_moth', 'reed_one', 'reed_two', 'reed_three'];
  has(pays, 'pepper_moth');
  const joins = (name: string) =>
    gateway.join(
      name,
      pays.map((role) => roles[role]),
    );
  owed.slice(1).forEach(joins);
  has(PAID, 'juniper');
  await look();
  /** Each of the four is asked about with this alone, and their work says why nothing was made. */
  const passedOver = async (question: object) => {
    for (const name of owed) {
      const { needs, work } = await t.page(name);
      expect([name, ...needs]).toMatchObject([name, question]);
      expect([name, ...work]).toMatchObject([
        name,
        { kind: 'make', by: 'automatic', state: 'done', refusal: { code: 'matching_open' } },
      ]);
    }
  };
  await passedOver({ code: 'whose_account', facts: { unanswered: 1, making_paused: true } });
  expect(sent()).toEqual([]);

  // Turning off does not wait for it.
  t.later(16 * MINUTE);
  await look();
  const [off] = automatic().filter(({ kind }) => kind === 'turn_off');
  expect(await t.ended(off!.id)).toMatchObject({ state: 'done', code: null });
  expect(sent().sort()).toEqual(['emby set_policy', 'jellyfin set_policy']);

  const { seen } = (await t.ask('GET /api/matches')).body;
  const body = { seen, accounts: [t.account('jellyfin', 'stray_gull').id] };
  expect((await t.ask('POST /api/matches/not-in-discord', body)).status).toBe(200);
  // What was passed over is used up and stays a question (F). Who comes after the answer is made one.
  joins('late_reed');
  await look();
  await passedOver({ code: 'accounts_owed', facts: { held: false, blocked: null } });
  const late = automatic().find(({ person_id }) => person_id === t.person('late_reed').id);
  expect(await t.ended(late!.id)).toMatchObject({ kind: 'make', state: 'done', code: null });
  const made = t.writes().filter(({ call }) => call === 'make_account');
  expect(made.map(({ target }) => target)).toEqual(['late_reed']);
});

it('makes no work while both switches are off, and the owner is asked', async () => {
  await start(paysLater);
  t.writes();
  has(PAID, 'juniper');
  has([...PAID, 'brigantine'], 'pepper_moth');
  await look();
  t.later(16 * MINUTE);
  await look();
  expect(t.records().view().work).toEqual([]);
  expect(await asked('juniper', 'lost_plan')).toMatchObject({ facts: { why: 'late' } });
  expect(await asked('pepper_moth', 'accounts_owed')).toMatchObject({ facts: { held: false } });
  expect(sent()).toEqual([]);
});

it('turns nobody off when more than three lose their plan at once, and asks about each', async () => {
  const names = ['juniper', 'bramble', 'cobalt', 'lantern'];
  await start();
  await turnOn('turn_off');
  t.writes();
  for (const name of names) has(PAID, name);
  await look();
  t.later(16 * MINUTE);
  await look();
  const held = () =>
    automatic()
      .filter(({ state }) => state === 'held')
      .map(({ person_id }) => person_id);
  const ids = names.map((name) => t.person(name).id);
  expect(held().sort()).toEqual([...ids].sort());
  for (const name of names)
    expect([name, await asked(name, 'lost_plan')]).toMatchObject([
      name,
      { facts: { why: 'held' } },
    ]);

  const body = { seen: t.seen('bramble'), question: 'lost_plan' };
  const bramble = t.person('bramble').id;
  expect((await t.ask('POST /api/people/:id/leave', body, { id: bramble })).status).toBe(200);
  expect(automatic().find(({ person_id }) => person_id === bramble)).toMatchObject({
    state: 'done',
    code: 'left_alone',
  });
  expect(await asked('bramble', 'lost_plan')).toBeUndefined();
  // The others stay as they are, also after the next reading.
  await look();
  expect(held().sort()).toEqual(ids.filter((id) => id !== bramble).sort());
  expect(sent()).toEqual([]);
});

/** The app as it is started next. Observe-only is an option of a start. */
const observing = () => {
  const app: { observeOnly?: boolean } = {};
  return { app, only: (on: boolean) => (app.observeOnly = on) };
};
it('is not even made in an observe-only start, and nothing comes of a loss', async () => {
  const { app, only } = observing();
  await start({ app });
  await turnOn('turn_off');
  await t.joined.stop();
  t.writes();
  expect(watched.made).toBe(1);
  only(true);
  await t.joined.start();
  has(PAID, 'juniper');
  await looksOnly();
  t.later(16 * MINUTE);
  await looksOnly();
  await pause(300);
  expect(t.person('juniper').qualifies).toBe(false);
  expect(t.records().view().work).toEqual([]);
  expect(sent()).toEqual([]);
  // Seen at `createAutomation` itself, which the app calls for each start that has automation.
  expect(watched.made).toBe(1);

  // It was a loss that is acted on: an ordinary start does.
  await t.joined.stop();
  only(false);
  await t.joined.start();
  await t.until(() => automatic().length > 0, 15_000);
  expect(await t.ended(automatic()[0]!.id)).toMatchObject({ kind: 'turn_off', state: 'done' });
  expect(sent().sort()).toEqual(['emby set_policy', 'jellyfin set_policy']);
});

describe('a loss that was seen', () => {
  it.each([
    ['a minute less than a day ago is acted on and not asked about', -1],
    ['a day and a minute ago is asked about and not acted on', 1],
  ])('%s', async (_name, minutes) => {
    await start();
    await turnOn('turn_off');
    t.writes();
    has(PAID, 'juniper');
    await look();
    const seen_at = Date.parse(t.person('juniper').qualifies_changed_at!);
    t.later(seen_at + (24 * 60 + minutes) * MINUTE - Date.now());
    await look();
    t.forget(); // A session does not last as long.
    await t.signIn();
    const question = await asked('juniper', 'lost_plan');
    if (minutes < 0) {
      expect(question).toBeUndefined();
      expect(automatic()).toHaveLength(1);
      await t.ended(automatic()[0]!.id);
      expect([isOff('emby', 'juniper'), isOff('jellyfin', 'juniper')]).toEqual([true, true]);
    } else {
      expect(question).toMatchObject({ facts: { why: 'late' } });
      expect(automatic()).toEqual([]);
      expect(sent()).toEqual([]);
    }
  });
});

it('does nothing about a loss of before the start until Discord was read by this one', async () => {
  const { app, only } = observing();
  await start({ app });
  await turnOn('turn_off');
  await t.joined.stop();
  // An observe-only start reads and decides nothing, and leaves a confirmed loss behind.
  only(true);
  await t.joined.start();
  has(PAID, 'juniper');
  await looksOnly();
  t.later(16 * MINUTE);
  await looksOnly();
  await t.joined.stop();
  only(false);
  t.writes();
  watched.rounds.length = 0;
  const { started_at } = t.records().view().readings.discord!;

  const held = t.world.inject({
    service: 'discord',
    call: 'roles',
    times: 99,
    fault: { kind: 'hold' },
  });
  await t.joined.start();
  await held.met;
  clock!();
  // Jellyfin and Emby were read, and automation was asked each time, with the Discord of before.
  await t.until(() => watched.rounds.length >= 2, 15_000);
  await pause(300);
  expect(new Set(watched.rounds)).toEqual(new Set([started_at]));
  expect(automatic()).toEqual([]);
  expect(sent()).toEqual([]);

  held.remove();
  await t.until(() => automatic().length > 0, 15_000);
  expect(await t.ended(automatic()[0]!.id)).toMatchObject({ kind: 'turn_off', state: 'done' });
  expect([isOff('emby', 'juniper'), isOff('jellyfin', 'juniper')]).toEqual([true, true]);
});

it('ends its decision before the records are closed', async () => {
  // The real one decides without waiting for anything, so nobody can stop the app in the middle of
  // it. Here the same one is made to wait first, by the option that is there for tests.
  let entered = () => {};
  let release = () => {};
  let gate: Promise<void> | null = null;
  await start({
    app: {
      automation: ({ records, run_work, unanswered, log }) => {
        const real = createAutomation({
          records,
          run_work,
          unanswered,
          log,
          observe_only: false,
        });
        return async () => {
          if (gate) {
            entered();
            await gate;
          }
          await real();
        };
      },
    },
  });
  await turnOn('turn_off');
  has(PAID, 'juniper');
  await look();
  t.later(16 * MINUTE);
  t.writes();
  const inside = new Promise<void>((resolve) => (entered = resolve));
  gate = new Promise((resolve) => (release = resolve));
  const from = new Date().toISOString();
  clock!();
  await inside;
  // The round that waits can be that of Jellyfin. The loss is there once Discord was read as well.
  await t.until(() => readSince(from));

  let ended = false;
  const stopped = t.joined.stop().then(() => (ended = true));
  await pause(1_000);
  expect(ended).toBe(false);
  expect(automatic()).toEqual([]);
  release();
  await stopped;
  // Its decision is saved, nothing is sent any more, and no line says that the records were closed.
  const work = automatic();
  expect(work).toMatchObject([{ kind: 'turn_off', state: 'waiting' }]);
  expect(sent()).toEqual([]);
  expect(t.log).toEqual([]);
  await pause(300);
  expect(automatic()).toEqual(work);
});
