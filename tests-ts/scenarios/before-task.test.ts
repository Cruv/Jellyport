// The findings F1 to F16 of the first design review, each run against the whole app (task 3.4), but for
// two. F15 is about the build plan alone. F11 asks what Jellyport's own copy is good for: that is seen
// in the file and not from outside, so `own-copy.test.ts` shows it ("is whole, can be used with the
// saved key", "can be read by nobody else"), and `routes-joined.test.ts` that the clock makes one. See
// docs/rewrite/design/05-architecture-attack.md, and section 7 of the design for the rule that closed
// each of them.
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { SecretCipher } from '../../server/crypto.js';
import { materializeOldVolume } from '../fixtures/old-volume/index.js';
import type { World } from '../fixtures/world.js';
import {
  HOUR,
  MINUTE,
  startScenario,
  uuid,
  type Scenario,
  type ScenarioOptions,
} from './scenario.js';

let s: Scenario;
afterEach(async () => {
  await s.close();
  delete process.env.JELLYPORT_SNAPSHOT_DIR;
});
const start = async (options: ScenarioOptions = {}) => {
  s = await startScenario(options);
};
/** Another night's Jellyfin backup is asked for in the same words, so `repeats`. */
const withFiles: ScenarioOptions = {
  repeats: true,
  helper: true,
  prepare: (_change, world) => world.files.makeEmby(),
};
/** So many more members who pay for one account and have it. */
const crew = (count: number) => Array.from({ length: count }, (_, n) => `crew_${n + 1}`);
const withCrew = (count: number): ScenarioOptions => ({
  prepare: (_change, world: World) => {
    const { gateway, roles } = world.discord;
    for (const name of crew(count)) {
      world.jellyfin.state.add({ name });
      gateway.join(name, [roles.sloop, roles.verified, roles.tos], {
        silent: true,
        joined_at: '2020-01-01T00:00:00.000Z',
      });
    }
  },
});

describe('F1. A lost plan', () => {
  it('turns off the accounts on both servers, after the second reading', async () => {
    await start();
    await s.switchOn('turn_off');
    s.roles('juniper');
    await s.pass(5);
    // One minute less than a quarter of an hour is not enough.
    await s.pass(14);
    expect(s.wrote()).toEqual([]);
    await s.pass(2);
    expect(s.wrote()).toEqual(['jellyfin set_policy juniper', 'emby set_policy juniper']);
    expect(await s.asked('juniper')).toEqual([]);
  }, 30_000);
});

describe('F2. A bot that takes the old role before it gives the new one', () => {
  it('turns nobody off', async () => {
    await start();
    await s.switchOn('turn_off');
    s.roles('juniper');
    await s.pass(5);
    s.roles('juniper', 'galleon');
    for (const minutes of [5, 11, 16]) await s.pass(minutes);
    expect(s.wrote()).toEqual([]);
    expect(s.t.person('juniper')).toMatchObject({ qualifies: true, plan: 'galleon' });
  }, 30_000);
});

