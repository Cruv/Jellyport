// Makes synthetic data volumes in the on-disk format of Jellyport 0.45.0.
//
//   node --import tsx scripts/make-old-volume.ts <output-dir> [--variant <name>] [--write-fixtures]
//
// Every byte of a volume is written by the released application itself, taken from git history and
// run in a temporary folder against invented media servers and a private Discord gateway. Nothing
// here knows how to write the old format. See tests-ts/fixtures/old-volume/README.md.
import assert from 'node:assert/strict';
import processes, { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import crypto, { createHash } from 'node:crypto';
import dgram from 'node:dgram';
import dns from 'node:dns';
import { once } from 'node:events';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import threads from 'node:worker_threads';
import { brotliCompressSync, constants } from 'node:zlib';
import {
  VARIANTS,
  VOLUME_FILES,
  type CarriedValues,
  type OldVolumeManifest,
  type OldVolumeVariant,
} from '../tests-ts/fixtures/old-volume/index.js';

/** 0.45.0, the version whose format this is. */
const RELEASE = '647d4bc';
/** 0.35.0, the last version that saved an Emby connection without verifying which server it is. */
const BEFORE_IDENTITIES = '07f714d';

const script = fileURLToPath(import.meta.url);
const repository = dirname(dirname(script));

// Every value below is invented. `.test` names cannot resolve, and the server, account and Discord
// IDs are patterns.
const FAKE = {
  jellyfin: {
    address: 'http://jellyfin.old-volume.test:8096',
    moved: 'http://jellyfin-moved.old-volume.test:8096',
    serverId: '0000000000000000000000000001e11f',
    keys: {
      'synthetic-jellyfin-key-first': 'Jellyport first key',
      'synthetic-jellyfin-key-second': 'Jellyport replacement key',
    } as Record<string, string>,
    publicBefore: 'https://watch.old-volume.test',
    publicAfter: 'https://members.old-volume.test/watch',
    template: '0000000000000000000000000000da7a',
    member: '0000000000000000000000000000c4e3',
  },
  emby: {
    before: 'http://emby.old-volume.test:8096',
    after: 'http://emby-moved.old-volume.test:8096',
    serverId: '00000000000000000000000000000eb1',
    key: 'synthetic-emby-key',
    member: '00000000000000000000000000000e01',
  },
  admin: {
    id: '0000000000000000000000000000ad01',
    name: 'captain',
    password: 'synthetic-password',
  },
  paths: {
    movies: { source: '/mnt/emby/movies', target: '/media/movies' },
    shows: { source: '/mnt/emby/shows', target: '/media/shows' },
  },
  // Exactly the 42 bytes the gateway fixture asks for, chosen to read as what it is.
  discordToken: 'NOT_A_REAL_DISCORD_TOKEN_JELLYPORT_OLD_VOLUME_FIXTURE_00',
  // Counts up from 1200000000000000001, a Discord ID of January 2024. The fixture never repeats one.
  discordSequence: 12_000_000,
};
const [firstKey, secondKey] = Object.keys(FAKE.jellyfin.keys) as [string, string];

type Json = Record<string, any>;
interface OldApp {
  inject(options: Json): Promise<{ statusCode: number; body: string; headers: Json }>;
  close(): Promise<void>;
  jellyport: {
    bot: { status(): { connected: boolean } };
    service: { jobTasks: Map<string, Promise<void>> };
  };
}

// ---------------------------------------------------------------------------------------------
// Where a volume may be written

function ancestors(path: string): string[] {
  const parent = dirname(path);
  return parent === path ? [path] : [path, ...ancestors(parent)];
}
/** The real location of a path whose last parts may not exist yet. */
function canonical(path: string): string {
  const full = resolve(path);
  const existing = ancestors(full).find((candidate) => existsSync(candidate))!;
  return join(realpathSync.native(existing), full.slice(existing.length));
}
const within = (path: string, parent: string) =>
  path === parent || path.startsWith(parent.endsWith(sep) ? parent : parent + sep);

/** Returns the canonical output folder, or throws. Only names are looked at; nothing is opened. */
export function safeOutput(
  path: string,
  { temporaryFolders = [tmpdir(), '/tmp'], checkout = repository } = {},
): string {
  const target = canonical(path);
  const parents = ancestors(target);
  // Both as written and with links resolved, and whatever the folder is called.
  if ([...ancestors(resolve(path)), ...parents].some((p) => existsSync(join(p, 'jellyport.db'))))
    throw new Error('Refusing to write in or under a folder that holds a jellyport.db.');
  // A temporary folder above this repository, as a careless TMPDIR can be, excuses nothing.
  const temporary = temporaryFolders
    .filter((folder) => existsSync(folder))
    .map(canonical)
    .filter((folder) => !within(canonical(checkout), folder));
  const tree = parents.find((parent) => existsSync(join(parent, '.git')));
  if (tree && !temporary.some((folder) => within(tree, folder)))
    throw new Error('Refusing to write inside a git working tree.');
  if (existsSync(target)) {
    if (!statSync(target).isDirectory()) throw new Error('The output path is not a folder.');
    // So nothing is ever replaced, and the output is never above a folder with data in it.
    if (readdirSync(target).length) throw new Error('The output folder must be new or empty.');
  }
  return target;
}

/** The output folder, and a way to take back exactly what was put there. */
export function createOutput(path: string) {
  const directory = safeOutput(path);
  const missing = ancestors(directory).filter((parent) => !existsSync(parent));
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const made: string[] = [];
  return {
    directory,
    folder(name: string) {
      const folder = join(directory, name);
      mkdirSync(folder, { mode: 0o700 });
      made.push(folder);
      return folder;
    },
    discard() {
      for (const folder of made) rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
      try {
        for (const folder of missing) rmdirSync(folder);
      } catch {
        // Somebody else has put something there since. It stays.
      }
    },
  };
}

// ---------------------------------------------------------------------------------------------
// The child process: the old application, driven as an administrator's browser would drive it

export const refused: string[] = [];
/** A tripwire for the old application's own code, not a sandbox. In this thread it replaces:
 *  - `connect` of TCP sockets and `listen` of TCP servers: only 127.0.0.1 or a local socket path;
 *  - `send` of UDP sockets, and the lookups, queries and `Resolver` classes of `dns`;
 *  - the functions of `child_process`, and `Worker` of `worker_threads`.
 *  A call to one of these is refused and recorded, and a recorded call fails the run. Code that sets
 *  out to get round it can, for example with a native module or Node's internal bindings.
 *
 *  One exception: tsx compiles the old source with esbuild, which starts a worker from its own
 *  file. That file is allowed when it brings no Node options or environment of its own, and runs
 *  outside this guard. git, tar and this process are started by the parent, which never starts the
 *  old application itself and is not guarded. */
export function guardProcess() {
  const refuse = (what: string): never => {
    refused.push(what);
    throw new Error('Outside request refused: ' + what);
  };
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (this: net.Socket, ...args: any[]) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    const options =
      first !== null && typeof first === 'object'
        ? first
        : typeof first === 'string' && !/^\d+$/.test(first)
          ? { path: first }
          : { host: args[1] };
    if (!options.path && options.host !== '127.0.0.1') refuse('connect ' + options.host);
    return Reflect.apply(connect, this, args);
  } as typeof connect;
  const listen = net.Server.prototype.listen;
  net.Server.prototype.listen = function (this: net.Server, ...args: any[]) {
    const options = args[0] !== null && typeof args[0] === 'object' ? args[0] : { host: args[1] };
    // Node uses a port before a path, and takes one that is present but undefined as any port.
    const local = options.path && !('port' in options);
    if (!local && options.host !== '127.0.0.1') refuse('listen ' + options.host);
    return Reflect.apply(listen, this, args);
  } as typeof listen;
  dgram.Socket.prototype.send = (() => refuse('datagram')) as typeof dgram.Socket.prototype.send;

  for (const [label, api] of [
    ['dns', dns],
    ['dns.promises', dns.promises],
  ] as [string, Json][]) {
    // Listening on the literal loopback address looks it up too, and asks no name server.
    const { lookup } = api;
    api.lookup = (host: string, ...rest: unknown[]) =>
      host === '127.0.0.1' ? lookup(host, ...rest) : refuse(`${label}.lookup ${host}`);
    for (const [name, owner] of [
      [label, api],
      [label + '.Resolver', api.Resolver.prototype],
    ] as [string, Json][])
      for (const key of Object.getOwnPropertyNames(owner))
        if (/^(resolve|reverse|lookupService)/.test(key))
          owner[key] = () => refuse(`${name}.${key}`);
  }

  const start: Json = processes;
  for (const key of ['spawn', 'fork', 'exec', 'execFile', 'spawnSync', 'execSync', 'execFileSync'])
    start[key] = () => refuse('child_process.' + key);
  // Also for a caller that took hold of one of these functions before now.
  (processes.ChildProcess.prototype as Json).spawn = () => refuse('ChildProcess.spawn');
  const compiler = createRequire(import.meta.resolve('tsx')).resolve('esbuild');
  const Guarded = new Proxy(threads.Worker, {
    construct(Worker, args: ConstructorParameters<typeof threads.Worker>) {
      const { execArgv = [], env } = args[1] ?? {};
      const allowed = args[0] === compiler && !execArgv.length && env === undefined;
      return allowed ? new Worker(...args) : refuse('Worker');
    },
  });
  threads.Worker.prototype.constructor = Guarded;
  (threads as Json).Worker = Guarded;
  syncBuiltinESMExports();
}

