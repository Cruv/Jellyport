/**
 * The test world (decision J of docs/rewrite/design/04-architecture.md): an Emby, a Jellyfin, a
 * Discord server and the two nightly files, all invented and all on this machine.
 *
 *   const world = await startWorld();
 *   const engine = await world.join(() => startEngine(world.jellyfin.url, ...)); // closed for you
 *   world.inject({ service: 'jellyfin', call: 'make_account', fault: { kind: 'lost' } });
 *   ...
 *   expect(world.takeWrites()).toMatchObject([{ call: 'make_account', target: 'pepper_moth' }]);
 *   await world.close();
 *
 * - Every request goes through a front door that writes it down before anything else happens. A
 *   write that `takeWrites` never returned makes `close` fail, so every test ends with that list.
 * - `close` also fails after a request to an address outside this machine, after a request that the
 *   pretend service does not have, and when an injected fault never did what it says.
 * - The accounts, titles and people are those of the demo (`server/demo.ts`). What somebody else
 *   does is done there directly: `world.jellyfin.state.get('juniper').policy.IsDisabled = true`.
 * - Only one world at a time: it guards the network of the whole process. A worker thread and a
 *   child process are NOT covered: what they send is neither refused nor written down. Nor is a
 *   proxy on this machine that code names itself. The proxy variables are cleared, but a Node that was
 *   started to use them keeps them, so no world starts in such a process.
 *
 * Believed, not verified. Nobody has compared these three with a real Jellyfin yet:
 * - it refuses permissions without `AuthenticationProviderId` or `PasswordResetProviderId` (400);
 * - it refuses to turn off an administrator, or to take the right from the last one (403);
 * - it ends the sessions of an account that is turned off.
 */
import dgram from 'node:dgram';
import dns from 'node:dns';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import http, {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type Server,
  type ServerResponse,
} from 'node:http';
import https from 'node:https';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { crc32, deflateRawSync } from 'node:zlib';
import WebSocket, { WebSocketServer } from 'ws';
import type { ClientFactory, JsonObject } from '../../server/media.js';
import { isObject, MediaClient } from '../../server/media.js';
import { nameKey } from '../../server/identity.js';
import { JellyfinAuthClient } from '../../server/jellyfin-auth.js';
import {
  DemoServers,
  PRETEND_ROLES,
  type PretendCallName,
  type PretendRole,
  type PretendServer,
} from '../../server/demo.js';
import { startGateway, type PrivateMessage } from './gateway.js';

const sha256 = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const require = createRequire(import.meta.url);

// =============================================================================================
// What is written down, and what can go wrong
// =============================================================================================

export const WORLD_SERVICES = ['emby', 'jellyfin', 'discord'] as const;
export type WorldService = (typeof WORLD_SERVICES)[number];
export type DiscordCallName =
  | 'gateway'
  | 'bot'
  | 'servers'
  | 'application'
  | 'server'
  | 'roles'
  | 'channels'
  | 'members'
  | 'member'
  | 'set_commands'
  | 'open_chat'
  | 'send_message'
  /** Over the live connection. */
  | 'identify'
  | 'ask_members'
  | 'gateway_message';
export type WorldCallName = PretendCallName | DiscordCallName | 'unknown';

/** One request, in the order of arrival. Passwords and message texts are fingerprints only. */
export interface WorldCall {
  readonly n: number;
  readonly service: WorldService;
  readonly call: WorldCallName;
  readonly method: string;
  readonly path: string;
  /** The account or the member: an ID, or a name when an account is made or signs in. */
  readonly target: string | null;
  readonly item: string | null;
  readonly body: unknown;
  /** Not a read. Also when it was refused, lost or unknown. */
  readonly write: boolean;
  /** Signing in or out: a write that changes nobody's account. */
  readonly session: boolean;
  /** Whether the service did what was asked. */
  readonly applied: boolean;
  /** `open` until it is over. `lost`: no answer, or only a part of one, was sent. */
  readonly state: 'open' | 'answered' | 'lost';
  readonly status: number | null;
}
type Entry = { -readonly [K in keyof WorldCall]: WorldCall[K] };

/**
 * `applied` says whether the service still does what was asked. `late`: only at the end of the wait,
 * also when nobody waits for the answer any more.
 */
/**
 * On the live connection of Discord (`identify`, `ask_members`, `gateway_message`) there is no status
 * and no half answer, so `status` and `cut` are refused there. A `gateway_message` has no answer at
 * all: it can only be `lost`, or have something happen beside it.
 */
export type Fault =
  /** The connection breaks and no answer comes. The write was made, unless `applied` is false. */
  | { readonly kind: 'lost'; readonly applied?: boolean }
  /** The answer breaks off in the middle. The write was made. */
  | { readonly kind: 'cut' }
  /** This answer instead: a refusal, a 5xx, a 429. Nothing was done, unless `applied` is true. */
  | {
      readonly kind: 'status';
      readonly status: number;
      readonly body?: unknown;
      readonly headers?: Record<string, string>;
      readonly applied?: boolean;
    }
  | { readonly kind: 'slow'; readonly ms: number; readonly late?: boolean }
  /** No answer until `release`. For a timeout, or to stop a module while its request is out. */
  | { readonly kind: 'hold'; readonly late?: boolean }
  /**
   * The true answer, changed: a list without one entry, a field more. Not met when nothing is
   * different, or when no true answer is sent (`lost`, `cut`, `status`).
   */
  | { readonly kind: 'alter'; readonly answer: (body: unknown) => unknown }
  /**
   * Something else happens, at once, just before or just after this call is done, and before its
   * answer is sent. Also when another fault decides that nothing is done, or what is answered.
   */
  | { readonly kind: 'meanwhile'; readonly when: 'before' | 'after'; readonly do: () => void };

export interface Injection {
  readonly service: WorldService;
  /** Left out: any call that can have this fault. */
  readonly call?: WorldCallName;
  readonly when?: (call: WorldCall) => boolean;
  /** How often, once if left out. `Infinity` lasts until `remove`. */
  readonly times?: number;
  /** How many matching calls go through first. */
  readonly skip?: number;
  readonly fault: Fault;
}
export interface Injected {
  /** How often it did what it says. A call that it only waited for does not count. */
  readonly hits: number;
  /** Resolves when it did so for the first time. `hold`: when the answer is being held. */
  readonly met: Promise<void>;
  /** Lets the held answers go. */
  release(): void;
  /** Ends it, also when it was never met. Held answers are let go. */
  remove(): void;
}

/** What comes over the live connection, and the event that answers it. */
const LIVE: Partial<Record<WorldCallName, string | null>> = {
  identify: 'READY',
  ask_members: 'GUILD_MEMBERS_CHUNK',
  gateway_message: null,
};
/** Whether a call can have a fault at all. */
function possible(call: WorldCallName, fault: Fault): boolean {
  const answer = LIVE[call];
  if (answer === undefined || fault.kind === 'lost' || fault.kind === 'meanwhile') return true;
  return answer !== null && fault.kind !== 'status' && fault.kind !== 'cut';
}
function checkFault({ call, fault }: Injection): void {
  if (call && !possible(call, fault))
    throw new Error(`The call ${call} cannot have the fault ${fault.kind}.`);
  if (fault.kind === 'slow' && !(fault.ms > 0 && fault.ms < 2 ** 31))
    throw new Error('A slow answer needs its time in milliseconds.');
  if (fault.kind === 'status' && !(fault.status >= 200 && fault.status <= 599))
    throw new Error('This is not the status of an answer.');
}

