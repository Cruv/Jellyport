/**
 * Keeps every test on this machine. It is loaded into each test process (`vitest.config.ts`) and,
 * through `NODE_OPTIONS`, into every process that a test starts. A name that is not this machine's
 * is never looked up and an address that is not this machine's is never connected to: the attempt
 * is noted and answered as if the name did not exist. Names nobody owns (`.test`, `.invalid`) and
 * documentation addresses leave the machine too, so they are stopped like any other.
 *
 * A test that needs a server that cannot be reached puts a stand-in under the code it tests.
 */
'use strict';

const dns = require('node:dns');
const net = require('node:net');
const dgram = require('node:dgram');
const fs = require('node:fs');
const { syncBuiltinESMExports } = require('node:module');

const KEY = '__jellyportOutside';

if (!globalThis[KEY]) {
  /** What was tried since it was last asked, as `how host`. `no-outside-setup.ts` reads it. */
  const tried = (globalThis[KEY] = []);

  const isLocal = (host) =>
    host === undefined ||
    host === null ||
    host === '' ||
    host === 'localhost' ||
    host === '::1' ||
    host === '::' ||
    host === '0.0.0.0' ||
    /\.localhost$/i.test(host) ||
    /^127\.\d+\.\d+\.\d+$/.test(host) ||
    /^::ffff:127\.\d+\.\d+\.\d+$/i.test(host);

  const note = (how, host) => {
    tried.push(`${how} ${host}`);
    const file = process.env.JELLYPORT_OUTSIDE_LOG;
    if (file)
      try {
        fs.appendFileSync(file, `${how} ${host}\n`);
      } catch {
        // The note in memory is enough.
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
  const lookup = dns.lookup;
  dns.lookup = function (host, options, callback) {
    const done = typeof options === 'function' ? options : callback;
    if (isLocal(host)) return lookup.apply(dns, arguments);
    note('lookup', host);
    process.nextTick(() => done(notFound(host)));
    return {};
  };
  const lookupPromise = dns.promises.lookup;
  dns.promises.lookup = async function (host) {
    if (isLocal(host)) return lookupPromise.apply(dns.promises, arguments);
    note('lookup', host);
    throw notFound(host);
  };
  for (const name of Object.keys(dns)) {
    if (!/^(resolve|reverse)/.test(name) || typeof dns[name] !== 'function') continue;
    dns[name] = function (host) {
      note(name, host);
      const done = arguments[arguments.length - 1];
      if (typeof done === 'function') process.nextTick(() => done(notFound(host)));
    };
    if (typeof dns.promises[name] === 'function')
      dns.promises[name] = async function (host) {
        note(name, host);
        throw notFound(host);
      };
  }

  // --- addresses ---
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    const host =
      typeof first === 'object' && first !== null
        ? first.path
          ? null
          : first.host
        : typeof args[1] === 'string'
          ? args[1]
          : null;
    if (typeof host === 'string' && net.isIP(host) && !isLocal(host)) {
      note('connect', host);
      process.nextTick(() => this.destroy(notFound(host)));
      return this;
    }
    return connect.apply(this, args);
  };
  const send = dgram.Socket.prototype.send;
  dgram.Socket.prototype.send = function (...args) {
    const host = args.find((one) => typeof one === 'string' && /[.:]/.test(one));
    if (host !== undefined && !isLocal(host)) {
      note('send', host);
      const done = args[args.length - 1];
      if (typeof done === 'function') process.nextTick(() => done(notFound(host)));
      return;
    }
    return send.apply(this, args);
  };

  syncBuiltinESMExports();
}