interface FakeUser {
  Id: string;
  Name: string;
  Policy: Json;
  Configuration: Json;
}
const user = (Id: string, Name: string, admin = false): FakeUser => ({
  Id,
  Name,
  Policy: { IsAdministrator: admin, IsDisabled: false, EnableAllFolders: true },
  Configuration: { DisplayMissingEpisodes: false },
});

/** Invented Jellyfin and Emby servers. They answer the old app's own clients inside this process,
 *  so there is no media listener and no address that could be mistaken for a real one. */
class MediaServers {
  jellyfin = [
    user(FAKE.admin.id, FAKE.admin.name, true),
    user(FAKE.jellyfin.template, 'crew-template'),
    user(FAKE.jellyfin.member, 'bosun'),
  ];
  emby = [user(FAKE.emby.member, 'bosun')];
  embyReachable = true;
  /** When set, the server accepts the clone's first question and never answers it. */
  stalled = false;
  readonly unhandled: string[] = [];
  private readonly passwords = new Map([[FAKE.admin.id, FAKE.admin.password]]);
  private readonly sessions = new Map<string, string>();

  install() {
    const next = globalThis.fetch;
    const hosts = new Map<string, 'emby' | 'jellyfin'>([
      [new URL(FAKE.jellyfin.address).host, 'jellyfin'],
      [new URL(FAKE.emby.before).host, 'emby'],
      [new URL(FAKE.emby.after).host, 'emby'],
    ]);
    globalThis.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      const kind = hosts.get(url.host);
      if (!kind) return next(input, init);
      const headers = new Headers(init?.headers);
      const token =
        /Token="([^"]+)"/.exec(headers.get('authorization') ?? '')?.[1] ??
        headers.get('x-emby-token') ??
        '';
      const body = init?.body ? (JSON.parse(String(init.body)) as Json) : {};
      if (kind === 'emby' && !this.embyReachable) throw new TypeError('fetch failed');
      return kind === 'emby'
        ? this.answerEmby(url, token)
        : this.answerJellyfin(init?.method ?? 'GET', url, token, body);
    };
  }
  private missing(what: string) {
    this.unhandled.push(what);
    return Response.json({}, { status: 404 });
  }
  private answerEmby(url: URL, token: string) {
    if (token !== FAKE.emby.key) return Response.json({}, { status: 401 });
    if (url.pathname === '/System/Info')
      return Response.json({ Id: FAKE.emby.serverId, Version: '4.10.1.0' });
    if (url.pathname === '/Users') return Response.json(this.emby);
    const found = this.emby.find((row) => url.pathname === '/Users/' + row.Id);
    return found ? Response.json(found) : this.missing('emby ' + url.pathname);
  }
  private answerJellyfin(method: string, url: URL, token: string, body: Json) {
    const ServerId = FAKE.jellyfin.serverId;
    const route = method + ' ' + url.pathname;
    const done = () => new Response(null, { status: 204 });
    if (route === 'GET /System/Info/Public') return Response.json({ Id: ServerId });
    if (route === 'POST /Users/AuthenticateByName') {
      const User = this.jellyfin.find((row) => row.Name === body.Username);
      if (!User || this.passwords.get(User.Id) !== body.Pw)
        return Response.json({}, { status: 401 });
      const AccessToken = 'synthetic-session-' + this.sessions.size;
      this.sessions.set(AccessToken, User.Id);
      return Response.json({ ServerId, User, AccessToken });
    }
    const session = this.sessions.get(token);
    if (session && route === 'GET /Users/Me')
      return Response.json(this.jellyfin.find((row) => row.Id === session));
    if (session && route === 'POST /Sessions/Logout') return done();
    if (!Object.hasOwn(FAKE.jellyfin.keys, token)) return Response.json({}, { status: 401 });
    if (route === 'GET /System/Info')
      return Response.json({ Id: ServerId, ProductName: 'Jellyfin Server', Version: '10.11.0' });
    if (route === 'GET /Auth/Keys')
      return Response.json({
        Items: Object.entries(FAKE.jellyfin.keys).map(([AccessToken, AppName]) => ({
          AccessToken,
          AppName,
        })),
      });
    if (route === 'GET /Users') return Response.json(this.jellyfin);
    if (route === 'POST /Users/New') {
      const created = user(
        (0xc0000 + this.jellyfin.length).toString(16).padStart(32, '0'),
        body.Name,
      );
      this.jellyfin.push(created);
      this.passwords.set(created.Id, body.Password);
      return Response.json(created);
    }
    if (route === 'GET /api-docs/openapi.json') {
      if (this.stalled) return new Promise<Response>(() => {});
      return Response.json({ openapi: '3.0.4', paths: {} });
    }
    if (url.pathname === '/DisplayPreferences/usersettings')
      return method === 'GET' ? Response.json({ CustomPrefs: {} }) : done();
    const [, id, action] = /^\/Users\/([^/]+)(?:\/(\w+))?$/.exec(url.pathname) ?? [];
    const found = this.jellyfin.find((row) => row.Id === id);
    if (found && method === 'GET' && !action) return Response.json(found);
    if (found && method === 'POST' && action === 'Policy') {
      found.Policy = body;
      return done();
    }
    if (found && method === 'POST' && action === 'Configuration') {
      found.Configuration = body;
      return done();
    }
    if (found && method === 'POST' && action === 'Password') {
      this.passwords.set(found.Id, body.NewPw);
      return done();
    }
    return this.missing('jellyfin ' + route);
  }
}