class ActiveFault implements Injected {
  hits = 0;
  removed = false;
  private skipped = 0;
  private taken = 0;
  private open!: () => void;
  readonly met: Promise<void>;
  private letGo!: () => void;
  readonly released: Promise<void>;

  constructor(readonly injection: Injection) {
    this.met = new Promise((resolve) => (this.open = resolve));
    this.released = new Promise((resolve) => (this.letGo = resolve));
  }
  get unmet(): boolean {
    return this.hits === 0 && !this.removed;
  }
  /** Whether it is for this call. It is not yet met: that is said by `acted`. */
  takes(entry: Entry): boolean {
    const { service, call, when, times = 1, skip = 0, fault } = this.injection;
    if (this.removed || this.taken >= times || service !== entry.service) return false;
    if (call === undefined ? !possible(entry.call, fault) : call !== entry.call) return false;
    if (when && !when(entry)) return false;
    if (this.skipped < skip) {
      this.skipped++;
      return false;
    }
    this.taken++;
    return true;
  }
  /** Called only where the fault has done what it says. */
  acted(): void {
    this.hits++;
    this.open();
  }
  release(): void {
    this.letGo();
  }
  remove(): void {
    this.removed = true;
    this.release();
  }
}

/** Calls that are the same again in normal use, and change nobody's account. */
const ROUTINE: ReadonlySet<WorldCallName> = new Set([
  'open_chat',
  'set_commands',
  'gateway_message',
  'sign_in',
  'sign_out',
]);

/**
 * Writes that were sent more than once: the same service, call, target, title and content. An
 * account that is made again and a password that is set again count whatever the password is, and a
 * permission set whatever it says about failed sign-ins. Not in here: `repeatedRoutine`.
 *
 * A clear no is not the first of two: after an answered 4xx that did nothing, the same write may be
 * sent once more. A 408 is no clear no, and neither is a 5xx or a lost answer: whoever sent it cannot
 * know. The other way round counts: what was done, or may have been, and is then refused.
 *
 * It looks at the whole list. Off, on and off again is reported, and so is a second backup.
 */
export function repeatedWrites(writes: readonly WorldCall[]): WorldCall[] {
  return repeated(writes.filter((write) => !ROUTINE.has(write.call)));
}
/**
 * The same for what is normally sent again: opening a chat (each start does it anew), the empty
 * command list and what goes over the live connection (each connection), signing in and out.
 */
export function repeatedRoutine(writes: readonly WorldCall[]): WorldCall[] {
  return repeated(writes.filter((write) => ROUTINE.has(write.call)));
}

function repeated(writes: readonly WorldCall[]): WorldCall[] {
  const seen = new Set<string>();
  return writes.filter((write) => {
    const { service, call, method, path, target, item } = write;
    const about =
      call === 'make_account' || call === 'sign_in'
        ? nameKey(target ?? '')
        : (target?.replaceAll('-', '').toLowerCase() ?? null);
    const body = call === 'make_account' || call === 'set_password' ? null : ordered(write.body);
    // The path says nothing new about a known call, and a new chat has a new one.
    const place = call === 'unknown' || call === 'gateway_message' ? [method, path] : null;
    const same = JSON.stringify([service, call, about, item, place, body]);
    const again = seen.has(same);
    const { state, status, applied } = write;
    const clearNo =
      state === 'answered' && !applied && status! >= 400 && status! < 500 && status !== 408;
    if (!clearNo) seen.add(same);
    return again;
  });
}
/** The same content gives the same text, whatever the order of its fields. */
function ordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ordered);
  if (!isObject(value)) return value;
  return Object.entries(value)
    .filter(([key]) => key !== 'InvalidLoginAttemptCount')
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([key, entry]) => [key, ordered(entry)]);
}

const SECRET_FIELDS = new Set(['password', 'pw', 'newpw', 'currentpw', 'token']);
function withoutSecrets(value: unknown, message = false): unknown {
  if (Array.isArray(value)) return value.map((entry) => withoutSecrets(entry, message));
  if (!isObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key,
      typeof entry === 'string' &&
      (SECRET_FIELDS.has(key.toLowerCase()) || (message && key === 'content'))
        ? 'sha256:' + sha256(entry)
        : withoutSecrets(entry, message),
    ]),
  );
}

// =============================================================================================
// No address outside this machine
// =============================================================================================

export interface OutsideAttempt {
  readonly how: 'connection' | 'fetch' | 'name' | 'datagram';
  readonly host: string;
}
const HERE = '127.0.0.1';
const refusal = () => new Error('The test world refuses every address outside this machine.');

/**
 * Refuses, for this whole process, every connection, request, name lookup and datagram that is not
 * for 127.0.0.1, and writes it down. Installed before the first server starts.
 */
function guardNetwork(outside: OutsideAttempt[]) {
  // The steps are undone from the last to the first. So this one comes at the very end, when the real
  // functions are back: it tells the imports by name, also those made before the world started.
  let undo: (() => void)[] = [() => syncBuiltinESMExports()];
  const restore = (steps: (() => void)[]) => {
    for (const step of steps.splice(0).reverse()) step();
  };
  const replace = <T extends object, K extends keyof T>(
    target: T,
    key: K,
    make: (real: T[K]) => T[K],
  ) => {
    const real = target[key];
    target[key] = make(real);
    undo.push(() => (target[key] = real));
  };
  const note = (how: OutsideAttempt['how'], host: unknown) => {
    outside.push({ how, host: String(host) });
    return refusal();
  };

  replace(
    net.Socket.prototype,
    'connect',
    (real) =>
      function (this: net.Socket, ...args: unknown[]) {
        // `net.connect` hands over its arguments as one list, which carries a mark of Node.
        const list = Array.isArray(args[0]) && Object.getOwnPropertySymbols(args[0]).length > 0;
        const [first, second] = list ? (args[0] as unknown[]) : args;
        // Node's own rule: text that is no number from 0 on names a pipe, and a path wins over a
        // host. A pipe is on this machine; test tools use them.
        const options = isObject(first)
          ? first
          : typeof first === 'string' && !(Number(first) >= 0)
            ? { path: first }
            : { host: typeof second === 'string' ? second : undefined };
        if (options.path || options.host === HERE) return Reflect.apply(real, this, args);
        const error = note('connection', options.host ?? 'localhost');
        // Later, as a real failure: by then the caller listens for it.
        Object.assign(this, { connecting: true });
        setImmediate(() => this.destroy(error));
        return this;
      } as typeof real,
  );
  replace(
    dgram.Socket.prototype,
    'send',
    (real) =>
      function (this: dgram.Socket, ...args: unknown[]) {
        const host = args.slice(1).find((value) => typeof value === 'string');
        if (host === HERE) return Reflect.apply(real, this, args);
        throw note('datagram', host ?? 'localhost');
      } as typeof real,
  );
  replace(
    dgram.Socket.prototype,
    'connect',
    (real) =>
      function (this: dgram.Socket, ...args: unknown[]) {
        if (args[1] === HERE) return Reflect.apply(real, this, args);
        throw note('datagram', args[1] ?? 'localhost');
      } as typeof real,
  );
  // An address in numbers, and this machine's own name, are not asked from anybody.
  const own = (name: unknown) => !name || name === 'localhost' || net.isIP(String(name)) !== 0;
  type Lookups = Record<string, (...args: unknown[]) => unknown>;
  const names = (target: object, promised: boolean) => {
    const lookups = target as Lookups;
    for (const name of Object.getOwnPropertyNames(lookups)) {
      if (
        !/^(?:lookup|lookupService|resolve.*|reverse)$/.test(name) ||
        typeof lookups[name] !== 'function'
      )
        continue;
      replace(lookups, name, (real) => {
        const guarded = function (this: unknown, ...args: unknown[]) {
          if (name === 'lookup' && own(args[0])) return Reflect.apply(real, this, args);
          const error = note('name', args[0]);
          if (promised) return Promise.reject(error);
          const done = args.at(-1);
          if (typeof done !== 'function') throw error;
          process.nextTick(done as () => void, error);
          return undefined;
        };
        return guarded;
      });
    }
  };
  names(dns, false);
  names(dns.promises, true);
  names(dns.Resolver.prototype, false);
  names(dns.promises.Resolver.prototype, true);
  syncBuiltinESMExports();

  return {
    /**
     * Above the wrapper of the gateway, which refuses too but does not say what. It returns how to
     * take this part away again, before the gateway takes away its own.
     */
    guardFetch(): () => void {
      const lower = undo;
      const upper: (() => void)[] = (undo = []);
      replace(globalThis, 'fetch', (real) => async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.hostname !== HERE && !url.href.startsWith('https://discord.com/api/'))
          throw note('fetch', url.hostname);
        return real(input, init);
      });
      // discord.js brings its own client, which asks this dispatcher.
      const undici = require('undici') as typeof import('undici');
      const inner = undici.getGlobalDispatcher();
      undici.setGlobalDispatcher(
        inner.compose((dispatch) => (options, handler) => {
          const { hostname } = new URL(String(options.origin));
          if (hostname !== HERE) throw note('fetch', hostname);
          return dispatch(options, handler);
        }),
      );
      undo.push(() => undici.setGlobalDispatcher(inner));
      undo = lower;
      return () => restore(upper);
    },
    remove: () => restore(undo),
  };
}