describe('F3. The pause', () => {
  it('holds whoever loses their plan while others are held, and ends without turning them off', async () => {
    await start(withCrew(7));
    await s.switchOn('turn_off');
    const all = crew(7);
    const first = all.slice(0, 5);
    const later = all.slice(5);
    for (const name of first) s.roles(name);
    await s.pass(5);
    await s.pass(16);
    expect(s.wrote()).toEqual([]);
    for (const name of later) s.roles(name);
    await s.pass(3 * 60);
    await s.pass(16);
    expect(s.wrote()).toEqual([]);
    const { needs } = await s.state();
    const lost = needs.filter(({ code }) => code === 'lost_plan');
    expect(lost).toHaveLength(1);
    expect(lost[0]).toMatchObject({ facts: { why: 'held' }, about: { kind: 'people' } });
    const { about } = lost[0]!;
    if (about.kind !== 'people') throw new Error('One question for all.');
    expect(new Set(about.people)).toEqual(new Set(all.map((name) => s.t.person(name).id)));

    // One answer turns off those it names, and "leave them on" ends the question for the rest.
    const people = (names: readonly string[]) =>
      names.map((name) => ({ person_id: s.t.person(name).id, seen: s.t.seen(name) }));
    const answer = (answers: 'turn_off' | 'leave', names: readonly string[]) =>
      s.ask('POST /api/group', {
        request_id: uuid(),
        people: people(names),
        question: 'lost_plan',
        answer: answers,
      });
    const off = await answer('turn_off', first);
    expect(off.body.results.map(({ refusal }) => refusal)).toEqual(first.map(() => null));
    await s.idle();
    expect(s.wrote().sort()).toEqual(first.map((name) => `jellyfin set_policy ${name}`));
    expect((await answer('leave', later)).status).toBe(200);
    for (const minutes of [5, 16]) await s.pass(minutes);
    expect(s.wrote()).toEqual([]);
    expect((await s.state()).needs.map(({ code }) => code)).not.toContain('lost_plan');
  }, 30_000);

  it('holds one more while a single one is still held, although two in a day are not many', async () => {
    await start(withCrew(5));
    await s.switchOn('turn_off');
    const [left, ...back] = crew(4);
    const other = 'crew_5';
    for (const name of crew(4)) s.roles(name);
    await s.pass(5);
    await s.pass(16);
    // The role bot was wrong about three of them, so only one is held now.
    for (const name of back) s.roles(name, 'sloop');
    await s.pass(5);
    const held = () =>
      s.t
        .records()
        .view()
        .work.filter(({ state }) => state === 'held')
        .map(({ person_id }) => person_id);
    expect(held()).toEqual([s.t.person(left!).id]);
    s.roles(other);
    await s.pass(5);
    await s.pass(16);
    expect(s.wrote()).toEqual([]);
    expect(held()).toEqual([s.t.person(left!).id, s.t.person(other).id]);
    expect(s.isOn('jellyfin', other)).toBe(true);
  }, 30_000);
});

describe('F4. The first day, while nobody has an account that is linked', () => {
  it('asks to look at the matching once, and about no accounts to make', async () => {
    await start({ unanswered: true });
    const codes = async () => (await s.state()).needs.map(({ code }) => code);
    // One line for everybody, and one for each account that may be theirs.
    expect(new Set(await codes())).toEqual(new Set(['whose_account']));
    const { needs } = await s.state();
    const [shared, ...more] = needs.filter(({ about }) => about.kind === 'people');
    expect(more).toEqual([]);
    expect(shared).toMatchObject({ answers: ['go_to_matches'] });
    // By hand the owner can still make one.
    const { by_hand } = await s.t.page('pepper_moth');
    expect(by_hand.map(({ code }) => code)).toContain('make_accounts');
    await s.t.everybody();
    expect(await codes()).toContain('accounts_owed');
    expect(s.wrote()).toEqual([]);
  }, 30_000);
});

describe('F5. "Leave it"', () => {
  it('ends the question until what it was about changes', async () => {
    await start();
    const leave = async () => {
      const body = { seen: s.t.seen('pepper_moth'), question: 'accounts_owed' };
      const { id } = s.t.person('pepper_moth');
      return (await s.ask('POST /api/people/:id/leave', body, { id })).status;
    };
    expect(await s.asked('pepper_moth')).toEqual(['accounts_owed']);
    expect(await leave()).toBe(200);
    for (const minutes of [5, 60, 25 * 60]) await s.pass(minutes);
    await s.restart();
    expect(await s.asked('pepper_moth')).toEqual([]);
    s.roles('pepper_moth', 'galleon');
    await s.pass(5);
    expect(await s.asked('pepper_moth')).toEqual(['accounts_owed']);
  }, 30_000);
});