/** One administrator's browser: a cookie, a CSRF token and the public HTTP routes. */
class Administrator {
  private cookie = '';
  private csrf = '';
  constructor(readonly app: OldApp) {}
  async request(url: string, payload?: unknown, method = payload === undefined ? 'GET' : 'POST') {
    const response = await this.app.inject({
      method,
      url,
      headers: {
        host: 'localhost',
        origin: 'http://localhost',
        cookie: this.cookie,
        'x-csrf-token': this.csrf,
      },
      ...(payload === undefined ? {} : { payload }),
    });
    const cookies = [response.headers['set-cookie'] ?? []].flat() as string[];
    this.cookie = cookies[0]?.split(';')[0] ?? this.cookie;
    const data = JSON.parse(response.body) as Json;
    if (response.statusCode >= 300)
      throw new Error(`${method} ${url} returned ${response.statusCode}: ${data.detail}`);
    this.csrf = data.csrf_token ?? data.session?.csrf_token ?? this.csrf;
    return data;
  }
  async signIn() {
    await this.request('/api/session');
    await this.request('/api/login', {
      username: FAKE.admin.name,
      password: FAKE.admin.password,
    });
  }
  /** Everything short of Discord, as a working installation has it. */
  async connect() {
    await this.pair();
    await this.save({
      emby_url: FAKE.emby.before,
      emby_api_key: FAKE.emby.key,
      path_mappings: [FAKE.paths.movies],
    });
  }
  async pair() {
    await this.request('/api/session');
    await this.request('/api/setup/connect', {
      jellyfin_url: FAKE.jellyfin.address,
      api_key: firstKey,
    });
    await this.request('/api/setup/complete', {
      template_user_id: FAKE.jellyfin.template,
      jellyfin_public_url: FAKE.jellyfin.publicBefore,
    });
    await this.signIn();
  }
  async save(changes: Json) {
    const { field_revisions } = await this.request('/api/settings');
    await this.request(
      '/api/settings',
      {
        changes,
        expected_revisions: Object.fromEntries(
          Object.keys(changes).map((key) => [key, field_revisions[key] ?? '0']),
        ),
      },
      'PUT',
    );
  }
  replaceKey() {
    return this.request('/api/auth/service-key', { api_key: secondKey });
  }
}