// =============================================================================================
// The front door
// =============================================================================================

interface Reply {
  readonly status: number;
  readonly headers?: OutgoingHttpHeaders;
  readonly body?: unknown;
  /** It was done, and the service itself sent no answer. */
  readonly lost?: true;
}
/** What a request means, and how to do it. */
interface Meaning {
  readonly call: WorldCallName;
  readonly target?: string | null;
  readonly item?: string | null;
  run(): Reply | Promise<Reply>;
}

class Ledger {
  readonly calls: Entry[] = [];
  readonly faults: ActiveFault[] = [];
  /** What went wrong in the functions that a test gave to its faults. */
  readonly failures: unknown[] = [];
  private taken = 0;

  note(service: WorldService, method: string, path: string, write: boolean): Entry {
    const entry: Entry = {
      n: this.calls.length + 1,
      service,
      call: 'unknown',
      method,
      path,
      target: null,
      item: null,
      body: null,
      write,
      session: false,
      applied: false,
      state: 'open',
      status: null,
    };
    this.calls.push(entry);
    return entry;
  }
  /** Everything that applies to this call. At most one fault decides what is answered. */
  meet(entry: Entry): Met {
    const beside = ({ injection: { fault } }: ActiveFault) =>
      fault.kind === 'alter' || fault.kind === 'meanwhile';
    const decides = this.faults.find((active) => !beside(active) && active.takes(entry)) ?? null;
    const kind = decides?.injection.fault.kind;
    const truth = !kind || kind === 'slow' || kind === 'hold';
    const others = this.faults.filter(
      (active) =>
        beside(active) &&
        (truth || active.injection.fault.kind === 'meanwhile') &&
        active.takes(entry),
    );
    return new Met(decides, others, this.failures);
  }
  get writes(): Entry[] {
    return this.calls.filter((call) => call.write);
  }
  take(): Entry[] {
    const writes = this.writes;
    const fresh = writes.slice(this.taken);
    this.taken = writes.length;
    return fresh;
  }
  get untaken(): number {
    return this.writes.length - this.taken;
  }
}

/** The faults of one call. */
class Met {
  readonly fault: Fault | undefined;
  constructor(
    readonly decides: ActiveFault | null,
    private readonly others: readonly ActiveFault[],
    private readonly failures: unknown[],
  ) {
    this.fault = decides?.injection.fault;
  }
  /** A function of the test. What goes wrong in it is no fault of the service: `close` says it. */
  private own<T>(work: () => T): T {
    try {
      const result = work();
      if (result instanceof Promise) {
        result.catch(() => {});
        throw new Error('What a fault does must happen at once, without a promise.');
      }
      return result;
    } catch (error) {
      this.failures.push(error);
      throw error;
    }
  }
  meanwhile(when: 'before' | 'after'): void {
    for (const active of this.others) {
      const { fault } = active.injection;
      if (fault.kind !== 'meanwhile' || fault.when !== when) continue;
      this.own(fault.do);
      active.acted();
    }
  }
  /** The answer as it will be sent. `sent` says that it was. */
  alter(body: unknown): { body: unknown; sent: () => void } {
    const changed: ActiveFault[] = [];
    let now = body;
    for (const active of this.others) {
      const { fault } = active.injection;
      if (fault.kind !== 'alter') continue;
      const before = JSON.stringify(now);
      const next = this.own(() => fault.answer(structuredClone(now)));
      if (JSON.stringify(next) !== before) changed.push(active);
      now = next;
    }
    return { body: now, sent: () => changed.forEach((active) => active.acted()) };
  }
}

/** One service behind one address. Its port is chosen by the system once and kept from then on. */
class Door {
  port = 0;
  private server: Server | undefined;
  private readonly waits = new Set<(down: true) => void>();
  /** Called for each server that is opened, for the live connection of Discord. */
  opened: (server: Server) => void = () => {};
  closing: () => void = () => {};

  constructor(
    readonly service: WorldService,
    private readonly ledger: Ledger,
    private readonly understand: (
      request: IncomingMessage,
      body: unknown,
      raw: Buffer,
    ) => Meaning | null,
  ) {}

  get url(): string {
    return `http://${HERE}:${this.port}`;
  }
  get isOpen(): boolean {
    return this.server !== undefined;
  }

  async open(): Promise<void> {
    if (this.server) return;
    const server = createServer((request, response) => {
      this.answer(request, response).catch(() => request.socket.destroy());
    });
    this.opened(server);
    server.listen(this.port, HERE);
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a port.');
    this.port = address.port;
    this.server = server;
  }

  /** Nothing listens any more. Requests that are out get no answer; what was done stays done. */
  async shut(): Promise<void> {
    const server = this.server;
    if (!server) return;
    this.server = undefined;
    this.closing();
    for (const end of [...this.waits]) end(true);
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  }

  /** False when the service went down first. */
  wait(until: Promise<void> | number): Promise<boolean> {
    return new Promise((resolve) => {
      const timer = typeof until === 'number' ? setTimeout(() => end(), until) : undefined;
      const end = (down = false) => {
        clearTimeout(timer);
        this.waits.delete(end);
        resolve(!down);
      };
      this.waits.add(end);
      if (typeof until !== 'number') void until.then(() => end());
    });
  }

  private async answer(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const method = request.method ?? 'GET';
    const path = request.url ?? '/';
    // Written down first: nothing below can keep a write off the list.
    const entry = this.ledger.note(
      this.service,
      method,
      path,
      !/^(GET|HEAD|OPTIONS)$/.test(method),
    );
    const lost = () => {
      entry.state = 'lost';
      request.socket.destroy();
    };
    request.on('error', () => {});
    response.on('error', () => {});
    response.on('close', () => {
      if (entry.state === 'open') entry.state = 'lost';
    });
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks);
    const body = parse(raw);
    const meaning = this.understand(request, body, raw);
    entry.call = meaning?.call ?? 'unknown';
    entry.target = meaning?.target ?? null;
    entry.item = meaning?.item ?? null;
    entry.session = entry.call === 'sign_in' || entry.call === 'sign_out';
    entry.body = withoutSecrets(body ?? null, this.service === 'discord');

