/**
 * The whole app over a longer time (task 3.4): `startRoutes`, with a clock that can be moved for the
 * app and the world together. When time passes, the app's own clocks of the readings run, as they
 * would have by then, so automation decides as it does by itself. The real backup helper and its
 * workers are other processes; they get the same clock through `later.mjs`.
 *
 *   s = await startScenario();         // signed in, and every account has an answer
 *   await s.switchOn('turn_off');
 *   s.roles('juniper');                // no plan role any more, and nobody was told
 *   await s.pass(5);                   // five minutes later: read, decided, and the work done
 *   expect(s.wrote()).toEqual([]);
 *   await s.close();
 */
import {
  closeSync,
  existsSync,
  ftruncateSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { format } from 'node:util';
import { vi } from 'vitest';
import type { Work } from '../../server/contracts.js';
import type {
  MediaServer,
  Need,
  Next,
  NightlyFile,
  Seen,
  SettingsAnswer,
  StateAnswer,
  Switch,
  WorkFact,
} from '../../server/http/answers.js';
import type { QuestionCode } from '../../server/http/codes.js';
import type { PretendRole } from '../../server/demo.js';
import type { PrivateMessage } from '../fixtures/gateway.js';
import { MINUTE, startRoutes, uuid, type RoutesOptions } from '../fixtures/routes.js';
import type { WorldCall } from '../fixtures/world.js';

export { MINUTE, uuid };
export const HOUR = 60 * MINUTE;
/** What everybody needs besides the role of a plan. */
export const PAID = ['verified', 'tos'] as const satisfies readonly PretendRole[];
/** Long before the first reading, so that nobody is taken for a newcomer. */
const LONG_AGO = '2020-01-01T00:00:00.000Z';
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The clocks of the app itself. Those of the libraries and of the world are left alone. */
function watchClocks() {
  const mine: { readonly run: () => void; readonly ms: number; readonly timer: unknown }[] = [];
  const { setInterval: begin, clearInterval: end } = globalThis;
  const ended = new Set<unknown>();
  const spies = [
    vi.spyOn(globalThis, 'setInterval').mockImplementation(((run: () => void, ms: number) => {
      const timer = begin(run, ms);
      if (/\/server\/[\w-]+\.ts/.test(new Error().stack ?? '')) mine.push({ run, ms, timer });
      return timer;
    }) as typeof setInterval),
    vi.spyOn(globalThis, 'clearInterval').mockImplementation((timer) => {
      ended.add(timer);
      end(timer);
    }),
  ];
  return {
    tick: (ms: number) =>
      mine.filter((one) => one.ms === ms && !ended.has(one.timer)).forEach(({ run }) => run()),
    forget: () => spies.forEach((spy) => spy.mockRestore()),
  };
}

/** What anything in this process writes with `console`, which no log that is handed in would see. */
function listen() {
  const said: string[] = [];
  const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((how) => {
    const real = console[how].bind(console);
    return vi.spyOn(console, how).mockImplementation((...words: unknown[]) => {
      said.push(format(...words));
      real(...words);
    });
  });
  return { said, forget: () => spies.forEach((spy) => spy.mockRestore()) };
}

/** The clock of every process that is started from here on. The guard stays the first thing in it. */
function otherProcesses() {
  const folder = mkdtempSync(join(tmpdir(), 'jellyport-clock-'));
  const file = join(folder, 'later');
  const before = process.env.NODE_OPTIONS;
  const clock = new URL('./later.mjs', import.meta.url);
  clock.search = encodeURIComponent(file);
  process.env.NODE_OPTIONS = `${before ?? ''} --import=${clock.href}`.trim();
  let shift = 0;
  return {
    later(ms: number): void {
      shift += ms;
      writeFileSync(file, String(shift));
    },
    /** Every line that the helper and the workers wrote, as `later.mjs` kept it. */
    said: () => (existsSync(`${file}.said`) ? readFileSync(`${file}.said`, 'utf8') : ''),
    forget(): void {
      if (before === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = before;
      rmSync(folder, { recursive: true, force: true });
    },
  };
}

export interface ScenarioOptions extends RoutesOptions {
  /** Leaves "Whose account?" as it is on the first day. */
  readonly unanswered?: boolean;
}

export async function startScenario({ unanswered, ...options }: ScenarioOptions = {}) {
  const clock = watchClocks();
  const others = otherProcesses();
  const spoken = listen();
  const forget = () => {
    clock.forget();
    spoken.forget();
    others.forget();
  };
  const t = await startRoutes(options).catch((error: unknown) => {
    forget();
    throw error;
  });
  const { world } = t;
  const { gateway } = world.discord;
  const answers: { readonly route: string; readonly status: number; readonly text: string }[] = [];
  const sessions = new Set<string>();
  /** The cookies and the request token of the owner, as they are at this moment. */
  const noteSession = () => {
    const { cookie, 'x-csrf-token': token } = t.mine();
    for (const pair of cookie.split('; ')) {
      const value = pair.slice(pair.indexOf('=') + 1);
      for (const form of [value, decodeURIComponent(value)]) if (form) sessions.add(form);
    }
    if (token) sessions.add(token);
  };
  const { ask } = t;
  t.ask = async (route, ...given) => {
    noteSession();
    const answer = await ask(route, ...given);
    noteSession();
    answers.push({ route, status: answer.status, text: answer.text });
    return answer;
  };

  /** The name behind an ID, so that a list of writes can be read. */
  const nameOf = ({ service, target }: WorldCall): string =>
    (service === 'discord'
      ? [...gateway.members.values()].find(({ id }) => id === target)?.username
      : world[service].state.find(target ?? '')?.name) ?? String(target);

  const s = {
    t,
    world,
    /** Everything the app ever answered. */
    answers,
    /** Every cookie and request token that the owner ever had. */
    sessions,
    /** What was written with `console` here, and by the helper and all workers in any way. */
    said: () => [...spoken.said, others.said()].filter(Boolean),
    // --- what the owner does ---
    ask: t.ask,
    async settings(): Promise<SettingsAnswer> {
      return (await t.ask('GET /api/settings')).body;
    },
    async state(): Promise<Extract<StateAnswer, { unchanged: false }>> {
      const { status, body, text } = await t.ask('GET /api/state');
      if (status !== 200 || body.unchanged) throw new Error('There is no state: ' + text);
      return body;
    },
    async switch(which: Switch, on: boolean) {
      const { seen } = (await s.settings()).switches;
      return t.ask('PUT /api/settings/switches', { seen, switch: which, on });
    },
    async switchOn(which: Switch): Promise<void> {
      const { status, text } = await s.switch(which, true);
      if (status !== 200) throw new Error('The switch stayed off: ' + text);
    },
    /** The codes of what is asked about this person on their page. */
    async asked(name: string): Promise<readonly QuestionCode[]> {
      return (await t.page(name)).needs.map(({ code }) => code);
    },
    /** The question with this code, on the page of this person. */
    async need<C extends QuestionCode>(name: string, code: C): Promise<Extract<Need, { code: C }>> {
      const { needs } = await t.page(name);
      const found = needs.find((need): need is Extract<Need, { code: C }> => need.code === code);
      if (!found) throw new Error(`${name} is not asked about ${code}: ${JSON.stringify(needs)}`);
      return found;
    },
    /** What the page of this person offers under this code, once it does: a file is read by and by. */
    next: <C extends Next['code']>(name: string, code: C) =>
      t.until(async () => {
        const { next } = await t.page(name);
        return next.find((one): one is Extract<Next, { code: C }> => one.code === code) ?? false;
      }),
    /** A tap that must be taken, and what came of the work. */
    async does(route: Parameters<typeof t.tap>[0], name: string, body: object): Promise<Work> {
      const { status, body: work, text } = await t.tap(route, name, body);
      if (status !== 202) throw new Error(`${route} was refused: ${text}`);
      await s.idle();
      return t.work((work as WorkFact).id);
    },
    /** An answer about work that is there: `check`, `again` or `stop`. */
    async about(name: string, what: 'check' | 'again' | 'stop', id: number, more: object = {}) {
      const answer = await t.ask(
        `POST /api/work/:id/${what}`,
        { seen: t.seen(name) as Seen, ...(what === 'again' ? { names: null } : {}), ...more },
        { id },
      );
      await s.idle();
      return answer;
    },
    makes: (name: string, ...slots: number[]) =>
      s.does('POST /api/people/:id/make-accounts', name, {
        accounts: slots.map((slot) => ({ slot, typed_name: null })),
      }),
    ids: (server: MediaServer, ...names: string[]) =>
      names.map((name) => t.account(server, name).id),
    pair: (emby: string, jellyfin = emby) => ({
      emby: t.account('emby', emby).id,
      jellyfin: t.account('jellyfin', jellyfin).id,
    }),

    // --- what others do, without telling anybody ---
    /** Their roles from now on: the plans named here, and what everybody needs. */
    roles(name: string, ...plans: PretendRole[]): void {
      const roles = [...plans, ...PAID].map((role) => world.discord.roles[role]);
      gateway.update(world.discord.id(name), roles, true);
    },
    /**
     * Somebody who has been on the Discord server for years. The app is told, because it counts the
     * members, and takes a list that is longer than it knows for one that is not whole.
     */
    async member(name: string, ...plans: PretendRole[]): Promise<void> {
      const roles = [...plans, ...PAID].map((role) => world.discord.roles[role]);
      gateway.join(name, roles, { joined_at: LONG_AGO });
      await pause(50);
    },
    isOn: (server: MediaServer, name: string) =>
      world[server].state.get(name).policy.IsDisabled === false,
    setOn(server: MediaServer, name: string, on: boolean): void {
      world[server].state.get(name).policy.IsDisabled = !on;
    },
    /** The names of what is marked as watched there. */
    watched(server: MediaServer, name: string): readonly string[] {
      const { titles } = world[server].state;
      return [...world[server].state.get(name).marks]
        .filter(([, { Played }]) => Played)
        .map(([id]) => String(titles.find(({ Id }) => Id === id)?.Name))
        .sort();
    },
    /** They watch two more films on Emby, which are on Jellyfin too. No file has it yet. */
    watchesMore(name: string): readonly string[] {
      const both = world.emby.state.titles.filter(
        ({ Type, Name }) =>
          Type === 'Movie' &&
          !s.watched('emby', name).includes(String(Name)) &&
          world.jellyfin.state.titles.some((other) => other.Name === Name),
      );
      const more = both.slice(-2);
      if (more.length < 2) throw new Error('There are no two films left.');
      for (const { Id } of more)
        world.emby.state.get(name).marks.set(Id, {
          Played: true,
          PlayCount: 1,
          LastPlayedDate: new Date().toISOString(),
        });
      return more.map(({ Name }) => String(Name));
    },
    /** Everything this person got as a private message, the refused ones too. */
    messages: (name: string): readonly PrivateMessage[] =>
      gateway.messages.filter(({ recipient }) => recipient === world.discord.id(name)),
    /** The names of the accounts whose login arrived there and works. */
    logins: (name: string) =>
      s
        .messages(name)
        .filter(({ content }) => content.includes('Password'))
        .map((message) => world.signInWith(message)),
    /** The writes since the last time that change somebody or something: `jellyfin set_policy finn`. */
    wrote: (): string[] =>
      t.writes().map((write) => `${write.service} ${write.call} ${nameOf(write)}`),

    // --- time ---
    later(ms: number): void {
      t.later(ms);
      others.later(ms);
    },
    async signInAgain(): Promise<void> {
      if ((await t.ask('GET /api/state')).status !== 401) return;
      t.forget();
      await t.signIn();
    },
    /** Until nothing is done or about to be done. Work may still wait for somebody or something. */
    async idle(): Promise<void> {
      // Then nothing is ever done, so what would be wrong needs a moment to happen.
      if (options.app?.observeOnly) return pause(500);
      let quiet = 0;
      await t.until(async () => {
        // From an empty folder the test sees only what the owner sees.
        const { work } = options.empty ? await s.state() : t.records().view();
        const busy = work.some(
          ({ state, waits_for }) =>
            state === 'running' || (state === 'waiting' && waits_for === null),
        );
        quiet = busy ? 0 : quiet + 1;
        return quiet > 3;
      }, 15_000);
    },
    /**
     * So many minutes later the clocks of the readings run, and what follows from it is done. The
     * second reading, by `refresh`, ends only after the first, and starts no automation.
     */
    async pass(minutes: number): Promise<void> {
      s.later(minutes * MINUTE);
      await s.signInAgain();
      clock.tick(5 * MINUTE);
      clock.tick(HOUR);
      const { status, text } = await t.ask('POST /api/refresh');
      if (status !== 200) throw new Error('Nothing was read: ' + text);
      await pause(30);
      await s.idle();
    },
    /** The clocks of one minute: the engine's hour, and the own copy. */
    minute: () => clock.tick(MINUTE),
    async restart(): Promise<void> {
      await t.joined.restart();
      t.forget();
      await t.signIn();
    },
    /**
     * Ends the app as a killed container ends: whatever it saves while it stops is taken back, so the
     * next start finds its records as they are at this moment.
     */
    async kill(): Promise<void> {
      const { data } = world.folders;
      const then = readdirSync(data)
        .filter((name) => name.startsWith('jellyport-1.db'))
        .map((name) => [join(data, name), readFileSync(join(data, name))] as const);
      await t.joined.stop();
      for (const [path, bytes] of then) {
        // Into the same file, which `records` may have open, and never shorter in between.
        const file = openSync(path, existsSync(path) ? 'r+' : 'w', 0o600);
        writeSync(file, bytes, 0, bytes.length, 0);
        ftruncateSync(file, bytes.length);
        closeSync(file);
      }
    },
    /**
     * Until this file is there and can be used, asked for whenever nothing else is being read. A
     * Jellyfin backup is read some time after it was made, and until then no second one is made.
     */
    async file(which: NightlyFile, after = 0): Promise<void> {
      const { last_made_at: before } = (await s.settings()).backups.status.jellyfin;
      await t.until(async () => {
        const { status } = (await s.settings()).backups;
        const { jellyfin } = status;
        const read = which === 'jellyfin' ? jellyfin.last_read_at : status[which].last_good_at;
        if (Date.parse(read ?? '') > after) return true;
        const isMade =
          which === 'jellyfin' && (jellyfin.last_made_at !== before || jellyfin.attempt !== null);
        if (!status[which].running && !isMade)
          await t.ask('POST /api/backups/run', { file: which });
        await pause(80);
        return false;
      }, 30_000);
    },
    /** The Emby backup of the next night, twenty minutes from now, and the app has read it. */
    async nextEmbyFile(): Promise<void> {
      await s.pass(20);
      world.files.makeEmby({ at: new Date(Date.now() - 6 * MINUTE) });
      await s.file('emby_history', Date.now() - 10 * MINUTE);
    },
    async files(): Promise<void> {
      await s.file('jellyfin');
      await s.file('emby_history');
      t.writes();
    },
    async close(): Promise<void> {
      try {
        await t.close();
      } finally {
        forget();
      }
    },
  };

  try {
    if (!options.empty) {
      await t.signIn();
      await t.open();
      if (unanswered) await t.ask('POST /api/refresh');
      else await t.everybody();
      t.writes();
    }
  } catch (error) {
    await s.close().catch(() => {});
    throw error;
  }
  return s;
}
export type Scenario = Awaited<ReturnType<typeof startScenario>>;