async function until(what: string, check: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 300; i++) {
    if (await check()) return;
    await pause(50);
  }
  throw new Error('Timed out waiting for ' + what);
}

async function startOldApp(tree: string, dataDir: string): Promise<OldApp> {
  const { createApp } = await import(pathToFileURL(join(tree, 'server/main.ts')).href);
  // Not demo mode: 0.45.0 has no sign-in or connections of its own there. The invented servers
  // and the network guard stand in its place.
  return createApp({ demo: false, dataDir, secureCookie: false, allowedHosts: [] });
}

type Act = (admin: Administrator, app: OldApp) => Promise<unknown>;
/** Runs the old app, has the administrator do something, and closes it cleanly. */
async function session(tree: string, dataDir: string, act: Act) {
  const app = await startOldApp(tree, dataDir);
  await act(new Administrator(app), app);
  await app.close();
}
/** The same for an installation that is already set up, but leaves the app running to be killed. */
async function lastSession(tree: string, dataDir: string, act: Act) {
  const app = await startOldApp(tree, dataDir);
  const admin = new Administrator(app);
  await admin.signIn();
  await act(admin, app);
}

/** The old repository's own Discord fixture, a loopback guild for the real discord.js client. Its
 *  random IDs and token are fixed here so that every run carries the same values. */
async function startDiscord(tree: string) {
  const { startGateway } = await import(
    pathToFileURL(join(tree, 'tests-ts/fixtures/gateway.ts')).href
  );
  const { randomBytes, randomInt } = crypto;
  const fixed = Buffer.from(FAKE.discordToken, 'base64url');
  Object.assign(crypto, {
    randomInt: () => FAKE.discordSequence,
    randomBytes: (size: number) => (size === fixed.length ? fixed : randomBytes(size)),
  });
  syncBuiltinESMExports();
  try {
    return await startGateway();
  } finally {
    Object.assign(crypto, { randomBytes, randomInt });
    syncBuiltinESMExports();
  }
}

type Discord = Awaited<ReturnType<typeof startDiscord>>;
/** Discord as the owner sets it up in the old app, with every plan role chosen. */
async function connectDiscord(admin: Administrator, app: OldApp, discord: Discord, extra = {}) {
  const { ids } = discord;
  await admin.save({
    discord_enabled: true,
    discord_bot_token: discord.token,
    discord_application_id: ids.bot,
    discord_guild_id: ids.guild,
    discord_admin_role_id: ids.admin,
    new_subscriber_source: 'mee6_roles',
    onboarding_roles: {
      guild_id: ids.guild,
      verified_role_id: ids.verified,
      tos_role_id: ids.tos,
      tiers: [
        { tier_id: 'sloop', role_id: ids.sloop },
        { tier_id: 'brigantine', role_id: ids.brigantine },
        { tier_id: 'galleon', role_id: ids.galleon },
      ],
    },
    ...extra,
  });
  await until('Discord', () => app.jellyport.bot.status().connected);
}

/** The old recovery command, run beside the running app. The documented order is to stop the app,
 *  reset, and start it again. The second review of this script did that and found the same carried
 *  values. This way they are also only in the -wal, as in the other variants. */
async function resetSignIn(tree: string, ...options: string[]) {
  const command = join(tree, 'server/reset-auth.ts');
  process.argv = [process.execPath, command, ...options];
  await import(pathToFileURL(command).href);
  assert.equal(process.exitCode, undefined, 'The reset command failed.');
}