    const met = this.ledger.meet(entry);
    const { decides, fault } = met;
    /** Does it, unless told not to, with what happens just before and just after. */
    const run = async (really = true): Promise<Reply> => {
      met.meanwhile('before');
      let reply: Reply = { status: 0 };
      if (really) {
        reply = (await meaning?.run()) ?? { status: 404, body: {} };
        entry.applied = reply.lost || reply.status < 400;
      }
      met.meanwhile('after');
      return reply;
    };
    /** False when nobody is there any more. */
    const send = (reply: Reply, cut = false): boolean => {
      if (reply.lost || response.destroyed || !this.server) {
        lost();
        return false;
      }
      const empty = reply.status === 204 || reply.status === 304 || method === 'HEAD';
      const { body, sent } = empty ? { body: undefined, sent() {} } : met.alter(reply.body);
      const bytes = Buffer.from(body === undefined ? '' : JSON.stringify(body));
      response.writeHead(reply.status, {
        ...(empty ? {} : { 'content-type': 'application/json', 'content-length': bytes.length }),
        ...reply.headers,
      });
      entry.status = reply.status;
      if (cut) {
        response.write(bytes.subarray(0, Math.floor(bytes.length / 2)), () => lost());
        return true;
      }
      entry.state = 'answered';
      response.end(bytes);
      sent();
      return true;
    };

    switch (fault?.kind) {
      case 'lost':
        await run(fault.applied !== false);
        if (!response.destroyed) decides!.acted();
        return lost();
      case 'cut':
        if (send(await run(), true)) decides!.acted();
        return;
      case 'status': {
        await run(fault.applied === true);
        const { status, body = {}, headers } = fault;
        if (send({ status, body, headers })) decides!.acted();
        return;
      }
      case 'slow':
      case 'hold': {
        const reply = fault.late ? null : await run();
        decides!.acted();
        if (!(await this.wait(fault.kind === 'slow' ? fault.ms : decides!.released))) return lost();
        send(reply ?? (await run()));
        return;
      }
      default:
        send(await run());
    }
  }
}

function parse(raw: Buffer): unknown {
  if (!raw.length) return undefined;
  try {
    return JSON.parse(raw.toString('utf8'));
  } catch {
    return undefined;
  }
}

// =============================================================================================
// Discord
// =============================================================================================

type Gateway = Awaited<ReturnType<typeof startGateway>>;

/**
 * The door in front of `gateway.ts`, which stays as it is. Requests and the live connection pass
 * through here, so both are written down, can fail, and stop when Discord is stopped.
 */
function discordDoor(gateway: Gateway, behind: string, ledger: Ledger, world: DiscordFacts) {
  const chats = new Map<string, string>();
  const dropped = new Set<PrivateMessage>();
  /**
   * The token of the gateway is random, and discord.js cuts a "Bot" or "Bearer" off the front of a
   * token, in any letter case. One in about 33,000 would begin so and be refused. Ours cannot.
   */
  const token = 'pretend' + gateway.token;
  const door = new Door('discord', ledger, (request, body, raw) => {
    const path = new URL(request.url!, 'http://discord.test').pathname.replace(
      /^\/api(\/v\d+)?/,
      '',
    );
    const guild = `/guilds/${gateway.ids.guild}`;
    const chat = /^\/channels\/(\d+)\/messages$/.exec(path)?.[1];
    const member = path.startsWith(guild + '/members/') || /^\/users\/\d+$/.test(path);
    const known: Record<string, DiscordCallName> = {
      'GET /gateway/bot': 'gateway',
      'GET /users/@me': 'bot',
      'GET /users/@me/guilds': 'servers',
      'GET /applications/@me': 'application',
      'GET /oauth2/applications/@me': 'application',
      'POST /users/@me/channels': 'open_chat',
      [`GET ${guild}`]: 'server',
      [`GET ${guild}/roles`]: 'roles',
      [`GET ${guild}/channels`]: 'channels',
      [`GET ${guild}/members`]: 'members',
    };
    const call =
      known[`${request.method} ${path}`] ??
      (request.method === 'GET' && member ? 'member' : undefined) ??
      (request.method === 'PUT' && path.endsWith('/commands') ? 'set_commands' : undefined) ??
      (request.method === 'POST' && chat ? 'send_message' : 'unknown');
    const target =
      call === 'send_message'
        ? (chats.get(chat!) ?? null)
        : call === 'open_chat' && isObject(body)
          ? String(body.recipient_id)
          : call === 'member'
            ? path.split('/').at(-1)!
            : null;
    return {
      call,
      target,
      run: async () => {
        const { authorization } = request.headers;
        const reply = await forward(behind, request, raw, {
          ...(authorization && { authorization: authorization.replace(token, gateway.token) }),
        }).catch((error: unknown) => {
          // The gateway took the message and dropped its own answer.
          const content = isObject(body) ? body.content : null;
          const taken = gateway.messages.find(
            (message) =>
              message.outcome === 'lost-response' &&
              !dropped.has(message) &&
              message.recipient === target &&
              message.content === content,
          );
          if (call !== 'send_message' || !taken) throw error;
          dropped.add(taken);
          return null;
        });
        if (!reply) return { status: 0, lost: true };
        if (call === 'open_chat' && isObject(reply.body) && reply.status < 400)
          chats.set(String(reply.body.id), target!);
        const answer = world.seen(reply.body);
        if (call === 'gateway' && isObject(answer) && reply.status < 400)
          answer.url = `ws://${HERE}:${door.port}/gateway`;
        return { status: reply.status, body: answer };
      },
    };
  });

  let sockets: WebSocketServer | undefined;
  door.opened = (server) => {
    sockets = new WebSocketServer({ server, path: '/gateway' });
    sockets.on('connection', (client) => {
      const upstream = new WebSocket(`ws://${behind}/gateway`);
      const ready = once(upstream, 'open').catch(() => client.terminate());
      const asked: { event: string; nonce: unknown; entry: Entry; arrived(answer: Event): void }[] =
        [];
      /** What must wait behind an answer to `identify` that is still held. */
      let behindReady: string[] | null = null;
      const send = (text: string) => {
        if (behindReady) behindReady.push(text);
        else if (client.readyState === WebSocket.OPEN) client.send(text);
      };
      upstream.on('message', (raw) => {
        const text = JSON.stringify(world.seen(JSON.parse(String(raw)))).replaceAll(
          `ws://${behind}/`,
          `ws://${HERE}:${door.port}/`,
        );
        const message = JSON.parse(text) as Event;
        const index = asked.findIndex(
          ({ event, nonce }) =>
            message.op === 0 && event === message.t && nonce === message.d?.nonce,
        );
        if (index < 0) return send(text);
        asked.splice(index, 1)[0]!.arrived(message);
      });
      const end = (other: WebSocket) => (code: number) => {
        // A code that may not be sent, such as 1006, stands for a connection that broke.
        if (code === 1000 || (code >= 3000 && code < 5000)) other.close(code);
        else other.terminate();
      };
      upstream.on('close', end(client));
      client.on('close', (code) => {
        for (const { entry } of asked.splice(0)) entry.state = 'lost';
        end(upstream)(code);
      });
      for (const socket of [upstream, client]) socket.on('error', () => {});

      /** The same faults as in `Door.answer`, for a call whose answer is an event. */
      const live = (entry: Entry, text: string, nonce: unknown) => {
        const met = ledger.meet(entry);
        const { decides, fault } = met;
        const event = LIVE[entry.call];
        const lost = () => {
          entry.state = 'lost';
          client.terminate();
        };
        /** A function of the test that fails breaks the connection, as it does over HTTP. */
        const safely = (work: () => void) => {
          try {
            work();
          } catch {
            lost();
          }
        };
        const wait = async (then: () => void) => {
          decides!.acted();
          const up = await door.wait(fault?.kind === 'slow' ? fault.ms : decides!.released);
          if (up && client.readyState === WebSocket.OPEN) safely(then);
          else lost();
        };
        const drop = () => {
          if (client.readyState === WebSocket.OPEN) decides!.acted();
          lost();
        };
        const arrived = (answer: Event) =>
          safely(() => {
            met.meanwhile('after');
            if (fault?.kind === 'lost') return drop();
            const { body, sent } = met.alter(answer.d);
            const finish = () => {
              const waiting = behindReady;
              behindReady = null;
              if (client.readyState !== WebSocket.OPEN) return lost();
              client.send(JSON.stringify({ ...answer, d: body }));
              entry.state = 'answered';
              sent();
              waiting?.forEach(send);
            };
            if ((fault?.kind !== 'slow' && fault?.kind !== 'hold') || fault.late) return finish();
            if (entry.call === 'identify') behindReady = [];
            void wait(finish);
          });
        const pass = () => {
          met.meanwhile('before');
          if (fault?.kind === 'lost' && fault.applied === false) {
            met.meanwhile('after');
            return drop();
          }
          if (upstream.readyState !== WebSocket.OPEN) return lost();
          entry.applied = true;
          if (event) asked.push({ event, nonce, entry, arrived });
          upstream.send(text, () => {
            if (event) return;
            safely(() => {
              met.meanwhile('after');
              if (fault?.kind === 'lost') return drop();
              entry.state = 'answered';
            });
          });
        };
        if ((fault?.kind === 'slow' || fault?.kind === 'hold') && fault.late) void wait(pass);
        else safely(pass);
      };
      client.on('message', (raw) => {
        const text = String(raw);
        const message = JSON.parse(text) as Event;
        void ready.then(() => {
          if (message.op === 1 || message.op === 6) {
            // Heartbeat and resume.
            if (upstream.readyState === WebSocket.OPEN) upstream.send(text);
            return;
          }
          const names: Record<number, DiscordCallName> = { 2: 'identify', 8: 'ask_members' };
          // Anything else would change what others see of the bot.
          const name = names[message.op] ?? 'gateway_message';
          const entry = ledger.note('discord', `op ${message.op}`, '/gateway', !names[message.op]);
          entry.call = name;
          entry.body = withoutSecrets(message.d ?? null, true);
          const known = name === 'identify' ? text.replace(token, gateway.token) : text;
          live(entry, known, message.d?.nonce);
        });
      });
    });
  };
  door.closing = () => {
    for (const client of sockets?.clients ?? []) client.terminate();
    sockets?.close();
  };
  const tell = (event: string, data: unknown) => {
    for (const client of sockets?.clients ?? [])
      client.send(JSON.stringify({ op: 0, t: event, d: data, s: null }));
  };
  return { door, tell, token };
}