describe('F6. Somebody who stops paying', () => {
  it('stays a question while the account that may be theirs is on', async () => {
    await start({ unanswered: true });
    s.roles('nightjar77');
    await s.pass(5);
    await s.pass(16);
    const { guesses } = (await s.ask('GET /api/matches')).body;
    const { id } = s.t.person('nightjar77');
    expect(guesses.map(({ person_id }) => person_id)).toContain(id);
    const need = (await s.state()).needs.find(({ code }) => code === 'whose_account');
    expect(need).toBeDefined();
    expect(await s.asked('nightjar77')).toEqual(['whose_account']);
  }, 30_000);

  it('is turned off by the tap that ends their free access', async () => {
    await start();
    const keep = async (keep: 'free' | 'plan') => {
      const body = { seen: s.t.seen('old_tide'), request_id: uuid(), keep };
      const { id } = s.t.person('old_tide');
      const answer = await s.ask('POST /api/people/:id/keep', body, { id });
      expect(answer.status).toBe(202);
      await s.idle();
    };
    await keep('free');
    expect(await s.asked('old_tide')).toEqual([]);
    expect(s.wrote()).toEqual([]);
    const { by_hand } = await s.t.page('old_tide');
    const end = by_hand.find((one) => one.code === 'end_free');
    expect(end).toMatchObject({ facts: { turns_off: [{ name: 'old_tide' }] } });
    await keep('plan');
    expect(s.wrote()).toEqual(['jellyfin set_policy old_tide']);
    expect(await s.asked('old_tide')).toEqual([]);
  }, 30_000);
});

describe('F7. A make without an answer, and a sign-in that proves nothing', () => {
  it('stays unknown, tells the owner, and is not called "taken"', async () => {
    await start();
    s.world.inject({ service: 'jellyfin', call: 'make_account', fault: { kind: 'lost' } });
    const odd = s.world.inject({
      service: 'jellyfin',
      call: 'sign_in',
      times: Infinity,
      when: ({ target }) => target === 'pepper_moth',
      fault: { kind: 'status', status: 200, body: { ServerId: 'somebody else' } },
    });
    const work = await s.makes('pepper_moth', 1);
    expect(work).toMatchObject({ state: 'checking', finished_at: null });
    for (const minutes of [5, 10, 16]) await s.pass(minutes);
    const need = await s.need('pepper_moth', 'work_stopped');
    expect(need).toMatchObject({
      facts: { refusal: { code: 'result_unknown' } },
      answers: ['check', 'leave'],
    });
    expect(s.wrote()).toEqual(['jellyfin make_account pepper_moth']);
    // Nothing is made again for them meanwhile.
    const accounts = [{ slot: 2, typed_name: null }];
    const second = await s.t.tap('POST /api/people/:id/make-accounts', 'pepper_moth', { accounts });
    expect(second).toMatchObject({ status: 409, body: { code: 'busy' } });

    odd.remove();
    expect((await s.about('pepper_moth', 'check', work.id)).status).toBe(202);
    expect(s.t.work(work.id).state).toBe('done');
    expect(s.logins('pepper_moth')).toEqual(['pepper_moth']);
  }, 30_000);
});

describe('F8. Showing a login', () => {
  it('shows it as often as it is asked for, and only the owner’s word deletes it', async () => {
    await start();
    await s.makes('shut_door', 1);
    expect(await s.asked('shut_door')).toEqual(['login_undelivered']);
    const { id } = s.t.person('shut_door');
    const body = () => ({
      seen: s.t.seen('shut_door'),
      account: s.t.account('jellyfin', 'shut_door').id,
    });
    const show = async () => (await s.ask('POST /api/people/:id/login/show', body(), { id })).body;
    const shown = await show();
    expect(shown).toMatchObject({ name: 'shut_door', still_kept: true });
    // The page was loaded again, and then the container.
    expect(await show()).toEqual(shown);
    await s.restart();
    expect(await show()).toEqual(shown);
    expect(s.t.canSignIn('shut_door', shown.password)).toBe(true);
    await s.ask('POST /api/people/:id/login/received', body(), { id });
    expect(await s.asked('shut_door')).toEqual([]);
    expect((await s.t.refused('POST /api/people/:id/login/show', body(), { id })).status).toBe(409);
  }, 30_000);
});