type Stage = (tree: string, dataDir: string, media: MediaServers) => Promise<void>;
/** Each variant is set up, closed cleanly, and then changed by a run that is killed. */
const STAGES: Record<OldVolumeVariant | 'before-identities', Stage> = {
  async full(tree, dataDir, media) {
    const discord = await startDiscord(tree);
    media.install();
    const { ids } = discord;
    const paid = discord.join('gunner', [ids.verified, ids.tos]);
    await session(tree, dataDir, async (admin, app) => {
      await admin.connect();
      await connectDiscord(admin, app, discord, {
        auto_create_new_subscribers: true,
        auto_provision: true,
        auto_disable: true,
      });
      await until('the first member list', () => discord.traffic.lists > 0);
      await admin.request('/api/user-mappings', {
        source_user_id: FAKE.emby.member,
        target_user_id: FAKE.jellyfin.member,
      });
      // A member buys a plan: the old app makes the account, links it and sends the login.
      discord.update(paid, [ids.verified, ids.tos, ids.sloop]);
      await until('the new member', () => discord.messages.length === 1);
      await until('the finished job', () => app.jellyport.service.jobTasks.size === 0);
    });
    await lastSession(tree, dataDir, async (admin, app) => {
      await until('Discord', () => app.jellyport.bot.status().connected);
      await admin.replaceKey();
      await admin.save({ emby_url: FAKE.emby.after });
      await admin.save({
        jellyfin_public_url: FAKE.jellyfin.publicAfter,
        path_mappings: [FAKE.paths.movies, FAKE.paths.shows],
      });
      media.stalled = true;
      const jobs: string[] = [];
      for (const username of ['cook', 'lookout']) {
        const { id } = await admin.request('/api/accounts/clone/review', {
          source_user_id: FAKE.jellyfin.member,
          expected_source_username: 'bosun',
          accounts: [{ username, family: false }],
        });
        jobs.push((await admin.request('/api/accounts/clone', { review_id: id })).id);
      }
      await until('one running and one waiting job', async () => {
        const states = await Promise.all(jobs.map((id) => admin.request('/api/jobs/' + id)));
        return states[0]!.status === 'running' && states[1]!.status === 'queued';
      });
    });
    assert.equal(discord.traffic.external, 0);
    assert.deepEqual(discord.traffic.unhandled, []);
  },

  async 'no-discord'(tree, dataDir, media) {
    media.install();
    await session(tree, dataDir, (admin) => admin.pair());
    await lastSession(tree, dataDir, async (admin) => {
      await admin.replaceKey();
      await admin.save({ jellyfin_public_url: FAKE.jellyfin.publicAfter });
    });
  },

  async fresh(tree, dataDir, media) {
    media.install();
    await startOldApp(tree, dataDir);
  },

  /** Run with 0.35.0, which saves an Emby address and key without asking the server who it is. */
  async 'before-identities'(tree, dataDir, media) {
    media.install();
    await session(tree, dataDir, (admin) => admin.connect());
  },
  /** 0.45.0 takes that volume over while Emby is unreachable, so it never learns the server ID. */
  async 'emby-never-verified'(tree, dataDir, media) {
    media.embyReachable = false;
    media.install();
    await session(tree, dataDir, async () => {});
    await lastSession(tree, dataDir, async (admin) => {
      await admin.replaceKey();
      await admin.save({ jellyfin_public_url: FAKE.jellyfin.publicAfter });
    });
  },
  /** The same upgrade, after which the owner clears the Emby address. */
  async 'emby-cleared'(tree, dataDir, media) {
    media.embyReachable = false;
    media.install();
    await session(tree, dataDir, async () => {});
    await lastSession(tree, dataDir, (admin) => admin.save({ emby_url: '' }));
  },
  async 'emby-disconnected'(tree, dataDir, media) {
    media.install();
    await session(tree, dataDir, (admin) => admin.connect());
    await lastSession(tree, dataDir, (admin) => admin.save({ emby_url: '' }));
  },
  async 'emby-no-key'(tree, dataDir, media) {
    media.install();
    await session(tree, dataDir, (admin) => admin.connect());
    // Only a direct call to the route can do this. The old settings page leaves a blank key out.
    await lastSession(tree, dataDir, (admin) => admin.save({ emby_api_key: null }));
  },
  /** An address saved on the old settings page with the key left blank, which it then leaves out. */
  async 'emby-address-only'(tree, dataDir, media) {
    media.install();
    await session(tree, dataDir, (admin) => admin.pair());
    await lastSession(tree, dataDir, (admin) => admin.save({ emby_url: FAKE.emby.before }));
  },
  async 'emby-no-address'(tree, dataDir, media) {
    media.install();
    await session(tree, dataDir, (admin) => admin.pair());
    await lastSession(tree, dataDir, (admin) => admin.save({ emby_api_key: FAKE.emby.key }));
  },

  async 'signin-reset'(tree, dataDir, media) {
    media.install();
    await session(tree, dataDir, (admin) => admin.connect());
    await lastSession(tree, dataDir, () => resetSignIn(tree));
  },
  /** The same for a Jellyfin that has moved: only the sign-in row gets the new address. */
  async 'signin-reset-moved'(tree, dataDir, media) {
    media.install();
    await session(tree, dataDir, (admin) => admin.connect());
    await lastSession(tree, dataDir, () => resetSignIn(tree, '--server-url', FAKE.jellyfin.moved));
  },

  async 'discord-off'(tree, dataDir, media) {
    const discord = await startDiscord(tree);
    media.install();
    await session(tree, dataDir, async (admin, app) => {
      await admin.pair();
      await connectDiscord(admin, app, discord);
    });
    await lastSession(tree, dataDir, async (admin, app) => {
      await until('Discord', () => app.jellyport.bot.status().connected);
      await admin.save({ discord_enabled: false });
    });
    assert.equal(discord.traffic.external, 0);
    assert.deepEqual(discord.traffic.unhandled, []);
  },
};

async function child(stage: keyof typeof STAGES, tree: string, dataDir: string) {
  // Never outlive the parent, however it ends.
  process.on('disconnect', () => process.exit(1));
  guardProcess();
  const media = new MediaServers();
  await STAGES[stage](tree, dataDir, media);
  assert.deepEqual(refused, [], 'The old application tried to leave this process.');
  assert.deepEqual(media.unhandled, [], 'The old application asked something unexpected.');
  // The parent now stops this process without warning. Nothing here closes the database.
  process.send!('done');
}

// ---------------------------------------------------------------------------------------------
// The parent process

const running = new Set<ChildProcess>();

function extract(work: string, commit: string): string {
  const tree = join(work, 'old-' + commit);
  mkdirSync(tree);
  const archive = tree + '.tar';
  execFileSync('git', ['-C', repository, 'archive', '--format=tar', '-o', archive, commit]);
  execFileSync('tar', ['-xf', archive, '-C', tree]);
  symlinkSync(join(repository, 'node_modules'), join(tree, 'node_modules'), 'dir');
  return tree;
}