/** One message of the live connection. */
interface Event {
  readonly op: number;
  readonly t?: string;
  readonly d?: JsonObject;
}

/** Hands a request to `gateway.ts` and gives back what it answered. */
function forward(
  behind: string,
  request: IncomingMessage,
  body: Buffer,
  headers: OutgoingHttpHeaders,
) {
  return new Promise<{ status: number; body: unknown }>((resolve, reject) => {
    const [host, port] = behind.split(':');
    const out = httpRequest(
      {
        host,
        port,
        method: request.method,
        path: request.url,
        agent: false,
        headers: { ...request.headers, ...headers, host: behind, connection: 'close' },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('error', reject);
        response.on('end', () =>
          resolve({ status: response.statusCode ?? 502, body: parse(Buffer.concat(chunks)) }),
        );
      },
    );
    out.on('error', reject);
    out.end(body);
  });
}

/** What the gateway fixture cannot say itself: display names, and roles deleted or renamed. */
class DiscordFacts {
  readonly displayNames = new Map<string, string>();
  readonly deletedRoles = new Set<string>();
  readonly roleNames = new Map<string, string>();

  seen(value: unknown): unknown {
    if (Array.isArray(value))
      return value
        .filter((entry) => !this.deletedRoles.has(isObject(entry) ? String(entry.id) : entry))
        .map((entry) => this.seen(entry));
    if (!isObject(value)) return value;
    const copy: JsonObject = Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, this.seen(entry)]),
    );
    if ('global_name' in copy) copy.global_name = this.displayNames.get(String(copy.id)) ?? null;
    if ('name' in copy) copy.name = this.roleNames.get(String(copy.id)) ?? copy.name;
    return copy;
  }
}

// =============================================================================================
// The two nightly files
// =============================================================================================

const HOUR = 3600_000;

class NightlyFiles {
  /** Where the Emby plugin puts its backup. */
  readonly emby_folder: string;
  /** Where Jellyfin puts its own. */
  readonly jellyfin_folder: string;
  private before: Map<string, string>;

  constructor(
    root: string,
    private readonly emby: PretendServer,
    private readonly jellyfin: PretendServer,
  ) {
    this.emby_folder = join(root, 'emby-backups');
    this.jellyfin_folder = join(root, 'jellyfin-backups');
    for (const folder of [this.emby_folder, this.jellyfin_folder])
      mkdirSync(folder, { mode: 0o700 });
    this.before = this.look();
    // Jellyfin writes the file itself when it is asked for a backup.
    jellyfin.onBackup = (manifest) => {
      const path = join(this.jellyfin_folder, basename(String(manifest.Path)));
      this.own(() => writeFileSync(path, jellyfinArchive(jellyfin, manifest), { mode: 0o600 }));
    };
  }

  private look(): Map<string, string> {
    const found = new Map<string, string>();
    for (const folder of [this.emby_folder, this.jellyfin_folder])
      for (const entry of readdirSync(folder, { recursive: true, withFileTypes: true })) {
        const path = join(entry.parentPath, entry.name);
        if (!entry.isFile()) continue;
        const { size, mtimeMs } = statSync(path);
        found.set(relative(join(folder, '..'), path), `${size} ${mtimeMs}`);
      }
    return found;
  }
  /** What the servers do to their own folders is not a change by somebody else. */
  private own(write: () => void): void {
    const changed = this.changes();
    write();
    const now = this.look();
    for (const path of changed) {
      const old = this.before.get(path);
      if (old === undefined) now.delete(path);
      else now.set(path, old);
    }
    this.before = now;
  }
  /** Files in the two backup folders that somebody other than the servers added, changed or removed. */
  changes(): string[] {
    const now = this.look();
    return [...new Set([...this.before.keys(), ...now.keys()])]
      .filter((path) => this.before.get(path) !== now.get(path))
      .sort();
  }