describe('F9. A move', () => {
  it('makes no account when the file does not have this person’s history', async () => {
    await start({
      helper: true,
      prepare: (_change, world) => world.files.makeEmby({ leave_out: ['bramble'] }),
    });
    await s.files();
    const pairs = [
      { emby: s.t.account('emby', 'bramble').id, jellyfin: { slot: 1, typed_name: null } },
    ];
    const work = await s.does('POST /api/people/:id/move', 'bramble', { pairs });
    expect(work.state).toBe('stopped');
    expect(await s.need('bramble', 'work_stopped')).toMatchObject({
      facts: { refusal: { code: 'history_not_ready', facts: { reason: 'account_not_in_file' } } },
    });
    expect(s.wrote()).toEqual([]);
    expect(s.world.jellyfin.state.find('bramble')).toBeUndefined();
  }, 40_000);

  it('has a file every night, made by the clock from the first start on', async () => {
    await start({ empty: true, helper: true });
    s.world.files.makeEmby();
    await s.t.session();
    const { url, key, template_id } = s.world.jellyfin;
    await s.ask('POST /api/setup/connect', { url, key });
    await s.t.session();
    await s.ask('POST /api/setup/complete', { template_id, public_url: null });
    await s.t.session();
    if ((await s.ask('GET /api/state')).status === 401) await s.t.signIn();
    const { emby } = s.world;
    const { seen } = (await s.settings()).emby;
    const body = { seen, url: emby.url, key: emby.key };
    expect((await s.ask('PUT /api/settings/emby', body)).status).toBe(200);
    const { backups } = await s.settings();
    expect(backups).toMatchObject({
      jellyfin: { hour: 3, minute: 0 },
      emby_history: { hour: 5, minute: 0 },
      keep: 7,
    });
    expect(backups.status.jellyfin.next_run_at).not.toBeNull();
    expect(backups.status.emby_history).toMatchObject({ last_good_at: null });
    // Nobody asks for it by hand. At its time the clock does. The helper has to show that it is alive
    // every few seconds, so the last seconds before the night are no part of the long jump.
    const night = Date.parse(backups.status.emby_history.next_run_at!);
    await s.pass((night - 10_000 - Date.now()) / MINUTE);
    const status = async () => (await s.settings()).backups.status;
    await s.t.until(async () => (await status()).helper, 12_000);
    expect((await status()).emby_history.last_good_at).toBeNull();
    s.later(Math.max(0, night - Date.now()));
    await s.t.until(async () => (await status()).emby_history.last_good_at !== null, 20_000);
    expect(s.answers.map(({ route }) => route)).not.toContain('POST /api/backups/run');
  }, 40_000);
});

describe.each([
  ['the shared folder', false],
  ['the helper behind the shared folder', true],
])('F10. A nightly Jellyfin backup without %s', (_part, folder) => {
  it('is made each night, counts as made, and holds up neither the next one nor the owner', async () => {
    await start({
      // The second night asks for the same as the first.
      repeats: true,
      prepare: (_change, { folders }) => {
        if (folder) process.env.JELLYPORT_SNAPSHOT_DIR = folders.snapshots;
      },
    });
    const made = () => s.world.writes.filter(({ call }) => call === 'make_backup').length;
    const status = async () => (await s.settings()).backups.status;
    for (const night of [1, 2, 3]) {
      await s.pass(night === 1 ? 6 * 60 + 1 : 24 * 60);
      await s.t.until(() => made() === night);
      const { jellyfin } = await s.t.until(async () => {
        const now = await status();
        return !now.jellyfin.running && now.jellyfin.attempt === null && now;
      }, 15_000);
      expect(Date.now() - Date.parse(jellyfin.last_made_at!)).toBeLessThan(HOUR);
      expect(jellyfin.last_read_at).toBeNull();
    }
    expect((await s.state()).needs.map(({ code }) => code)).not.toContain('backup_stuck');
    expect(await status()).toMatchObject({ helper: false, folder });
  }, 60_000);
});