/** Runs one stage of the old application and then kills it, as a power cut or `docker kill` would. */
async function runStage(work: string, stage: keyof typeof STAGES, tree: string, dataDir: string) {
  const temporary = join(work, 'tmp');
  mkdirSync(temporary, { recursive: true });
  const process_ = spawn(
    process.execPath,
    ['--import', import.meta.resolve('tsx'), script, '--stage', stage, tree, dataDir],
    {
      cwd: tree,
      // A new environment, so that nothing set for a real installation reaches the old code.
      env: {
        PATH: process.env.PATH,
        TMPDIR: temporary,
        TZ: 'Etc/UTC',
        JELLYPORT_DATA_DIR: dataDir,
        JELLYPORT_DEMO: 'false',
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    },
  );
  running.add(process_);
  let output = '';
  for (const stream of [process_.stdout!, process_.stderr!])
    stream.setEncoding('utf8').on('data', (text: string) => (output += text));
  const exited = once(process_, 'exit');
  let finished = false;
  process_.on('message', (message) => {
    finished = message === 'done';
    process_.kill('SIGKILL');
  });
  const deadline = setTimeout(() => process_.kill('SIGKILL'), 120_000);
  await exited;
  clearTimeout(deadline);
  running.delete(process_);
  if (!finished) throw new Error(`The old application did not finish "${stage}".\n${output}`);
}

const digest = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');

type Decrypt = (value: Uint8Array) => Json;
/** What the old volume holds of everything the new app reads. Opening a database changes the files
 *  beside it: pass a copy. */
export function inspect(directory: string, decrypt: Decrypt) {
  const db = new DatabaseSync(join(directory, 'jellyport.db'));
  try {
    const names = db
      .prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name")
      .all()
      .map((row) => String(row.name));
    const tables = Object.fromEntries(
      names.map((name) => [
        name,
        Number(db.prepare(`SELECT count(*) AS n FROM "${name}"`).get()!.n),
      ]),
    );
    const { user_version } = db.prepare('PRAGMA user_version').get() as { user_version: number };
    const rows = (sql: string) =>
      Object.fromEntries(
        db
          .prepare(sql)
          .all()
          .map((row) => [String(row.key), decrypt(row.encrypted as Uint8Array)]),
      );
    if (!names.length)
      return { tables, user_version, carried: null, settings: null, auth: null, identities: {} };
    const settings = rows('SELECT id AS key, encrypted FROM settings')['1'] ?? null;
    const auth = rows('SELECT id AS key, encrypted FROM auth_state')['1'] ?? null;
    const identities = rows(
      'SELECT kind AS key, encrypted FROM media_server_identities ORDER BY kind',
    );
    const rules = settings?.onboarding_roles;
    const carried: CarriedValues = {
      sign_in: auth?.kind ?? null,
      jellyfin: settings?.jellyfin_url
        ? {
            settings_address: settings.jellyfin_url,
            sign_in_address: auth?.serverUrl ?? null,
            api_key: settings.jellyfin_api_key,
            api_key_name: auth?.apiKeyName ?? null,
            // A volume from before 0.36.0 has no `jellyfin` row. The old app then uses the sign-in.
            server_id: identities.jellyfin?.id ?? auth?.serverId,
            public_address: settings.jellyfin_public_url,
            template_account_id: settings.template_user_id,
          }
        : null,
      emby:
        settings?.emby_url || settings?.emby_api_key || identities.emby
          ? {
              address: settings?.emby_url ?? '',
              api_key: settings?.emby_api_key ?? '',
              server_id: identities.emby?.id ?? null,
            }
          : null,
      path_mappings: settings?.path_mappings ?? [],
      discord_enabled: settings?.discord_enabled ?? false,
      discord: settings?.discord_bot_token
        ? {
            token: settings.discord_bot_token,
            application_id: settings.discord_application_id,
            server_id: settings.discord_guild_id,
          }
        : null,
      roles: rules
        ? {
            plans: rules.tiers.map((row: Json) => {
              const tier = settings.membership_tiers.find(
                (value: Json) => value.id === row.tier_id,
              );
              return { name: tier.name, role_id: row.role_id, accounts: tier.account_limit };
            }),
            verified_role_id: rules.verified_role_id,
            tos_role_id: rules.tos_role_id,
          }
        : null,
    };
    // The only random part of the sign-in state, and of no use to anybody else.
    delete auth?.generation;
    return { tables, user_version, carried, settings, auth, identities };
  } finally {
    db.close();
  }
}
type Inspection = ReturnType<typeof inspect>;

/** The three switches of the old settings that act on their own. */
export const automaticSwitches = ({ settings }: Pick<Inspection, 'settings'>) =>
  settings && {
    auto_create_new_subscribers: Boolean(settings.auto_create_new_subscribers),
    auto_provision: Boolean(settings.auto_provision),
    auto_disable: Boolean(settings.auto_disable),
  };

interface Expectation {
  holds: string;
  /** Without and with the changes that exist only in the -wal. */
  before: CarriedValues | null;
  after: CarriedValues;
  identities: string[];
}
/** What was asked for, written out separately from what was found. */
function expectations(): Record<OldVolumeVariant, Expectation> {
  const jellyfin = {
    settings_address: FAKE.jellyfin.address,
    sign_in_address: FAKE.jellyfin.address,
    api_key: firstKey,
    api_key_name: FAKE.jellyfin.keys[firstKey]!,
    server_id: FAKE.jellyfin.serverId,
    public_address: FAKE.jellyfin.publicBefore,
    template_account_id: FAKE.jellyfin.template,
  };
  const renewed = {
    ...jellyfin,
    api_key: secondKey,
    api_key_name: FAKE.jellyfin.keys[secondKey]!,
    public_address: FAKE.jellyfin.publicAfter,
  };
  const emby = {
    address: FAKE.emby.before,
    api_key: FAKE.emby.key,
    server_id: FAKE.emby.serverId as string | null,
  };
  const id = (n: number) => String(BigInt(FAKE.discordSequence) * 100_000_000_000n + BigInt(n));
  const paired: CarriedValues = {
    sign_in: 'configured',
    jellyfin,
    emby: null,
    path_mappings: [],
    discord_enabled: false,
    discord: null,
    roles: null,
  };
  const connected: CarriedValues = { ...paired, emby, path_mappings: [FAKE.paths.movies] };
  const unverified: CarriedValues = { ...connected, emby: { ...emby, server_id: null } };
  const crew = {
    discord_enabled: true,
    discord: { token: FAKE.discordToken, application_id: id(2), server_id: id(1) },
    roles: {
      plans: [
        { name: 'Sloop', role_id: id(5), accounts: 1 },
        { name: 'Brigantine', role_id: id(6), accounts: 2 },
        { name: 'Galleon', role_id: id(7), accounts: 3 },
      ],
      verified_role_id: id(8),
      tos_role_id: id(9),
    },
  };
  return {
    full: {
      holds:
        'Everything configured and used, with the automatic switches on, one finished, one running and one waiting job.',
      before: { ...connected, ...crew },
      after: {
        ...connected,
        ...crew,
        jellyfin: renewed,
        emby: { ...emby, address: FAKE.emby.after },
        path_mappings: [FAKE.paths.movies, FAKE.paths.shows],
      },
      identities: ['emby', 'jellyfin'],
    },
    'no-discord': {
      holds: 'Sign-in and Jellyfin only.',
      before: paired,
      after: { ...paired, jellyfin: renewed },
      identities: ['jellyfin'],
    },
    fresh: {
      holds: 'The first start, with nothing configured and no settings row.',
      before: null,
      after: { ...paired, sign_in: 'pending', jellyfin: null },
      identities: [],
    },
    'emby-never-verified': {
      holds:
        'Upgraded from 0.35.0 while Emby was unreachable: the Emby address and key are saved, and no server ID is known. There is no identity row of any kind, so no unverified_emby row either.',
      before: unverified,
      after: { ...unverified, jellyfin: renewed },
      identities: [],
    },
    'emby-cleared': {
      holds:
        'Emby disconnected before it was ever verified: an unverified_emby row with the former address and no key. The Emby address and key in the settings are empty.',
      before: unverified,
      after: { ...unverified, emby: null },
      identities: ['unverified_emby'],
    },
    'emby-disconnected': {
      holds:
        'Emby verified and later disconnected: the emby identity row stays, and the Emby address and key in the settings are empty.',
      before: connected,
      after: { ...connected, emby: { ...emby, address: '', api_key: '' } },
      identities: ['emby', 'jellyfin'],
    },
    'emby-no-key': {
      holds:
        'The Emby key removed from a verified connection: the address and the emby identity row stay, and the key is empty. Only a direct call to the settings route does this; the old settings page cannot.',
      before: connected,
      after: { ...connected, emby: { ...emby, api_key: '' } },
      identities: ['emby', 'jellyfin'],
    },
    'emby-address-only': {
      holds:
        'An Emby address saved with the key left blank on the old settings page: the key is empty and there is no emby row.',
      before: paired,
      after: { ...paired, emby: { ...emby, api_key: '', server_id: null } },
      identities: ['jellyfin'],
    },
    'emby-no-address': {
      holds: 'An Emby key saved without an address: the address is empty and there is no emby row.',
      before: paired,
      after: { ...paired, emby: { address: '', api_key: FAKE.emby.key, server_id: null } },
      identities: ['jellyfin'],
    },
    'signin-reset': {
      holds:
        'A working installation after the reset-auth command: sign-in is pending, and the Jellyfin address, key and identity row are all still there.',
      before: connected,
      after: { ...connected, sign_in: 'pending', jellyfin: { ...jellyfin, api_key_name: null } },
      identities: ['emby', 'jellyfin'],
    },
    'signin-reset-moved': {
      holds:
        'A working installation after reset-auth --server-url with a new address: sign-in is pending with the new Jellyfin address, and the settings still have the old one.',
      before: connected,
      after: {
        ...connected,
        sign_in: 'pending',
        jellyfin: { ...jellyfin, sign_in_address: FAKE.jellyfin.moved, api_key_name: null },
      },
      identities: ['emby', 'jellyfin'],
    },
    'discord-off': {
      holds: 'Discord switched off: the token, the IDs and the roles are all still saved.',
      before: { ...paired, ...crew },
      after: { ...paired, ...crew, discord_enabled: false },
      identities: ['jellyfin'],
    },
  };
}

/** The names of the values that differ, and every name when one side has no values at all. */
export function differences(left: unknown, right: unknown, path = ''): string[] {
  const plain = (value: unknown): value is Json =>
    value !== null && typeof value === 'object' && !Array.isArray(value);
  if (!path) [left, right] = [left ?? {}, right ?? {}];
  if (plain(left) && plain(right))
    return [...new Set([...Object.keys(left), ...Object.keys(right)])].flatMap((key) =>
      differences(left[key], right[key], path ? `${path}.${key}` : key),
    );
  return JSON.stringify(left) === JSON.stringify(right) ? [] : [path];
}

const UPGRADED: OldVolumeVariant[] = ['emby-never-verified', 'emby-cleared'];
/** What the old source runs on, next to Node itself. These are this checkout's, not its own. */
const PACKAGES = ['fastify', 'discord.js', '@discordjs/rest', '@discordjs/ws', 'ws', 'undici'];

const versionIn = (directory: string) =>
  JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')).version as string;

async function makeVariant(work: string, variant: OldVolumeVariant, folder: string) {
  const tree = join(work, 'old-' + RELEASE);
  const dataDir = join(work, 'volume-' + variant);
  const older = join(work, 'old-' + BEFORE_IDENTITIES);
  if (UPGRADED.includes(variant)) {
    if (!existsSync(older)) extract(work, BEFORE_IDENTITIES);
    await runStage(work, 'before-identities', older, dataDir);
  }
  await runStage(work, variant, tree, dataDir);

  // The process is dead, so these files are final. Look only at copies: opening the volume here
  // would fold the -wal into the database.
  const { SecretCipher } = await import(pathToFileURL(join(tree, 'server/crypto.ts')).href);
  const cipher = new SecretCipher(readFileSync(join(dataDir, 'secret.key'), 'utf8'));
  const look = (files: readonly string[]) => {
    const copy = mkdtempSync(join(work, 'copy-'));
    for (const file of files) copyFileSync(join(dataDir, file), join(copy, file));
    return inspect(copy, (value) => cipher.decrypt(value));
  };
  const withWal = look(['jellyport.db', 'jellyport.db-wal']);
  const withoutWal = look(['jellyport.db']);
  const { holds, before, after, identities } = expectations()[variant];
  assert.deepEqual(withWal.carried, after);
  assert.deepEqual(withoutWal.carried, before);
  assert.deepEqual(Object.keys(withWal.identities), identities);
  const changed = differences(withWal.carried, withoutWal.carried);
  assert.ok(changed.length, 'The -wal must hold a value that the new app reads.');

  const manifest: OldVolumeManifest = {
    variant,
    holds,
    written_by: { version: versionIn(tree), commit: RELEASE },
    ...(UPGRADED.includes(variant)
      ? { upgraded_from: { version: versionIn(older), commit: BEFORE_IDENTITIES } }
      : {}),
    runtime: {
      node: process.versions.node,
      sqlite: process.versions.sqlite!,
      packages: Object.fromEntries(
        PACKAGES.map((name) => [name, versionIn(join(tree, 'node_modules', name))]),
      ),
    },
    user_version: withWal.user_version,
    files: Object.fromEntries(
      VOLUME_FILES.map((name) => {
        const data = readFileSync(join(dataDir, name));
        return [name, { bytes: data.length, sha256: digest(data) }];
      }),
    ) as OldVolumeManifest['files'],
    carried: after,
    auth_state: withWal.auth!,
    identity_rows: withWal.identities,
    without_wal: { differs: changed, carried: before, tables: withoutWal.tables },
    not_carried: { automatic_switches: automaticSwitches(withWal) },
    tables: withWal.tables,
  };
  const volume = join(folder, 'volume');
  mkdirSync(volume, { mode: 0o700 });
  for (const name of VOLUME_FILES)
    writeFileSync(join(volume, name), readFileSync(join(dataDir, name)), { mode: 0o600 });
  const text = await formatted(manifest);
  writeFileSync(join(folder, 'manifest.json'), text);
  return { volume, text };
}

async function formatted(manifest: OldVolumeManifest) {
  const { format } = await import('prettier');
  return format(JSON.stringify(manifest), { parser: 'json', printWidth: 100 });
}

/** Text only: git never holds a database or a key file. */
function writeFixture(variant: OldVolumeVariant, volume: string, manifest: string) {
  const directory = join(repository, 'tests-ts/fixtures/old-volume', variant);
  mkdirSync(directory, { recursive: true });
  for (const name of VOLUME_FILES) {
    // Whole pages repeat at a distance that only a large window sees, above all in the -wal.
    const encoded = brotliCompressSync(readFileSync(join(volume, name)), {
      params: { [constants.BROTLI_PARAM_LGWIN]: 24 },
    }).toString('base64');
    writeFileSync(join(directory, name + '.br.b64'), encoded.replace(/.{1,100}/g, '$&\n'));
  }
  writeFileSync(join(directory, 'manifest.json'), manifest);
}

async function main(args: string[]) {
  const usage =
    'Usage: node --import tsx scripts/make-old-volume.ts <output-dir> ' +
    `[--variant ${VARIANTS.join('|')}] [--write-fixtures]`;
  let output: string | undefined;
  let variants: readonly OldVolumeVariant[] = VARIANTS;
  let fixtures = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--write-fixtures') fixtures = true;
    else if (arg === '--variant') {
      const chosen = VARIANTS.find((name) => name === args[i + 1]);
      if (!chosen) throw new Error(usage);
      variants = [chosen];
      i++;
    } else if (arg.startsWith('-') || output !== undefined) throw new Error(usage);
    else output = arg;
  }
  if (!output) throw new Error(usage);
  const target = createOutput(output);

  const work = realpathSync(mkdtempSync(join(tmpdir(), 'jellyport-old-volume-')));
  let complete = false;
  const clean = () => {
    for (const process_ of running) process_.kill('SIGKILL');
    rmSync(work, { recursive: true, force: true, maxRetries: 3 });
    if (!complete) target.discard();
  };
  const interrupted = () => {
    clean();
    process.exit(130);
  };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.once(signal, interrupted);
  try {
    extract(work, RELEASE);
    const finished: Parameters<typeof writeFixture>[] = [];
    for (const variant of variants) {
      const { volume, text } = await makeVariant(work, variant, target.folder(variant));
      finished.push([variant, volume, text]);
    }
    if (fixtures) for (const fixture of finished) writeFixture(...fixture);
    complete = true;
    for (const [variant, volume] of finished) console.log(`${variant}: ${volume}`);
  } finally {
    clean();
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(script)) {
  const args = process.argv.slice(2);
  try {
    if (args[0] === '--stage' && process.send)
      await child(args[1] as keyof typeof STAGES, args[2]!, args[3]!);
    else await main(args);
  } catch (error) {
    console.error(args[0] === '--stage' ? error : (error as Error).message);
    process.exit(1);
  }
}