  /**
   * The backup that the Emby plugin makes at night, from what is on the pretend Emby now. It takes
   * the place of the one before. `at` is when it was made: an hour ago if left out, and at least six
   * minutes ago to be read at once. An old file: 50 hours ago.
   */
  makeEmby(
    options: { at?: Date; server_id?: string; leave_out?: readonly string[]; full?: boolean } = {},
  ): void {
    const at = options.at ?? new Date(Date.now() - HOUR);
    const target = join(this.emby_folder, 'embyserver-backup-full');
    const fresh = target + '.new';
    const out = new Set(options.leave_out?.map((name) => this.emby.get(name).id));
    const accounts = [...this.emby.accounts.values()].filter((account) => !out.has(account.id));
    this.own(() => {
      mkdirSync(join(fresh, 'data'), { recursive: true });
      embyDatabases(this.emby, accounts, join(fresh, 'data'));
      writeFileSync(
        join(fresh, 'backupinfo.json'),
        JSON.stringify({
          ServerVersion: '4.10.1.0',
          PluginVersion: '1.8.7.0',
          CanRestore: true,
          IsFullBackup: options.full ?? true,
          DateCreated: at.toISOString(),
          Users: accounts.map(({ id, name }) => ({ Id: id, Name: name })),
        }),
      );
      writeFileSync(join(fresh, 'data/device.txt'), `\uFEFF${options.server_id ?? this.emby.id}\n`);
      for (const name of ['backupinfo.json', 'data/device.txt', 'data/library.db', 'data/users.db'])
        utimesSync(join(fresh, name), at, at);
      rmSync(target, { recursive: true, force: true });
      renameSync(fresh, target);
    });
  }

  /** A backup that Jellyfin made on its own, without being asked. Returns the path of the file. */
  makeJellyfin(options: { at?: Date } = {}): string {
    const at = options.at ?? new Date(Date.now() - HOUR);
    const manifest = this.jellyfin.backUp({ Database: true }, at.getTime());
    const path = join(this.jellyfin_folder, basename(String(manifest.Path)));
    this.own(() => utimesSync(path, at, at));
    return path;
  }

  /** The file is no longer there. */
  remove(which: 'emby' | 'jellyfin'): void {
    this.own(() => {
      for (const name of readdirSync(this.folder(which)))
        rmSync(join(this.folder(which), name), { recursive: true });
    });
    if (which === 'jellyfin') this.jellyfin.backups = [];
  }

  /** The file is there, with its old time, and cannot be read. */
  damage(which: 'emby' | 'jellyfin'): void {
    this.own(() => {
      const paths =
        which === 'emby'
          ? [join(this.emby_folder, 'embyserver-backup-full/data/library.db')]
          : readdirSync(this.jellyfin_folder).map((name) => join(this.jellyfin_folder, name));
      if (!paths.length || !existsSync(paths[0]!)) throw new Error('There is no file to damage.');
      for (const path of paths) {
        const { atime, mtime } = statSync(path);
        const bytes = readFileSync(path);
        writeFileSync(path, bytes.subarray(0, Math.floor(bytes.length / 2)).fill(0, 0, 100));
        utimesSync(path, atime, mtime);
      }
    });
  }
  private folder(which: 'emby' | 'jellyfin'): string {
    return which === 'emby' ? this.emby_folder : this.jellyfin_folder;
  }
}

/** The two databases of the plugin's backup, in the schema of the real Emby. */
function embyDatabases(
  emby: PretendServer,
  accounts: readonly { readonly id: string }[],
  folder: string,
): void {
  const schema = readFileSync(join(import.meta.dirname, 'emby-4.10.1.0-schema.sql'), 'utf8');
  const split = schema.indexOf('CREATE TABLE LocalUsersv2');
  const type: Record<string, number> = { Movie: 5, Series: 6, Episode: 8 };
  const library = new DatabaseSync(join(folder, 'library.db'));
  try {
    library.exec(schema.slice(0, split) + 'BEGIN;');
    const key = library.prepare('INSERT INTO UserDataKeys2(Id,UserDataKey) VALUES (?,?)');
    const item = library.prepare(
      `INSERT INTO MediaItems(Id,type,Name,Path,ProviderIds,SeriesId,ParentIndexNumber,IndexNumber,
        RunTimeTicks,UserDataKeyId) VALUES (?,?,?,?,?,?,?,?,?,?)`,
    );
    // A series is written before its episodes.
    for (const title of [...emby.titles].sort((a, b) => Number(a.Id) - Number(b.Id))) {
      const id = Number(title.Id);
      key.run(id, `pretend-${id}`);
      item.run(
        id,
        type[title.Type!]!,
        title.Name!,
        title.Path!,
        Object.entries(title.ProviderIds ?? {})
          .map(([name, value]) => `${name}=${String(value)}`)
          .join('|'),
        title.SeriesId ? Number(title.SeriesId) : null,
        Number(title.ParentIndexNumber ?? NaN) || null,
        Number(title.IndexNumber ?? NaN) || null,
        Number(title.RunTimeTicks ?? NaN) || null,
        id,
      );
    }
    const state = library.prepare(
      `INSERT INTO UserDatas(UserDataKeyId,userId,played,playCount,isFavorite,HideFromResume,
        playbackPositionTicks,LastPlayedDateInt,RatingLastModified,PlaystateLastModified)
        VALUES (?,?,?,?,?,0,?,?,0,0)`,
    );
    accounts.forEach(({ id }, index) => {
      for (const [title, marks] of emby.get(id).marks)
        state.run(
          Number(title),
          index + 1,
          marks.Played ? 1 : 0,
          marks.PlayCount ?? 0,
          marks.IsFavorite ? 1 : 0,
          marks.PlaybackPositionTicks ?? 0,
          marks.LastPlayedDate ? Math.floor(Date.parse(marks.LastPlayedDate) / 1000) : null,
        );
    });
    library.exec('COMMIT;');
  } finally {
    library.close();
  }
  const users = new DatabaseSync(join(folder, 'users.db'));
  try {
    users.exec(schema.slice(split));
    const add = users.prepare('INSERT INTO LocalUsersv2(Id,guid,data) VALUES (?,?,?)');
    accounts.forEach(({ id }, index) => {
      // Emby stores the first three groups of an ID with their bytes in reverse.
      const bytes = Buffer.from(id, 'hex');
      for (const [from, to] of [
        [0, 4],
        [4, 6],
        [6, 8],
      ])
        bytes.subarray(from, to).reverse();
      add.run(index + 1, bytes, '{}');
    });
  } finally {
    users.close();
  }
}

/** Jellyfin's own backup, with the tables that say which titles there are and where. */
function jellyfinArchive(jellyfin: PretendServer, manifest: JsonObject): Buffer {
  const dashed = (id: string) =>
    id.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5').toUpperCase();
  const entity = 'MediaBrowser.Controller.Entities.';
  const type: Record<string, string> = {
    Movie: entity + 'Movies.Movie',
    Series: entity + 'TV.Series',
    Episode: entity + 'TV.Episode',
  };
  const folders = jellyfin.folders().map((library) => ({
    library,
    path: library.Locations[0]!,
    root: sha256('root ' + library.ItemId).slice(0, 32),
  }));
  const items = [
    ...folders.flatMap(({ library, path, root }) => [
      { Id: dashed(root), Type: entity + 'Folder', Name: library.Name, Path: path },
      {
        Id: dashed(library.ItemId),
        Type: entity + 'CollectionFolder',
        Name: library.Name,
        Path: '/config/root/default/' + library.Name,
        Data: JSON.stringify({ PhysicalFolderIds: [root], PhysicalLocationsList: [path] }),
      },
    ]),
    ...jellyfin.titles.map((title) => ({
      Id: dashed(title.Id),
      Type: type[title.Type!],
      Name: title.Name,
      Path: title.Path,
      TopParentId: dashed(folders.find(({ path }) => title.Path!.startsWith(path + '/'))!.root),
      SeriesId: title.SeriesId ? dashed(title.SeriesId) : null,
      ParentIndexNumber: title.ParentIndexNumber ?? null,
      IndexNumber: title.IndexNumber ?? null,
      RunTimeTicks: title.RunTimeTicks ?? null,
    })),
  ];
  const providers = jellyfin.titles.flatMap((title) =>
    Object.entries(title.ProviderIds ?? {}).map(([ProviderId, ProviderValue]) => ({
      ItemId: dashed(title.Id),
      ProviderId,
      ProviderValue,
    })),
  );
  const { Path: _path, ...inside } = manifest;
  return zip({
    'manifest.json': { ...inside, DatabaseTables: ['BaseItems', 'BaseItemProviders'] },
    'Database/BaseItems.json': items,
    'Database/BaseItemProviders.json': providers,
  });
}

