/**
 * Keeps every test on this machine. It is loaded into each test process (`no-outside-setup.ts`)
 * and goes with every Node process and thread that a test starts, whatever environment they are
 * given. A name that is not this machine's is never looked up and an address that is not this
 * machine's is never connected to: the attempt is noted and answered as if the name did not exist.
 * Names nobody owns (`.test`, `.invalid`) and documentation addresses leave the machine too, so
 * they are stopped like any other.
 *
 * Each attempt is written to a file of the test file it came from. `no-outside-setup.ts` fails the
 * test, and `no-outside-run.ts` reads the files once more when the run is over.
 *
 * A test that needs a server that cannot be reached puts a stand-in under the code it tests.
 *
 * WHAT IT CANNOT SEE. It stands in the functions of Node that code ordinarily calls, and is no wall:
 *  - programs that are not Node (`curl`, `git`, a browser), and what a program on this machine that
 *    is connected to, such as a proxy, passes on;
 *  - the Vitest process itself, with its configuration and its global set-up;
 *  - the browser tests (`e2e/`) and the scripts (`scripts/`), which do not load it;
 *  - a Node process that something else starts without `NODE_OPTIONS` (`env -i node`), or that
 *    `process.execve` puts in the place of this one with an environment of its own;
 *  - Node's own inner parts (`process.binding`, the handle of a socket), native add-ons, and joining
 *    a multicast group;
 *  - the thread in which hooks of `module.register` run, when a test process itself registers them;
 *  - a name that Node looks up for its inspector (`inspector.open`, `--inspect=name`);
 *  - on purpose only: options whose `host` answers differently when it is read again.
 * It stops, but nothing fails for:
 *  - an attempt after the run has ended, by a process that outlived it;
 *  - an attempt in a child with `--permission` that may not write files, so not the note either.
 * While Vitest watches, an attempt after the last test is reported only when watching ends.
 * Only a lock of the operating system holds for those.
 */
'use strict';

const childProcess = require('node:child_process');
const dns = require('node:dns');
const net = require('node:net');
const dgram = require('node:dgram');
// Taken now, so that a test which replaces a function of `node:fs` does not hide an attempt.
const { closeSync, openSync, readFileSync, statSync, writeSync } = require('node:fs');
const threads = require('node:worker_threads');
const { syncBuiltinESMExports } = require('node:module');

const KEY = '__jellyportOutside';
const PRELOAD = `--require ${JSON.stringify(__filename)}`;