describe('F12. A container that is killed during the first start', () => {
  /** A first start on this folder in a process of its own, which is killed after this step of it. */
  async function killedAfter(step: number, folder: string): Promise<void> {
    const place = mkdtempSync(join(tmpdir(), 'jellyport-killed-'));
    try {
      const { href } = new URL('../../server/db/open.ts', import.meta.url);
      writeFileSync(
        join(place, 'start.mts'),
        `import { writeSync } from 'node:fs';
         import { openDataFolder } from ${JSON.stringify(href)};
         await openDataFolder({ data_dir: process.argv[2]!, observe_only: false }, {
           after: (step) => {
             if (step !== ${step}) return;
             writeSync(1, 'inside');
             Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
           },
         });`,
      );
      const child = spawn(
        process.execPath,
        ['--import', import.meta.resolve('tsx'), join(place, 'start.mts'), folder],
        { stdio: ['ignore', 'pipe', 'inherit'] },
      );
      const gone = new Promise((resolve) => child.once('exit', resolve));
      const inside = new Promise((resolve) => child.stdout.once('data', resolve));
      const first = await Promise.race([inside, gone.then(() => null)]);
      child.kill('SIGKILL');
      await gone;
      if (first === null) throw new Error('This start never came to that step.');
    } finally {
      rmSync(place, { recursive: true, force: true });
    }
  }

  it('still finds the old connections at the next one', async () => {
    await start({ empty: true });
    const { data } = s.world.folders;
    await s.t.joined.stop();
    for (const name of readdirSync(data)) rmSync(join(data, name), { recursive: true });
    materializeOldVolume('full', data);
    pointAt(s.world, data);
    const old = readdirSync(data);
    const bytes = () => old.map((name) => readFileSync(join(data, name)).toString('base64'));
    const before = bytes();
    const ours = () => readdirSync(data).filter((name) => !old.includes(name));
    // Three times one after the other: with an empty database, while the old one is read, and with
    // everything read and nothing saved. What is there never has the name of finished records.
    for (const step of [2, 6, 8]) {
      await killedAfter(step, data);
      expect(ours()).toEqual(expect.arrayContaining(['jellyport-1.key', 'jellyport-1.db.new']));
      expect(ours()).not.toContain('jellyport-1.db');
    }

    await s.t.joined.start();
    s.t.forget();
    expect((await s.t.session()).body.setup).toBe('done');
    await s.t.signIn();
    const settings = await s.settings();
    expect(settings.first_start).toMatchObject({
      code: 'connections_carried',
      parts: { signin: 'carried', jellyfin: 'carried', emby: 'carried', discord: 'carried' },
    });
    expect(settings.jellyfin).toMatchObject({ url: s.world.jellyfin.url, key_is_set: true });
    expect(settings.emby).toMatchObject({ url: s.world.emby.url, key_is_set: true });
    expect(settings.switches).toMatchObject({
      make: { on_since: null },
      turn_off: { on_since: null },
    });
    await s.t.until(async () => (await s.state()).services.emby.last_read_at !== null);
    expect(bytes()).toEqual(before);
    expect(ours().filter((name) => /\.new|\.tmp-/.test(name))).toEqual([]);
  }, 40_000);
});