function zip(files: Record<string, unknown>): Buffer {
  const parts: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [path, value] of Object.entries(files)) {
    const name = Buffer.from(path);
    const raw = Buffer.from(JSON.stringify(value));
    const packed = deflateRawSync(raw);
    // The fields that both headers share, from the version needed to the length of the name.
    const shared = Buffer.alloc(26);
    shared.writeUInt16LE(20, 0);
    shared.writeUInt16LE(8, 4);
    shared.writeUInt32LE(crc32(raw), 10);
    shared.writeUInt32LE(packed.length, 14);
    shared.writeUInt32LE(raw.length, 18);
    shared.writeUInt16LE(name.length, 22);
    const local = Buffer.concat([Buffer.from('PK\x03\x04'), shared, name, packed]);
    const rest = Buffer.alloc(14);
    rest.writeUInt32LE((0o100600 << 16) >>> 0, 6);
    rest.writeUInt32LE(offset, 10);
    directory.push(Buffer.from('PK\x01\x02'), Buffer.from([20, 3]), shared, rest, name);
    parts.push(local);
    offset += local.length;
  }
  const count = Object.keys(files).length;
  const central = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06', 'latin1');
  end.writeUInt16LE(count, 8);
  end.writeUInt16LE(count, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, central, end]);
}

// =============================================================================================
// The world
// =============================================================================================

export interface WorldOptions {
  /** Ordinary members besides one for each case of `server/demo.ts`. */
  readonly people?: number;
  readonly movies?: number;
  /** How long `clientFactory` and `authClient` wait for an answer. */
  readonly timeoutMs?: number;
  /** How long a joined part may take to stop, 5 seconds if left out. */
  readonly stopMs?: number;
}
export interface Joined<T> {
  /** What runs now. Throws while it is stopped. */
  readonly now: T;
  start(): Promise<T>;
  stop(): Promise<void>;
  restart(): Promise<T>;
}
export type World = Awaited<ReturnType<typeof startWorld>>;

/**
 * Whether Node itself sends requests to a proxy. It reads the variables once, when it starts, and
 * keeps the result in its two agents; from then on `http.get` goes to the proxy, whatever is cleared.
 */
function nodeUsesProxy(): boolean {
  const kept = [http.globalAgent, https.globalAgent].some((agent) =>
    Object.getOwnPropertySymbols(agent).some(
      (symbol) => symbol.description === 'kProxyConfig' && Reflect.get(agent, symbol) != null,
    ),
  );
  const { NODE_USE_ENV_PROXY, NODE_OPTIONS = '' } = process.env;
  const asked =
    NODE_USE_ENV_PROXY === '1' ||
    [...process.execArgv, ...NODE_OPTIONS.split(/\s+/)].includes('--use-env-proxy');
  const named = Object.entries(process.env).some(
    ([key, value]) => value && /^(?:https?|all)_proxy$/i.test(key),
  );
  return kept || (asked && named);
}

let running = false;

