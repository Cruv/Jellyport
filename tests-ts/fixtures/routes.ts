/**
 * The whole app in the test world, asked over HTTP by a signed-in owner (task 3.2). The records are
 * the real ones, in the folder of the world. A second connection to them stands beside the app: it
 * prepares what only time or automation would bring, and shows what was saved.
 */
import { randomUUID } from 'node:crypto';
import { fork, type ChildProcess } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  Account,
  NewWork,
  Occasion,
  Person,
  Records,
  RecordsChange,
  Work,
} from '../../server/contracts.js';
import { openRecords } from '../../server/db/index.js';
import type {
  DiscordId,
  MediaServer,
  PersonAnswer,
  PlanId,
  Refusal,
  Route,
  RouteAnswers,
  Secret,
  ServerAccountId,
  ServerId,
  Slot,
  WorkFact,
  WorkId,
} from '../../server/http/answers.js';
import { createApp, type AppOptions, type JellyportApp } from '../../server/main.js';
import { seenOfPerson } from '../../server/people/seen.js';
import {
  repeatedWrites,
  startWorld,
  type Joined,
  type World,
  type WorldCall,
  type WorldOptions,
} from './world.js';

export const MINUTE = 60_000;
/** Read now: the world takes every `JELLYPORT_` variable away while it runs. */
const outside_log = process.env.JELLYPORT_OUTSIDE_LOG;
export const uuid = () => randomUUID();
/** A time that automation or a question goes by, so long ago. */
export const ago = (ms: number) => new Date(Date.now() - ms).toISOString() as Occasion;

export interface Answer<T = unknown> {
  readonly status: number;
  readonly headers: Headers;
  readonly body: T;
  readonly text: string;
}
export type Refused = Answer<Refusal>;

export interface RoutesOptions extends WorldOptions {
  readonly app?: AppOptions;
  /** Runs before the first start, after the connections were saved. */
  readonly prepare?: (change: RecordsChange, world: World) => void;
  /** Leaves the app unpaired and without anything. */
  readonly empty?: boolean;
  /** The test turns the same account off and on again, so it looks for repeats itself. */
  readonly repeats?: boolean;
  /** Starts the real backup helper on the two backup folders of the world. */
  readonly helper?: boolean;
}

/** The connections and plans of the world, as the settings would have saved them. */
export function connect(change: RecordsChange, world: World): void {
  const plan = (id: 'sloop' | 'brigantine' | 'galleon', slots: Slot) => ({
    id: id as string as PlanId,
    name: id,
    role_id: world.discord.roles[id] as DiscordId,
    slots,
  });
  const { emby, jellyfin, discord } = world;
  change.saveSetting('signin', { state: 'configured' });
  change.saveSetting('emby', {
    state: 'connected',
    url: emby.url,
    key: emby.key as Secret,
    server_id: emby.state.id as ServerId<'emby'>,
  });
  change.saveSetting('jellyfin', {
    state: 'connected',
    url: jellyfin.url,
    key: jellyfin.key as Secret,
    server_id: jellyfin.state.id as ServerId<'jellyfin'>,
    key_name: null,
    public_url: 'https://watch.example.test',
    template_id: jellyfin.template_id as ServerAccountId<'jellyfin'>,
  });
  change.saveSetting('discord', {
    on: true,
    token: discord.token as Secret,
    application_id: discord.application_id as DiscordId,
    server_id: discord.server_id as DiscordId,
  });
  change.saveSetting('plans', {
    required_role_ids: [discord.roles.verified, discord.roles.tos] as DiscordId[],
    plans: [plan('sloop', 1), plan('brigantine', 2), plan('galleon', 3)],
  });
  change.saveSetting('folders', world.folder_pairs);
  // Far from now, or a test at that time of day, or one that moves the clock, has a night in it that it
  // does not expect. The schedule goes by `TZ`, and by UTC without it.
  const night = (hours: number) => {
    const time = new Date(Date.now() + hours * 60 * MINUTE);
    return process.env.TZ
      ? { hour: time.getHours(), minute: time.getMinutes() }
      : { hour: time.getUTCHours(), minute: time.getUTCMinutes() };
  };
  change.saveSetting('backups', { jellyfin: night(6), emby_history: night(8), keep: 7 });
}

const RealDate = Date;
let shift = 0;
/** The time of day of this process, the app and the world in it: `Date` runs on, but later. */
class LaterDate extends RealDate {
  constructor(...given: unknown[]) {
    super(...((given.length ? given : [RealDate.now() + shift]) as [number]));
  }
  static override now(): number {
    return RealDate.now() + shift;
  }
}