/** Makes the servers of an old volume those of this world, as an old installation would have them. */
function pointAt(world: World, folder: string): void {
  const db = new DatabaseSync(join(folder, 'jellyport.db'));
  const cipher = new SecretCipher(readFileSync(join(folder, 'secret.key'), 'utf8'));
  const edit = (table: string, column: string, value: string | number, change: object) => {
    const found = db.prepare(`SELECT encrypted FROM ${table} WHERE ${column} = ?`).get(value)!;
    const next = { ...cipher.decrypt<object>(found.encrypted as Uint8Array), ...change };
    db.prepare(`UPDATE ${table} SET encrypted = ? WHERE ${column} = ?`).run(
      cipher.encrypt(next),
      value,
    );
  };
  const { emby, jellyfin, discord } = world;
  try {
    edit('settings', 'id', 1, {
      jellyfin_url: jellyfin.url,
      jellyfin_api_key: jellyfin.key,
      emby_url: emby.url,
      emby_api_key: emby.key,
      discord_bot_token: discord.token,
      discord_guild_id: discord.server_id,
    });
    edit('auth_state', 'id', 1, { serverUrl: jellyfin.url, serverId: jellyfin.state.id });
    for (const [kind, { url, state }] of Object.entries({ emby, jellyfin }))
      edit('media_server_identities', 'kind', kind, { address: url, id: state.id });
  } finally {
    db.close();
  }
}

describe('F13. Two accounts of a household whose slots were swapped', () => {
  it('get the history of the Emby account that is named, whatever their slots are', async () => {
    await start({ ...withFiles, unanswered: true });
    // The parent has watched 20 titles, the child 6. The owner mixes the Jellyfin accounts up.
    s.world.jellyfin.state.add({ name: 'fenwick_2' });
    await s.pass(1);
    const { id: person_id } = s.t.person('fenwick');
    const link = (server: 'emby' | 'jellyfin', name: string, slot: number) => ({
      account: s.t.account(server, name).id,
      person_id,
      slot,
    });
    for (const links of [
      [link('emby', 'fenwick', 1), link('emby', 'fenwick_2', 2), link('emby', 'fenwick_3', 3)],
      [link('jellyfin', 'fenwick', 2), link('jellyfin', 'fenwick_2', 1)],
    ]) {
      const { seen } = (await s.ask('GET /api/matches')).body;
      const { results } = (await s.ask('POST /api/matches/accept', { seen, links })).body;
      expect(results.map(({ refusal }) => refusal)).toEqual(links.map(() => null));
    }
    await s.files();
    const copy = await s.next('fenwick', 'copy');
    // Every pair is offered by both names, so nothing is paired by its slot.
    expect(
      copy.facts.pairs.map(({ emby, jellyfin }) => `${emby.name} > ${jellyfin.name}`).sort(),
    ).toEqual([
      'fenwick > fenwick',
      'fenwick > fenwick_2',
      'fenwick_2 > fenwick',
      'fenwick_2 > fenwick_2',
      'fenwick_3 > fenwick',
      'fenwick_3 > fenwick_2',
    ]);
    const pairs = [s.pair('fenwick'), s.pair('fenwick_2')];
    const work = await s.does('POST /api/people/:id/move', 'fenwick', { pairs });
    expect(work.state).toBe('done');
    // Each has what the account of the same name had, except what Jellyfin does not have or has twice.
    const theirs = (name: string) => {
      const there = s.world.jellyfin.state.titles.map(({ Name }) => Name);
      return s
        .watched('emby', name)
        .filter((title) => there.filter((other) => other === title).length === 1);
    };
    expect(theirs('fenwick')).not.toEqual(theirs('fenwick_2'));
    for (const name of ['fenwick', 'fenwick_2'])
      expect(s.watched('jellyfin', name)).toEqual(theirs(name));
  }, 40_000);
});