if (!globalThis[KEY]) {
  /** Whether Node loaded this at its start. Then a thread with a shared environment has it too. */
  const fromStart = String(process.env.NODE_OPTIONS).includes(PRELOAD);

  const append = (text) => {
    const file = openSync(outside.log, 'a');
    try {
      writeSync(file, text);
    } finally {
      closeSync(file);
    }
  };
  const outside = (globalThis[KEY] = {
    /** The file for the attempts, a line `+how host` for each. */
    log: process.env.JELLYPORT_OUTSIDE_LOG,
    /** How much of the file was read. */
    read: 0,
    /** Attempts that could not be written to it. */
    unwritten: [],
    /** What was tried since it was last asked, here and in everything started from here. */
    take() {
      const size = outside.log && statSync(outside.log, { throwIfNoEntry: false })?.size;
      const lines = [];
      if (size > outside.read) {
        const text = readFileSync(outside.log).subarray(outside.read);
        outside.read += text.length;
        lines.push(...text.toString().split('\n'));
      }
      return [
        ...lines.filter((line) => line.startsWith('+')).map((line) => line.slice(1)),
        ...outside.unwritten.splice(0),
      ];
    },
    /** The same for a test of this guard, which tries on purpose: the run does not fail for them. */
    takeExpected() {
      const taken = outside.take();
      if (outside.log && taken.length) append(taken.map((what) => `-${what}\n`).join(''));
      return taken;
    },
    /** Puts the guard into an environment. */
    addTo(env) {
      if (!String(env.NODE_OPTIONS).includes(PRELOAD))
        env.NODE_OPTIONS = [PRELOAD, env.NODE_OPTIONS].filter(Boolean).join(' ');
      if (outside.log) env.JELLYPORT_OUTSIDE_LOG = outside.log;
      return env;
    },
  });

  const isLocalhostName = (host) => /\.localhost$/i.test(host);
  /** The addresses of this machine, however they are written, also IPv4 mapped into IPv6. */
  const loopbacks = new net.BlockList();
  loopbacks.addSubnet('127.0.0.0', 8);
  loopbacks.addAddress('::1', 'ipv6');
  /** No name (`undefined`, `null`, empty), `localhost`, "any" address, or one of `loopbacks`. */
  const isLocal = (host) => {
    if ([undefined, null, '', 'localhost', '::', '0.0.0.0'].includes(host)) return true;
    const version = net.isIP(host);
    return version !== 0 && loopbacks.check(host, `ipv${version}`);
  };

  const note = (how, host) => {
    const what = `${how} ${String(host).replace(/\s/g, '?')}`;
    try {
      append(`+${what}\n`);
    } catch {
      outside.unwritten.push(what);
    }
  };
  const notFound = (host) =>
    Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), {
      code: 'ENOTFOUND',
      errno: -3008,
      syscall: 'getaddrinfo',
      hostname: host,
    });

  // --- names ---
  /** The answer for a name ending in `.localhost`, which the system would ask others about. */
  const loopback = (options) => {
    const { family, all } = typeof options === 'object' && options ? options : { family: options };
    const found =
      family === 6 || family === 'IPv6'
        ? { address: '::1', family: 6 }
        : { address: '127.0.0.1', family: 4 };
    return all ? [found] : found;
  };
  const lookup = dns.lookup;
  dns.lookup = function (host, options, callback) {
    const done = typeof options === 'function' ? options : callback;
    // Without a callback Node refuses the call itself.
    if (isLocal(host) || typeof done !== 'function') return lookup.apply(dns, arguments);
    if (isLocalhostName(host)) {
      const found = loopback(options);
      process.nextTick(() =>
        Array.isArray(found) ? done(null, found) : done(null, found.address, found.family),
      );
      return {};
    }
    note('lookup', host);
    process.nextTick(() => done(notFound(host)));
    return {};
  };
  // What `util.promisify` needs to give an object, as it does for the original.
  for (const symbol of Object.getOwnPropertySymbols(lookup))
    Object.defineProperty(dns.lookup, symbol, Object.getOwnPropertyDescriptor(lookup, symbol));
  const lookupPromise = dns.promises.lookup;
  dns.promises.lookup = async function (host, options) {
    if (isLocal(host)) return lookupPromise.apply(dns.promises, arguments);
    if (isLocalhostName(host)) return loopback(options);
    note('lookup', host);
    throw notFound(host);
  };
  // These ask a name server, or may, whatever they are asked about.
  const asks = (from) =>
    Object.keys(from).filter(
      (name) => /^(resolve|reverse|lookupService)/.test(name) && typeof from[name] === 'function',
    );
  for (const from of [dns, dns.Resolver.prototype])
    for (const name of asks(from))
      from[name] = function (host) {
        note(name, host);
        const done = arguments[arguments.length - 1];
        if (typeof done === 'function') process.nextTick(() => done(notFound(host)));
      };
  for (const from of [dns.promises, dns.promises.Resolver.prototype])
    for (const name of asks(from))
      from[name] = async function (host) {
        note(name, host);
        throw notFound(host);
      };

  /** Options whose own `lookup`, if there is one, may give back addresses of this machine only. */
  const withCheckedLookup = (how, options) => {
    const own = options?.lookup;
    if (typeof own !== 'function') return options;
    const checked = function (host, asked, callback) {
      const done = typeof asked === 'function' ? asked : callback;
      const answer = (error, address, family) => {
        const all = Array.isArray(address) ? address.map((one) => one?.address) : [address];
        const out = error ? [] : all.filter((one) => !isLocal(one));
        for (const one of out) note(how, one);
        if (out.length) done(notFound(out[0]));
        else done(error, address, family);
      };
      return own.call(this, host, typeof asked === 'function' ? answer : asked, answer);
    };
    // The caller's object stays as it is, and what it inherits stays visible.
    return Object.create(options, { lookup: { value: checked, enumerable: true } });
  };

  // --- addresses ---
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    // Node passes on the arguments that it has already put in order as one array.
    const list = Array.isArray(args[0]) ? args[0] : args;
    const [first, second] = list;
    const options = typeof first === 'object' && first !== null ? first : null;
    const host = options ? (options.path ? null : options.host) : second;
    if (typeof host === 'string' && net.isIP(host) && !isLocal(host)) {
      note('connect', host);
      process.nextTick(() => this.destroy(notFound(host)));
      return this;
    }
    if (options) list[0] = withCheckedLookup('connect', options);
    return connect.apply(this, args);
  };
  const send = dgram.Socket.prototype.send;
  dgram.Socket.prototype.send = function (...args) {
    // The first is the message, which may look like an address.
    const host = args.slice(1).find((one) => typeof one === 'string' && /[.:]/.test(one));
    if (host !== undefined && net.isIP(host) && !isLocal(host)) {
      note('send', host);
      const done = args[args.length - 1];
      if (typeof done === 'function') process.nextTick(() => done(notFound(host)));
      return;
    }
    return send.apply(this, args);
  };
  // Since Node 24 a datagram socket no longer asks `dns.lookup` about an address of its own family,
  // so an address is refused here, as `connect` of a stream socket is, before the socket has a peer.
  const connectDatagram = dgram.Socket.prototype.connect;
  dgram.Socket.prototype.connect = function (port, address, callback) {
    if (typeof address === 'string' && net.isIP(address) && !isLocal(address)) {
      note('connect', address);
      process.nextTick(() => {
        if (typeof callback === 'function') callback(notFound(address));
        else this.emit('error', notFound(address));
      });
      return;
    }
    return connectDatagram.apply(this, arguments);
  };
  const datagramArguments = ([type, ...rest]) => [withCheckedLookup('send', type), ...rest];
  const createSocket = dgram.createSocket;
  dgram.createSocket = (...args) => createSocket(...datagramArguments(args));
  dgram.Socket = new Proxy(dgram.Socket, {
    construct: (Socket, args, self) => Reflect.construct(Socket, datagramArguments(args), self),
    apply: (Socket, self, args) => Reflect.apply(Socket, self, datagramArguments(args)),
  });
  dgram.Socket.prototype.constructor = dgram.Socket;

  // --- processes and threads ---
  /** A copy, with what the environment inherits, as Node itself reads it. */
  const guarded = (env) => {
    const copy = {};
    for (const key in env) copy[key] = env[key];
    return outside.addTo(copy);
  };
  // `spawn`, `fork`, `exec` and `execFile` all end here, also as promises and in `node:cluster`.
  const spawn = childProcess.ChildProcess.prototype.spawn;
  childProcess.ChildProcess.prototype.spawn = function (options) {
    if (options && typeof options === 'object') {
      const pairs = options.envPairs ?? Object.entries(process.env).map((pair) => pair.join('='));
      const env = Object.fromEntries(
        pairs.map((pair) => [pair.split('=', 1)[0], pair.slice(pair.indexOf('=') + 1)]),
      );
      options.envPairs = Object.entries(guarded(env)).map((pair) => pair.join('='));
    }
    return spawn.call(this, options);
  };
  const isOptions = (one) => typeof one === 'object' && one !== null && !Array.isArray(one);
  for (const name of ['spawnSync', 'execSync', 'execFileSync']) {
    const start = childProcess[name];
    childProcess[name] = function (...given) {
      // `execFileSync` passes over these, as if they were left out.
      const passedOver = (one) => one === null || typeof one === 'function';
      const args =
        name === 'execFileSync' ? given.map((one) => (passedOver(one) ? undefined : one)) : given;
      const at = name === 'execSync' || isOptions(args[1]) ? 1 : 2;
      // Everything else stays as it came, so that Node refuses what is wrong. `execSync` takes all.
      if (name === 'execSync' || args[at] === undefined || isOptions(args[at]))
        args[at] = { ...args[at], env: guarded(args[at]?.env ?? process.env) };
      return start(...args);
    };
  }
  threads.Worker = new Proxy(threads.Worker, {
    construct(Worker, [file, options], self) {
      const given = { ...options };
      if (given.env === threads.SHARE_ENV) {
        outside.addTo(process.env);
        // Without arguments of its own the thread takes what this process was started with.
        if (!fromStart) given.execArgv ??= process.execArgv;
      } else if (given.env === undefined || given.env === null || typeof given.env === 'object')
        given.env = guarded(given.env ?? process.env);
      return Reflect.construct(Worker, [file, given], self);
    },
  });
  threads.Worker.prototype.constructor = threads.Worker;

  syncBuiltinESMExports();
}