export async function startRoutes(options: RoutesOptions = {}) {
  const log: string[] = [];
  let beside: Records | null = null;
  let helper = null as ChildProcess | null;
  let app: JellyportApp;
  let cookies = new Map<string, string>();
  let token = '';
  const unstub: (() => void)[] = [];

  async function prepare(world: World): Promise<void> {
    const records = await openRecords({ data_dir: world.folders.data, observe_only: false });
    try {
      records.change((change) => {
        connect(change, world);
        options.prepare?.(change, world);
      });
    } finally {
      records.close();
    }
  }
  function startHelper(world: World): void {
    const work = join(world.folders.snapshots, '..', 'work');
    mkdirSync(work, { recursive: true, mode: 0o700 });
    process.env.JELLYPORT_SNAPSHOT_DIR = world.folders.snapshots;
    unstub.push(() => delete process.env.JELLYPORT_SNAPSHOT_DIR);
    helper = fork(fileURLToPath(new URL('../../server/snapshot-helper.ts', import.meta.url)), [], {
      execArgv: ['--import', 'tsx'],
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: {
        // The guard that keeps every test on this machine, as `no-outside-setup.ts` set it. A process
        // with an `env` of its own does not get it by itself.
        NODE_OPTIONS: process.env.NODE_OPTIONS,
        JELLYPORT_OUTSIDE_LOG: outside_log,
        PATH: process.env.PATH,
        TMPDIR: process.env.TMPDIR,
        JELLYPORT_SNAPSHOT_DIR: world.folders.snapshots,
        JELLYPORT_SNAPSHOT_WORK_DIR: work,
        JELLYPORT_SNAPSHOT_METHOD: 'plugin_backup',
        JELLYPORT_EMBY_BACKUP_DIR: world.files.emby_folder,
        JELLYPORT_JELLYFIN_BACKUP_DIR: world.files.jellyfin_folder,
      },
    });
  }

  // Before the start: the parts keep the `Date.now` that they find when they are made.
  globalThis.Date = LaterDate as DateConstructor;
  const world = await startWorld({ people: 0, movies: 12, stopMs: 12_000, ...options });
  // No page, unless the test brings one. Otherwise the app would take `dist/client`, and what it
  // answers would depend on whether somebody has built the client.
  const staticDir = join(world.folders.data, '..', 'client');
  mkdirSync(staticDir);
  let url = '';
  const start = async (): Promise<JellyportApp> => {
    app = await createApp({
      demo: false,
      dataDir: world.folders.data,
      secureCookie: false,
      allowedHosts: ['127.0.0.1'],
      clientFactory: world.clientFactory,
      authClient: world.authClient,
      log: (line) => log.push(line),
      staticDir,
      ...options.app,
    });
    try {
      url = await app.listen({ host: '127.0.0.1', port: 0 });
    } catch (error) {
      await app.close();
      throw error;
    }
    return app;
  };
  let joined: Joined<JellyportApp>;
  try {
    if (!options.empty) await prepare(world);
    if (options.helper) startHelper(world);
    joined = await world.join(start);
  } catch (error) {
    helper?.kill('SIGKILL');
    for (const undo of unstub) undo();
    globalThis.Date = RealDate;
    await world.close().catch(() => {});
    throw error;
  }

  const send = async (method: string, path: string, init: RequestInit = {}) => {
    const response = await fetch(url + path, { method, redirect: 'manual', ...init });
    for (const line of response.headers.getSetCookie()) {
      const [name, value] = line.split(';')[0]!.split('=') as [string, string];
      if (value) cookies.set(name, value);
      else cookies.delete(name);
    }
    const text = await response.text();
    let body: unknown = null;
    try {
      body = JSON.parse(text);
    } catch {
      // A page, not an answer of the interface.
    }
    return { status: response.status, headers: response.headers, body, text };
  };
  const mine = () => ({
    cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join('; '),
    'x-csrf-token': token,
  });

  const self = {
    world,
    log,
    /** `stop`, `start` and `restart` on the same folder. */
    joined,
    get app() {
      return app;
    },
    get url() {
      return url;
    },
    /** Without a sign-in, or with whatever is given. */
    send,
    /** The headers of the signed-in owner. */
    mine,
    async session(): Promise<Answer<RouteAnswers['GET /api/session']>> {
      const answer = await send('GET', '/api/session', { headers: mine() });
      token = (answer.body as { token: string }).token;
      return answer as Answer<RouteAnswers['GET /api/session']>;
    },
    async signIn(name = world.jellyfin.admin.username, password = world.jellyfin.admin.password) {
      await self.session();
      const answer = await self.ask('POST /api/login', { name, password });
      if (answer.status !== 200) throw new Error('Not signed in: ' + answer.text);
      await self.session();
    },
    forget() {
      cookies = new Map();
      token = '';
    },

    /** A request of the signed-in owner. `:id` is put into the address, a query after it. */
    async ask<R extends Route>(
      route: R,
      body?: unknown,
      at: { readonly id?: number; readonly query?: string } = {},
    ): Promise<Answer<RouteAnswers[R]>> {
      const [method, path] = route.split(' ') as [string, string];
      const headers = {
        ...mine(),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      };
      const answer = await send(method, path.replace(':id', String(at.id)) + (at.query ?? ''), {
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return answer as Answer<RouteAnswers[R]>;
    },
    /** The same, where only a refusal is right. */
    async refused(route: Route, body?: unknown, at: { id?: number; query?: string } = {}) {
      const answer = (await self.ask(route, body, at)) as unknown as Refused;
      if (answer.status < 400) throw new Error(`${route} was not refused: ${answer.text}`);
      return { status: answer.status, ...answer.body };
    },

    /** Reads all three services now and answers every account in "Whose account?", as an owner would. */
    async everybody(): Promise<void> {
      await self.ask('POST /api/refresh');
      const list = async () => (await self.ask('GET /api/matches')).body;
      const say = async (route: Route, body: object) => {
        const answer = await self.ask(route, { seen: (await list()).seen, ...body });
        if (answer.status !== 200) throw new Error(answer.text);
      };
      const ask = (found: { account: { id: number }; person_id: number; slot: number }) => ({
        account: found.account.id,
        person_id: found.person_id,
        slot: found.slot,
      });
      await say('POST /api/matches/accept', { links: (await list()).same_name.map(ask) });
      for (const guess of (await list()).guesses)
        await say('POST /api/matches/accept', { links: [ask(guess)] });
      await say('POST /api/matches/not-in-discord', {
        accounts: (await list()).rest.map(({ id }) => id),
      });
    },
    /** From now on it is so much later. The backup helper is another process and does not know. */
    later(ms: number): void {
      shift += ms;
    },
    /** They have these roles in Discord from now on, and it is read. */
    async roles(name: string, ...roles: (keyof World['discord']['roles'])[]): Promise<void> {
      const given = roles.map((role) => world.discord.roles[role]);
      world.discord.gateway.update(world.discord.id(name), given);
      await self.ask('POST /api/refresh');
    },
    /** Somebody who paid stops paying, and it was seen twice, 16 minutes apart: `lost_plan`. */
    async losesPlan(name: string): Promise<void> {
      await self.roles(name, 'verified', 'tos');
      self.later(16 * MINUTE);
      await self.ask('POST /api/refresh');
    },
    /** A tap that makes work, right as the page shows it now. */
    tap(route: Route, name: string, body: object) {
      const sent = { seen: self.seen(name), request_id: uuid(), ...body };
      return self.ask(route, sent, { id: self.person(name).id }) as Promise<
        Answer<WorkFact & Refusal>
      >;
    },
    /**
     * The same, as soon as the page offers it. Until then the tap is `changed` and saves nothing. Any
     * other refusal is one.
     */
    onceOffered(route: Route, name: string, body: object) {
      return self.until(async () => {
        const answer = await self.tap(route, name, body);
        if (answer.status === 202) return answer;
        if (answer.body.code !== 'changed') throw new Error(`${route} was refused: ${answer.text}`);
        return false;
      }, 20_000);
    },

    /**
     * Until both nightly files were read, so that a copy can be offered. For Jellyfin `last_good_at`
     * does not say that: its backup is good once it was made. Without a helper, and one that has just
     * begun has not said so yet, the app reads it later, and `running` is false meanwhile. A test that
     * moves the clock before that never gets the file, because the helper stays behind.
     */
    async files(): Promise<void> {
      for (const file of ['jellyfin', 'emby_history'] as const)
        await self.until(async () => {
          const { status } = (await self.ask('GET /api/settings')).body.backups;
          const { jellyfin, emby_history } = status;
          if (file === 'jellyfin' ? jellyfin.last_read_at : emby_history.last_good_at) return true;
          const made = file === 'jellyfin' && jellyfin.last_made_at !== null;
          if (!made && !status[file].running) {
            // Only one is read at a time, and a helper that has just begun has not said so yet.
            const { status, body } = await self.ask('POST /api/backups/run', { file });
            const { code } = body as unknown as Refusal;
            if (status !== 200 && !['busy', 'history_not_ready'].includes(code))
              throw new Error(`${file} was refused: ${code}`);
          }
          return false;
        }, 20_000);
    },

    /** Whether this login works on the pretend Jellyfin. */
    canSignIn: (name: string, password: string): boolean =>
      world.signInWith({
        recipient: '',
        content: `Username: ${name}\nPassword: ${password}`,
        outcome: 'accepted',
      }) === name,

    // --- the records beside the app ---
    records(): Records {
      if (!beside) throw new Error('Call `open` first.');
      return beside;
    },
    async open(): Promise<void> {
      // The app holds the lock of the folder. This is no second app, so it opens them without.
      const { openBeside } = await import('./db-lock.js');
      beside ??= openBeside(world.folders.data);
    },
    person(name: string): Person {
      const found = self
        .records()
        .view()
        .people.find((each) => each.name === name);
      if (!found) throw new Error('No such person: ' + name);
      return found;
    },
    account(server: MediaServer, name: string): Account {
      const found = self
        .records()
        .view()
        .accounts.find((each) => each.server === server && each.name === name);
      if (!found) throw new Error(`No such account: ${server} ${name}`);
      return found;
    },
    seen(name: string) {
      const view = self.records().view();
      return seenOfPerson(view, self.person(name));
    },
    link(server: MediaServer, account: string, person: string, slot: Slot = 1): void {
      const { id } = self.account(server, account);
      const to = self.person(person).id;
      self.records().change((change) => change.linkAccount(id, to, slot));
    },
    /** What a reading would have said of them, with times of long ago. */
    was(name: string, facts: Partial<Person>): void {
      const person = { ...self.person(name), ...facts };
      self
        .records()
        .change((change) => change.readPerson({ ...person, discord_id: person.discord_id! }));
    },
    /** Work as another tap or automation would have saved it. */
    make(work: NewWork): Work {
      const made = self.records().change((change) => change.createWork(work));
      if (made.how !== 'created') throw new Error('The work was not made: ' + made.how);
      return made.work;
    },
    work: (id: WorkId) => self.records().work(id)!,
    page: async (name: string): Promise<PersonAnswer> =>
      (await self.ask('GET /api/people/:id', undefined, { id: self.person(name).id })).body,

    /** All that is saved, without what readings say of themselves, for "nothing was saved". */
    saved() {
      const { readings: _readings, ...view } = self.records().view();
      const history = self
        .records()
        .history({ before: null, person_id: null, find: null, limit: 1000 });
      return JSON.parse(
        JSON.stringify({
          ...view,
          accounts: view.accounts.map(({ last_seen_at: _at, ...account }) => account),
          history,
          settings: ['jellyfin', 'emby', 'discord', 'plans', 'switches', 'backups', 'folders'].map(
            (name) => self.records().setting(name as 'plans'),
          ),
        }),
      ) as unknown;
    },

    /** Waits until this holds, for what the engine does by itself. */
    async until<T>(
      what: () => T | null | undefined | false | Promise<T | false>,
      ms = 8_000,
    ): Promise<T> {
      const end = Date.now() + ms;
      for (;;) {
        const found = await what();
        if (found) return found;
        if (Date.now() > end) throw new Error('It did not happen: ' + what.toString());
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    },
    /**
     * Until this holds of the work. How long the work runs is up to the machine: a copy starts two
     * processes to read its files. So only the time in which it does not run counts, and it is given up
     * after eight seconds of that. Work that never stops running ends with the time of the test.
     */
    async workIs(id: WorkId, holds: (work: Work) => boolean): Promise<Work> {
      let idle_since = performance.now();
      for (;;) {
        const work = self.work(id);
        if (holds(work)) return work;
        if (work.state === 'running') idle_since = performance.now();
        if (performance.now() - idle_since > 8_000) {
          const { kind, state, waits_for, code } = work;
          throw new Error('The work stays ' + JSON.stringify({ kind, state, waits_for, code }));
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    },
    ended: (id: WorkId) => self.workIs(id, ({ finished_at }) => finished_at !== null),

    /** The writes since the last time that change somebody or something. */
    writes(): readonly WorldCall[] {
      const routine = ['open_chat', 'set_commands', 'gateway_message'];
      return world.takeWrites().filter(({ session, call }) => !session && !routine.includes(call));
    },
    async close(): Promise<void> {
      shift = 0;
      globalThis.Date = RealDate;
      const repeated = options.repeats ? [] : repeatedWrites(world.writes);
      beside?.close();
      helper?.kill('SIGKILL');
      try {
        await joined.stop();
        world.takeWrites();
      } finally {
        await world.close();
        for (const undo of unstub) undo();
      }
      if (repeated.length)
        throw new Error('Written twice: ' + repeated.map(({ call }) => call).join(', '));
    },
  };
  return self;
}
export type Routes = Awaited<ReturnType<typeof startRoutes>>;