export async function startWorld(options: WorldOptions = {}) {
  if (running) throw new Error('A test world is still running in this process. Close it first.');
  if (nodeUsesProxy())
    throw new Error(
      'No test world in this process: Node was started to send requests through a proxy, which the ' +
        'world cannot stop. Unset NODE_USE_ENV_PROXY (or --use-env-proxy) and start again.',
    );
  running = true;
  // Nothing of the person who runs the tests: no folder, key or address, and no way out by proxy.
  const inherited = Object.entries(process.env).filter(([key]) =>
    /^JELLYPORT_|^(?:https?|all|no)_proxy$|^NODE_USE_ENV_PROXY$/i.test(key),
  );
  for (const [key] of inherited) delete process.env[key];

  const outside: OutsideAttempt[] = [];
  let guard: ReturnType<typeof guardNetwork> | undefined;
  let made: string | undefined;
  const ledger = new Ledger();
  const joined: { stop(): Promise<void> }[] = [];
  const doors: Door[] = [];
  let gateway: Gateway | undefined;
  let unguardFetch = () => {};
  let closed: Promise<void> | undefined;

  async function end(): Promise<void> {
    const problems: unknown[] = [];
    const attempt = async (work: () => unknown) => {
      try {
        await work();
      } catch (error) {
        problems.push(error);
      }
    };
    // First the held answers: a module may wait for them before it can stop.
    const unmet = ledger.faults.filter((fault) => fault.unmet);
    for (const fault of ledger.faults) fault.remove();
    for (const module of joined.reverse()) await attempt(() => module.stop());
    for (const door of doors) await attempt(() => door.shut());
    unguardFetch();
    await attempt(() => gateway?.close());
    guard?.remove();
    await attempt(() => made && rmSync(made, { recursive: true, force: true }));
    for (const [key, value] of inherited) process.env[key] = value;
    running = false;

    if (outside.length)
      problems.push(
        new Error(
          'Refused outside this machine: ' + outside.map((o) => `${o.how} ${o.host}`).join(', '),
        ),
      );
    const unknown = ledger.calls.filter((call) => call.call === 'unknown');
    if (unknown.length)
      problems.push(
        new Error(
          'The world does not have: ' +
            unknown.map((c) => `${c.service} ${c.method} ${c.path.split('?')[0]}`).join(', '),
        ),
      );
    problems.push(...ledger.failures);
    if (unmet.length)
      problems.push(
        new Error(
          'Faults that were never met, or did nothing: ' +
            unmet.map(({ injection: i }) => `${i.service} ${i.call ?? '*'}`).join(', '),
        ),
      );
    if (ledger.untaken)
      problems.push(
        new Error(
          'Writes that the test did not look at: ' +
            ledger
              .take()
              .map((write) => `${write.service} ${write.call}`)
              .join(', '),
        ),
      );
    if (problems.length === 1) throw problems[0];
    if (problems.length) throw new AggregateError(problems, problems.map(String).join('\n'));
  }
  const close = () => (closed ??= end());

  // Everything that can fail is in here, so that a world that cannot start leaves nothing behind.
  try {
    guard = guardNetwork(outside);
    const root = (made = mkdtempSync(join(tmpdir(), 'jellyport-world-')));
    const keys = {
      emby: randomBytes(16).toString('hex'),
      jellyfin: randomBytes(16).toString('hex'),
    };
    const admin = { username: 'admin', password: randomBytes(12).toString('hex') };
    const servers = new DemoServers({
      people: options.people ?? 20,
      movies: options.movies ?? 240,
      admin,
      keys,
    });
    const files = new NightlyFiles(root, servers.emby, servers.jellyfin);
    const folders = {
      /** For `JELLYPORT_DATA_DIR`. Empty. */
      data: join(root, 'data'),
      /** What the app and its helper share, `/snapshots`. Empty. */
      snapshots: join(root, 'snapshots'),
    };
    for (const folder of Object.values(folders)) mkdirSync(folder, { mode: 0o700 });

    const mediaDoor = (state: PretendServer) =>
      new Door(state.kind, ledger, (request, body) =>
        state.recognise({
          method: request.method!,
          path: request.url!,
          headers: Object.fromEntries(
            Object.entries(request.headers).map(([name, value]) => [name, String(value)]),
          ),
          body,
        }),
      );
    const embyDoor = mediaDoor(servers.emby);
    const jellyfinDoor = mediaDoor(servers.jellyfin);

    gateway = await startGateway();
    const stand = gateway;
    unguardFetch = guard.guardFetch();
    // The gateway fixture told discord.js its own address. From now on that is our door.
    const rest = require('@discordjs/rest').DefaultRestOptions as { api: string };
    const facts = new DiscordFacts();
    const { door, tell, token } = discordDoor(stand, new URL(rest.api).host, ledger, facts);
    doors.push(embyDoor, jellyfinDoor, door);
    for (const each of doors) await each.open();
    rest.api = door.url + '/api';

    const roleId = (role: PretendRole) => stand.ids[role];
    // Without a space, or `structure.test.ts` takes the name of a role in an answer for a sentence.
    for (const [role, name] of Object.entries(PRETEND_ROLES))
      facts.roleNames.set(roleId(role as PretendRole), name.replaceAll(' ', '_'));
    const memberIds = new Map<string, string>();
    for (const member of servers.people.filter((one) => one.in_server)) {
      const id = stand.join(member.username, member.roles.map(roleId), {
        silent: true,
        nick: member.nickname ?? undefined,
        joined_at: new Date(Date.now() - member.joined_days_ago * 24 * HOUR - HOUR).toISOString(),
      });
      memberIds.set(member.username, id);
      if (member.display_name) facts.displayNames.set(id, member.display_name);
      if (member.refuses_messages) stand.refused.add(id);
    }

    const service = (own: Door) => ({
      get url() {
        return own.url;
      },
      /** The server is gone: connections are refused until `start`, at the same address. */
      stop: () => own.shut(),
      start: () => own.open(),
    });
    const timeoutMs = options.timeoutMs ?? 2_000;

    return {
      emby: Object.assign(service(embyDoor), { key: keys.emby, state: servers.emby }),
      jellyfin: Object.assign(service(jellyfinDoor), {
        key: keys.jellyfin,
        state: servers.jellyfin,
        admin,
        template_id: servers.template_id,
      }),
      discord: Object.assign(service(door), {
        token,
        server_id: stand.ids.guild,
        application_id: stand.ids.bot,
        roles: Object.fromEntries(
          Object.keys(PRETEND_ROLES).map((role) => [role, roleId(role as PretendRole)]),
        ) as Record<PretendRole, string>,
        /**
         * The local gateway: `join`, `update`, `disconnect`, `messages`, `refused`, and `faults` for
         * a member list that is not whole.
         */
        gateway: stand,
        /** The Discord ID of a member, by username. */
        id(username: string): string {
          const id =
            memberIds.get(username) ??
            [...stand.members.values()].find((member) => member.username === username)?.id;
          if (!id) throw new Error('No such member in the pretend world.');
          return id;
        },
        leave(username: string): void {
          const member = stand.members.get(this.id(username))!;
          stand.members.delete(member.id);
          memberIds.delete(username);
          tell('GUILD_MEMBER_REMOVE', {
            guild_id: stand.ids.guild,
            user: { id: member.id, username, discriminator: '0', avatar: null, global_name: null },
          });
        },
        /** The next reading finds it with this name. */
        renameRole(role: PretendRole, name: string): void {
          facts.roleNames.set(roleId(role), name);
        },
        deleteRole(role: PretendRole): void {
          facts.deletedRoles.add(roleId(role));
          tell('GUILD_ROLE_DELETE', { guild_id: stand.ids.guild, role_id: roleId(role) });
        },
      }),
      people: servers.people,
      folder_pairs: servers.folders,
      files,
      folders,

      /** The real clients, with a short patience. For `createApp` or a module. */
      clientFactory: ((url, key, kind) =>
        new MediaClient(url, key, kind, { timeoutMs, catalogIdleMs: 0 })) satisfies ClientFactory,
      authClient: new JellyfinAuthClient({ timeoutMs }),

      inject(injection: Injection): Injected {
        checkFault(injection);
        const fault = new ActiveFault(injection);
        ledger.faults.push(fault);
        return fault;
      },
      /** Every request since the start, reads too. */
      get calls(): readonly WorldCall[] {
        return ledger.calls;
      },
      /** Every write since the start. */
      get writes(): readonly WorldCall[] {
        return ledger.writes;
      },
      /** The writes since the last time. What nobody took makes `close` fail. */
      takeWrites: (): readonly WorldCall[] => ledger.take(),
      /** What was refused because it is outside this machine. Taking it is saying it was meant. */
      takeOutside: (): readonly OutsideAttempt[] => outside.splice(0),

      /**
       * Starts something of the app in this world: a module, or all of it. It can be stopped and
       * started again, while the world goes on, and is closed with the world.
       */
      async join<T extends { close(): unknown }>(make: () => T | Promise<T>): Promise<Joined<T>> {
        let current: T | undefined;
        const module: Joined<T> = {
          get now() {
            if (!current) throw new Error('This part is stopped.');
            return current;
          },
          async start() {
            if (current) throw new Error('This part is running already.');
            return (current = await make());
          },
          async stop() {
            const old = current;
            current = undefined;
            // discord.js, for one, never ends when it is stopped between signing in and `READY`. The
            // world must end all the same, or no later one could start.
            let timer: NodeJS.Timeout | undefined;
            const late = new Promise<never>((_, reject) => {
              const error = new Error('A part that joined the world did not stop.');
              timer = setTimeout(() => reject(error), options.stopMs ?? 5_000);
            });
            try {
              await Promise.race([old?.close(), late]);
            } finally {
              clearTimeout(timer);
            }
          },
          async restart() {
            await module.stop();
            return module.start();
          },
        };
        joined.push(module);
        await module.start();
        return module;
      },

      /**
       * Signs in on the pretend Jellyfin with what a private message says, and out again. Returns
       * the name of the account, or null. It goes past the front door, so it is on no list.
       */
      signInWith(message: PrivateMessage): string | null {
        if (message.outcome === 'refused') return null;
        const Username = /Username:\s*(\S+)/.exec(message.content)?.[1]?.replaceAll('\\', '');
        const Pw = /Password:\s*(\S+)/.exec(message.content)?.[1];
        const answer = servers.jellyfin
          .recognise({
            method: 'POST',
            path: '/Users/AuthenticateByName',
            headers: {},
            body: { Username, Pw },
          })!
          .run().body as { AccessToken?: string; User?: { Name: string } };
        if (!answer.AccessToken) return null;
        servers.jellyfin.sessions.delete(answer.AccessToken);
        return answer.User!.Name;
      },

      /** Everything goes down, and nothing is forgotten. Joined parts keep running. */
      async stop(): Promise<void> {
        for (const each of doors) await each.shut();
      },
      /** Everything is back, at the same addresses and as it was left. */
      async start(): Promise<void> {
        for (const each of doors) await each.open();
      },
      /** Ends the world and leaves nothing behind. Fails for the reasons named at the top. */
      close,
    };
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}