describe('F14. Ending Emby days after the copy', () => {
  it('copies once more what was watched since, and again later when the owner asks', async () => {
    await start(withFiles);
    await s.files();
    const pairs = [s.pair('juniper')];
    expect((await s.does('POST /api/people/:id/move', 'juniper', { pairs })).state).toBe('done');
    // Four days later: more was watched on Emby meanwhile.
    await s.pass(4 * 24 * 60);
    s.world.files.makeEmby();
    await s.file('jellyfin', Date.now() - HOUR);
    await s.file('emby_history', Date.now() - 2 * HOUR);
    const more = s.watchesMore('juniper');
    const has = (title: string) => s.watched('jellyfin', 'juniper').includes(title);
    await s.next('juniper', 'end_emby');
    const ends = await s.does('POST /api/people/:id/end-emby', 'juniper', { pairs });
    expect(ends).toMatchObject({ state: 'waiting', waits_for: 'next_emby_file' });
    expect(s.isOn('emby', 'juniper')).toBe(false);
    expect(more.map(has)).toEqual([false, false]);
    // The next night's file has it, also of an account that is off.
    await s.nextEmbyFile();
    expect(await s.t.ended(ends.id)).toMatchObject({ state: 'done' });
    expect(more.map(has)).toEqual([true, true]);
    const { by_hand } = await s.t.page('juniper');
    expect(by_hand.map(({ code }) => code)).toContain('copy_once_more');
    const again = await s.does('POST /api/people/:id/move', 'juniper', { pairs });
    expect(again).toMatchObject({ kind: 'copy', state: 'done' });
  }, 60_000);
});

describe('F16. Names, the lane, and one answer for several people', () => {
  it('numbers the accounts of a person, and never takes the username of a member', async () => {
    await start();
    s.roles('pepper_moth', 'galleon');
    await s.member('pepper_moth_3', 'sloop');
    await s.pass(5);
    const names = (await s.need('pepper_moth', 'accounts_owed')).facts.to_make;
    expect(names.map(({ name }) => name)).toEqual([
      'pepper_moth',
      'pepper_moth_2',
      'pepper_moth_3',
    ]);
    const work = await s.makes('pepper_moth', 1, 2);
    expect(work.state).toBe('done');
    expect(s.logins('pepper_moth')).toEqual(['pepper_moth', 'pepper_moth_2']);
    s.wrote();
    const third = await s.makes('pepper_moth', 3);
    expect(third.state).toBe('stopped');
    const need = await s.need('pepper_moth', 'work_stopped');
    expect(need).toMatchObject({ facts: { refusal: { code: 'name_is_member' } } });
    expect(need.answers).toContain('another_name');
    expect(s.wrote()).toEqual([]);
  }, 30_000);

  it('goes on with others while a result is not known', async () => {
    await start();
    s.world.inject({
      service: 'jellyfin',
      call: 'make_account',
      fault: { kind: 'lost', applied: false },
    });
    const unknown = await s.makes('pepper_moth', 1);
    expect(unknown.state).toBe('checking');
    expect((await s.makes('cobalt', 1)).state).toBe('done');
    expect(s.logins('cobalt')).toEqual(['cobalt']);
    expect(s.t.work(unknown.id).state).toBe('checking');
  }, 30_000);

  it('makes work for each person of one request, and not again when it is sent twice', async () => {
    await start(withCrew(2));
    for (const name of crew(2)) s.roles(name);
    await s.pass(5);
    await s.pass(16);
    const body = {
      request_id: uuid(),
      people: crew(2).map((name) => ({ person_id: s.t.person(name).id, seen: s.t.seen(name) })),
      question: 'lost_plan',
      answer: 'turn_off',
    };
    const first = (await s.ask('POST /api/group', body)).body.results;
    await s.idle();
    const second = (await s.ask('POST /api/group', body)).body.results;
    expect(new Set(first.map(({ work }) => work!.id)).size).toBe(2);
    expect(second.map(({ work }) => work!.id)).toEqual(first.map(({ work }) => work!.id));
    expect(s.wrote().sort()).toEqual(crew(2).map((name) => `jellyfin set_policy ${name}`));
  }, 30_000);
});
