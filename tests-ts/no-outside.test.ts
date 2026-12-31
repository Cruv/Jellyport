// The guard of `tests-ts/fixtures/no-outside.cjs`: nothing a test does leaves this machine.
import childProcess, { type ChildProcess } from 'node:child_process';
import dgram from 'node:dgram';
import dns, { lookupService, Resolver } from 'node:dns';
import dnsPromises, { lookup } from 'node:dns/promises';
import { once, type EventEmitter } from 'node:events';
import fs, { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import http2 from 'node:http2';
import https from 'node:https';
import net, { type AddressInfo, type LookupFunction } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import tls from 'node:tls';
import { promisify } from 'node:util';
import { SHARE_ENV, Worker, type WorkerOptions } from 'node:worker_threads';
import { afterAll, describe, expect, it, vi } from 'vitest';

const outside = globalThis.__jellyportOutside;
/** What was tried, taken away so that neither the test nor the run fails for it. */
const tried = () => [...new Set(outside.takeExpected())];

const NAME = 'nobody.invalid';
const ADDRESS = '192.0.2.1';
const folder = mkdtempSync(join(tmpdir(), 'jellyport-no-outside-'));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

/** The code of the error with which something ends. */
const failure = async (emitter: unknown): Promise<string> => {
  const [error] = (await once(emitter as EventEmitter, 'error')) as [NodeJS.ErrnoException];
  return error.code!;
};
/** Fails like a look-up of a name that does not exist, in whichever form it says so. */
const unknown = (work: Promise<unknown>) =>
  expect(work).rejects.toSatisfy(
    (error: NodeJS.ErrnoException) =>
      (error.code ?? (error.cause as NodeJS.ErrnoException).code) === 'ENOTFOUND',
  );

it('is there before anything is tried', () => {
  expect(outside.log).toEqual(expect.any(String));
  expect(tried()).toEqual([]);
});

describe('a name or an address that is not this machine', () => {
  it('is answered as unknown, and noted', async () => {
    await unknown(lookup(NAME));
    await unknown(promisify(dns.lookup)(NAME));
    expect(tried()).toEqual([`lookup ${NAME}`]);
  });

  it.each([
    [`http://${NAME}/`, `lookup ${NAME}`],
    [`http://${ADDRESS}/`, `connect ${ADDRESS}`],
    ['http://3221225985/', `connect ${ADDRESS}`],
    ['http://[2001:db8::1]/', 'connect 2001:db8::1'],
    ['http://[::ffff:c000:201]/', 'connect ::ffff:c000:201'],
  ])('is not reached by fetch: %s', async (url, note) => {
    await unknown(fetch(url));
    expect(tried()).toEqual([note]);
  });

  it.each<[string, () => unknown]>([
    ['net', () => net.connect(9, ADDRESS)],
    ['net with options', () => net.connect({ port: 9, host: ADDRESS })],
    ['tls', () => tls.connect(9, ADDRESS)],
    ['http', () => http.get(`http://${ADDRESS}/`)],
    ['https', () => https.get(`https://${ADDRESS}/`)],
    ['http2', () => http2.connect(`https://${ADDRESS}/`)],
  ])('is not connected to by %s', async (_, start) => {
    expect(await failure(start())).toBe('ENOTFOUND');
    expect(tried()).toEqual([`connect ${ADDRESS}`]);
  });

  it.each(['126.255.255.255', '128.0.0.1', '::2', '::ffff:7eff:ffff'])(
    'is not connected to just beside the addresses of this machine: %s',
    async (host) => {
      expect(await failure(net.connect(9, host))).toBe('ENOTFOUND');
      expect(tried()).toEqual([`connect ${host}`]);
    },
  );

  it.each(['127.300.1.1', '127.999.1.1', '::ffff:127.999.1.1'])(
    'is not what only looks like an address of this machine: %s',
    async (host) => {
      await unknown(lookup(host));
      expect(await failure(net.connect(9, host))).toBe('ENOTFOUND');
      expect(tried()).toEqual([`lookup ${host}`]);
    },
  );

  it('is not connected to in its mapped form, nor by a WebSocket', async () => {
    expect(await failure(net.connect(9, `::ffff:${ADDRESS}`))).toBe('ENOTFOUND');
    expect(tried()).toEqual([`connect ::ffff:${ADDRESS}`]);
    const socket = new WebSocket(`ws://${ADDRESS}/`);
    await new Promise((resolve) => socket.addEventListener('error', resolve, { once: true }));
    expect(tried()).toEqual([`connect ${ADDRESS}`]);
  });

  it('is sent no datagram', async () => {
    const send = (address: string) => {
      const socket = dgram.createSocket('udp4');
      return new Promise((_, reject) => socket.send('x', 9, address, reject)).finally(() =>
        socket.close(),
      );
    };
    await unknown(send(ADDRESS));
    expect(tried()).toEqual([`send ${ADDRESS}`]);
    await unknown(send(NAME));
    expect(tried()).toEqual([`lookup ${NAME}`]);
  });

  // Node 24 does not look up an address of the socket's own family, so this is refused at `connect`.
  it('gets no datagram socket connected to it', async () => {
    const socket = dgram.createSocket('udp4');
    socket.connect(9, ADDRESS);
    expect(await failure(socket)).toBe('ENOTFOUND');
    socket.close();
    expect(tried()).toEqual([`connect ${ADDRESS}`]);
    const told = dgram.createSocket('udp4');
    const error = await new Promise<NodeJS.ErrnoException>((resolve) =>
      told.connect(9, ADDRESS, resolve as () => void),
    );
    expect(error.code).toBe('ENOTFOUND');
    told.close();
    expect(tried()).toEqual([`connect ${ADDRESS}`]);
    const named = dgram.createSocket('udp4');
    named.connect(9, NAME);
    expect(await failure(named)).toBe('ENOTFOUND');
    named.close();
    expect(tried()).toEqual([`lookup ${NAME}`]);
    const here = dgram.createSocket('udp4');
    await new Promise<void>((resolve, reject) =>
      here.connect(9, '127.0.0.1', (failed?: Error) => (failed ? reject(failed) : resolve())),
    );
    here.close();
    expect(tried()).toEqual([]);
  });
});

describe('a look-up function of the caller', () => {
  /** Gives back this address for every name, in the form it is asked for. */
  const gives = (address: string) =>
    vi.fn<LookupFunction>((_host, options, done) => {
      const family = net.isIP(address);
      if (options.all) done(null, [{ address, family }]);
      else done(null, address, family);
    });

  it.each<[string, (options: net.TcpNetConnectOpts) => unknown]>([
    ['net', (options) => net.connect(options)],
    ['net, one family', (options) => net.connect({ ...options, autoSelectFamily: false })],
    ['net, a socket of its own', (options) => new net.Socket().connect(options)],
    ['tls', (options) => tls.connect(options)],
    ['http', (options) => http.get(options)],
    ['http without an agent', (options) => http.get({ ...options, agent: false })],
    ['https', (options) => https.get(options)],
    ['http2', (options) => http2.connect(`https://${NAME}:9`, options)],
  ])('cannot lead outside: %s', async (_, start) => {
    const own = gives(ADDRESS);
    expect(await failure(start({ host: NAME, port: 9, lookup: own }))).toBe('ENOTFOUND');
    expect(own).toHaveBeenCalled();
    expect(tried()).toEqual([`connect ${ADDRESS}`]);
  });

  it.each<[string, (options: dgram.SocketOptions) => dgram.Socket]>([
    ['createSocket', (options) => dgram.createSocket(options)],
    [
      'Socket',
      (options) =>
        new (dgram.Socket as unknown as new (options: dgram.SocketOptions) => dgram.Socket)(
          options,
        ),
    ],
  ])('cannot lead a datagram outside: %s', async (_, make) => {
    const own = vi.fn((host: string, _options: unknown, done: (...found: unknown[]) => void) =>
      done(null, host === NAME ? ADDRESS : host, 4),
    );
    const start = () => make({ type: 'udp4', lookup: own as never });
    const sending = start();
    await unknown(new Promise((_, reject) => sending.send('x', 9, NAME, reject)));
    sending.close();
    expect(tried()).toEqual([`send ${ADDRESS}`]);
    const connecting = start();
    connecting.connect(9, NAME);
    expect(await failure(connecting)).toBe('ENOTFOUND');
    connecting.close();
    expect(tried()).toEqual([`send ${ADDRESS}`]);
  });

  it('may lead to this machine', async () => {
    const server = http.createServer((_, response) => response.end('here'));
    await once(server.listen(0, '127.0.0.1'), 'listening');
    const { port } = server.address() as AddressInfo;
    const [response] = await once(
      http.get({ host: NAME, port, lookup: gives('127.0.0.1'), agent: false }),
      'response',
    );
    expect(await (response as http.IncomingMessage).toArray()).toEqual([Buffer.from('here')]);
    server.close();

    const receiver = dgram.createSocket('udp4');
    await new Promise<void>((resolve) => receiver.bind(0, '127.0.0.1', resolve));
    const sender = dgram.createSocket({ type: 'udp4', lookup: gives('127.0.0.1') as never });
    // The message looks like an address and is none.
    sender.send(ADDRESS, receiver.address().port, NAME);
    expect(String((await once(receiver, 'message'))[0])).toBe(ADDRESS);
    sender.close();
    receiver.close();
    expect(tried()).toEqual([]);
  });
});

describe('a name server', () => {
  const methods = Object.keys(Resolver.prototype).filter((name) => name !== 'constructor');

  it('has the methods that this test expects', () => {
    expect(methods).toEqual(
      expect.arrayContaining(['resolve', 'resolve4', 'resolveTxt', 'reverse']),
    );
    expect(Object.keys(dnsPromises.Resolver.prototype).sort()).toEqual([...methods].sort());
  });

  it.each(methods)('is not asked by %s, of the module or of a Resolver', async (method) => {
    type Asks = Record<string, (...args: unknown[]) => Promise<unknown>>;
    const host = method === 'reverse' ? ADDRESS : NAME;
    for (const from of [dns, new Resolver()] as unknown as Asks[]) {
      await unknown(new Promise((_, reject) => from[method]!(host, reject)));
      expect(tried()).toEqual([`${method} ${host}`]);
    }
    for (const from of [dnsPromises, new dnsPromises.Resolver()] as unknown as Asks[]) {
      await unknown(from[method]!(host));
      expect(tried()).toEqual([`${method} ${host}`]);
    }
  });

  it('is not asked by lookupService', async () => {
    await unknown(new Promise((_, reject) => lookupService(ADDRESS, 9, reject)));
    expect(tried()).toEqual([`lookupService ${ADDRESS}`]);
    await unknown(dnsPromises.lookupService(ADDRESS, 9));
    expect(tried()).toEqual([`lookupService ${ADDRESS}`]);
  });
});

describe('what a test starts has the guard too', () => {
  const probe = join(folder, 'probe.cjs');
  writeFileSync(probe, `require('node:dns').lookup('${NAME}', () => {});`);
  const node = process.execPath;
  /** The same as a program that needs no arguments. */
  const probeProgram = join(folder, 'probe');
  writeFileSync(probeProgram, `#!/bin/sh\nexec "${node}" "${probe}"\n`, { mode: 0o700 });
  const line = `"${node}" "${probe}"`;
  const ended = async (child: ChildProcess) => void (await once(child, 'close'));
  /** An environment of its own, in which nothing of this one is left. */
  const env = { OWN: '1' };

  const ways: [string, (options: { env?: NodeJS.ProcessEnv }) => unknown][] = [
    ['spawn', (options) => ended(childProcess.spawn(node, [probe], options))],
    ['spawn in a shell', (options) => ended(childProcess.spawn(line, { ...options, shell: true }))],
    ['fork', (options) => ended(childProcess.fork(probe, options))],
    ['exec', (options) => ended(childProcess.exec(line, options))],
    ['execFile', (options) => ended(childProcess.execFile(node, [probe], options))],
    ['exec as a promise', (options) => promisify(childProcess.exec)(line, options)],
    [
      'execFile as a promise',
      (options) => promisify(childProcess.execFile)(node, [probe], options),
    ],
    ['spawnSync', (options) => childProcess.spawnSync(node, [probe], options)],
    ['execSync', (options) => childProcess.execSync(line, options)],
    ['execFileSync', (options) => childProcess.execFileSync(node, [probe], options)],
  ];
  it.each(ways)('a process by %s', async (_, start) => {
    await start({ env });
    expect(tried()).toEqual([`lookup ${NAME}`]);
    await start({});
    expect(tried()).toEqual([`lookup ${NAME}`]);
  });

  it('a process that is started without options, or with what Node passes over', () => {
    vi.stubEnv('NODE_OPTIONS', '');
    const { execFileSync, execSync, spawnSync } = childProcess;
    const nothing = (() => {}) as never;
    try {
      for (const start of [
        () => spawnSync(node, [probe]),
        () => execSync(line),
        () => execSync(line, nothing),
        () => execFileSync(node, [probe]),
        () => execFileSync(node, [probe], null as never),
        () => execFileSync(node, [probe], nothing),
        () => execFileSync(probeProgram),
        () => execFileSync(probeProgram, nothing),
      ]) {
        start();
        expect(tried(), String(start)).toEqual([`lookup ${NAME}`]);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('leaves it to Node to refuse wrong arguments', () => {
    const wrong = 'x' as never;
    const refused = expect.objectContaining({ code: 'ERR_INVALID_ARG_TYPE' });
    for (const start of [childProcess.spawnSync, childProcess.execFileSync]) {
      expect(() => start(node, wrong)).toThrow(refused);
      expect(() => start(node, [probe], wrong)).toThrow(refused);
      expect(() => start(node, [probe], [] as never)).toThrow(refused);
    }
    expect(() => childProcess.spawnSync(node, [probe], null as never)).toThrow(refused);
    expect(() => childProcess.execSync(undefined as never)).toThrow(refused);
    expect(tried()).toEqual([]);
  });

  it('a process that a process with an environment of its own starts with another', () => {
    const script = `require('node:child_process').spawnSync(process.execPath, [${JSON.stringify(probe)}], { env: {} })`;
    childProcess.spawnSync(node, ['-e', script], { env });
    expect(tried()).toEqual([`lookup ${NAME}`]);
  });

  it('keeps the environment that a process was given', () => {
    const script = 'console.log(process.env.OWN, process.env.HOME, process.env.NODE_OPTIONS)';
    const output = childProcess.execFileSync(node, ['-e', script], {
      env: { ...env, NODE_OPTIONS: '--no-deprecation' },
      encoding: 'utf8',
    });
    expect(output).toMatch(/^1 undefined --require "[^"]+no-outside\.cjs" --no-deprecation\n$/);
  });

  it.each<[string, WorkerOptions]>([
    ['nothing of its own', {}],
    ['an environment of its own', { env }],
    ['arguments of its own', { execArgv: [] }],
    ['both', { env, execArgv: [] }],
    ['the shared environment', { env: SHARE_ENV }],
    ['the shared environment and arguments of its own', { env: SHARE_ENV, execArgv: [] }],
  ])('a thread with %s', async (_, options) => {
    await once(new Worker(probe, options), 'exit');
    expect(tried()).toEqual([`lookup ${NAME}`]);
  });
});

it('answers a name ending in .localhost itself', async () => {
  const four = { address: '127.0.0.1', family: 4 };
  const six = { address: '::1', family: 6 };
  await expect(lookup('app.localhost')).resolves.toEqual(four);
  await expect(lookup('App.LOCALHOST', 6)).resolves.toEqual(six);
  await expect(lookup('app.localhost', { all: true })).resolves.toEqual([four]);
  await expect(promisify(dns.lookup)('app.localhost')).resolves.toEqual(four);
  await expect(promisify(dns.lookup)('app.localhost', { family: 6 })).resolves.toEqual(six);
  const server = http.createServer((_, response) => response.end('here'));
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const { port } = server.address() as AddressInfo;
  expect(await (await fetch(`http://app.localhost:${port}/`)).text()).toBe('here');
  server.closeAllConnections();
  server.close();
  expect(tried()).toEqual([]);
});

describe('this machine is let through', () => {
  it('by its name', async () => {
    await expect(lookup('localhost')).resolves.toMatchObject({ family: expect.any(Number) });
    expect(tried()).toEqual([]);
  });

  it.each([
    '127.0.0.1',
    '2130706433',
    '0x7f000001',
    '0x7f.1',
    '[::ffff:127.0.0.1]',
    '[::ffff:7f00:1]',
    '[0:0:0:0:0:FFFF:7F00:0001]',
  ])('by its address, written as %s', async (host) => {
    const server = http.createServer((_, response) => response.end('here'));
    await once(server.listen(0, '127.0.0.1'), 'listening');
    const { port } = server.address() as AddressInfo;
    try {
      expect(await (await fetch(`http://${host}:${port}/`)).text()).toBe('here');
    } finally {
      server.closeAllConnections();
      server.close();
    }
    expect(tried()).toEqual([]);
  });

  it.each(['127.255.0.9', '::1', '0:0:0:0:0:0:0:1', '::ffff:127.0.0.1', '::', '0.0.0.0'])(
    'by its address, also for a look-up: %s',
    async (host) => {
      await expect(lookup(host)).resolves.toMatchObject({ address: host });
      expect(tried()).toEqual([]);
    },
  );
});

it('stays when a test resets or replaces everything that it can', async () => {
  vi.stubEnv('NODE_OPTIONS', '');
  vi.stubEnv('JELLYPORT_OUTSIDE_LOG', undefined);
  childProcess.execFileSync(process.execPath, ['-e', `fetch('http://${NAME}/').catch(() => {})`]);
  expect(tried()).toEqual([`lookup ${NAME}`]);
  // Nor does it need what a test may replace to note an attempt.
  for (const name of ['openSync', 'writeSync', 'closeSync', 'writeFileSync'] as const)
    vi.spyOn(fs, name).mockReturnValue(undefined as never);
  await unknown(lookup(NAME));
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  expect(tried()).toEqual([`lookup ${NAME}`]);
  vi.resetModules();
  const again = await import('node:dns/promises');
  await unknown(again.lookup(NAME));
  await unknown(fetch(`http://${ADDRESS}/`));
  expect(tried()).toEqual([`lookup ${NAME}`, `connect ${ADDRESS}`]);
});

// Each starts Vitest, which takes its time on a busy machine.
describe('an attempt always fails something', { timeout: 60_000 }, () => {
  interface Outcome {
    status: number | null;
    /** What each test and each file came to, and why. */
    results: Record<string, string>;
    said: string;
  }
  const ATTEMPT = "require('node:dns').lookup('nobody.invalid', () => {})";

  /** Runs Vitest on test files of its own, with the guard as this suite has it. */
  async function run(name: string, files: Record<string, string>, more = ''): Promise<Outcome> {
    const root = mkdtempSync(join(folder, `${name}-`));
    const fixture = (file: string) => JSON.stringify(join(import.meta.dirname, 'fixtures', file));
    const report = join(root, 'report.json');
    writeFileSync(
      join(root, 'vitest.config.mjs'),
      `export default { test: { globals: true, include: ['*.test.mjs'], watch: false,
        reporters: ['json'], outputFile: ${JSON.stringify(report)},
        setupFiles: [${fixture('no-outside-setup.ts')}],
        globalSetup: [${fixture('no-outside-run.ts')}${more}] } };`,
    );
    for (const [file, text] of Object.entries(files))
      writeFileSync(
        join(root, file),
        `import { createRequire } from 'node:module';
        const require = createRequire(import.meta.url);\n${text}`,
      );
    const child = childProcess.spawn(
      process.execPath,
      [join(import.meta.dirname, '../node_modules/vitest/vitest.mjs'), 'run'],
      { cwd: root, stdio: ['ignore', 'ignore', 'pipe'] },
    );
    let said = '';
    child.stderr.setEncoding('utf8').on('data', (text: string) => (said += text));
    const [status] = (await once(child, 'close')) as [number | null];
    if (!existsSync(report)) throw new Error(`Vitest did not run: ${said}`);
    const { testResults } = JSON.parse(readFileSync(report, 'utf8')) as {
      testResults: {
        name: string;
        status: string;
        message: string;
        assertionResults: { title: string; status: string; failureMessages: string[] }[];
      }[];
    };
    const results: Record<string, string> = {};
    const outcome = (state: string, why: string) =>
      state + (why.includes(`leave this machine: lookup ${NAME}`) ? ', tried to leave' : '');
    for (const one of testResults) {
      results[one.name.slice(root.length + 1)] = outcome(one.status, one.message);
      for (const test of one.assertionResults)
        results[test.title] = outcome(test.status, test.failureMessages.join());
    }
    return { status, results, said };
  }

  it('fails the test, or the file, that it can be named for', async () => {
    const { status, results } = await run('named', {
      'process.test.mjs': `
        it('starts a process that tries', () => {
          require('node:child_process').execFileSync(process.execPath, ['-e', ${JSON.stringify(ATTEMPT)}]);
        });
        it('comes after it', () => {});`,
      'finished.test.mjs': `
        it('tries when it has finished', () => { onTestFinished(() => { ${ATTEMPT}; }); });`,
      'after-all.test.mjs': `
        afterAll(() => { ${ATTEMPT}; });
        it('comes before the end', () => {});`,
    });
    expect(results).toEqual({
      'process.test.mjs': 'failed',
      'starts a process that tries': 'failed, tried to leave',
      'comes after it': 'passed',
      'finished.test.mjs': 'failed',
      'tries when it has finished': 'failed, tried to leave',
      'after-all.test.mjs': 'failed, tried to leave',
      'comes before the end': 'passed',
    });
    expect(status).toBe(1);
  });

  it('fails the run, and names the file, when every test has passed', async () => {
    const ended = join(folder, 'ended');
    const done = join(folder, 'done');
    // The process tries when all tests are over, and the run ends when it has.
    const wait = join(folder, 'wait.mjs');
    writeFileSync(
      wait,
      `import { existsSync, writeFileSync } from 'node:fs';
      export async function teardown() {
        writeFileSync(${JSON.stringify(ended)}, '');
        for (let i = 0; i < 400 && !existsSync(${JSON.stringify(done)}); i++)
          await new Promise((resolve) => setTimeout(resolve, 25));
      }`,
    );
    const late = `const fs = require('node:fs');
      const timer = setInterval(() => {
        if (!fs.existsSync(${JSON.stringify(ended)})) return;
        clearInterval(timer);
        ${ATTEMPT};
        fs.writeFileSync(${JSON.stringify(done)}, '');
      }, 10);
      setTimeout(() => process.exit(), 60_000).unref();`;
    const { status, results, said } = await run(
      'late',
      {
        'late.test.mjs': `
          it('leaves a process behind', () => {
            require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(late)}],
              { detached: true, stdio: 'ignore' }).unref();
          });`,
        'hidden.test.mjs': `it.fails('may fail', () => { ${ATTEMPT}; });`,
        'quiet.test.mjs': "it('tries nothing', () => {});",
      },
      `, ${JSON.stringify(wait)}`,
    );
    expect(results).toEqual({
      'late.test.mjs': 'passed',
      'leaves a process behind': 'passed',
      'hidden.test.mjs': 'passed',
      'may fail': 'passed',
      'quiet.test.mjs': 'passed',
      'tries nothing': 'passed',
    });
    expect(said).toContain(`A test tried to leave this machine: late.test.mjs: lookup ${NAME}`);
    expect(said).toContain(`A test tried to leave this machine: hidden.test.mjs: lookup ${NAME}`);
    expect(said).not.toContain('quiet.test.mjs');
    expect(status).toBe(1);
  });
});
