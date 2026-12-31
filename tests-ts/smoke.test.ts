/**
 * The two smoke scripts (3.3), each run as CI runs it, against the app in this process. The first
 * one also counts that a demo shows every question and every offer there is.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BY_HAND_CODES, NEXT_CODES, QUESTION_CODES } from '../server/http/codes.js';
import { OPEN_ROUTES } from '../server/http/guard.js';
import { createApp, type AppOptions } from '../server/main.js';

vi.setConfig({ testTimeout: 120_000 });

const SCRIPTS = join(import.meta.dirname, '../scripts');
/** The commit that a build says it was made from. */
const REVISION = 'a'.repeat(40);
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const undo of cleanups.splice(0).reverse()) await undo();
});

/** Runs a script and waits for its end. The app answers it from this process meanwhile. */
async function run(script: string, ...args: string[]) {
  const child = spawn(process.execPath, [join(SCRIPTS, script), ...args]);
  cleanups.push(() => child.kill('SIGKILL'));
  let output = '';
  for (const stream of [child.stdout, child.stderr])
    stream.setEncoding('utf8').on('data', (text: string) => (output += text));
  const status = await new Promise<number | null>((resolve) => child.on('close', resolve));
  return { status, output };
}
/** The app on a free port, with a page that stands for the built one. */
async function start(options: AppOptions) {
  const folder = mkdtempSync(join(tmpdir(), 'jellyport-smoke-'));
  cleanups.push(() => rmSync(folder, { recursive: true, force: true }));
  const staticDir = join(folder, 'client');
  mkdirSync(staticDir);
  writeFileSync(join(staticDir, 'index.html'), '<script type="module" src="/app.js"></script>');
  writeFileSync(join(staticDir, 'app.js'), 'export {};');
  const app = await createApp({
    dataDir: join(folder, 'data'),
    staticDir,
    secureCookie: false,
    allowedHosts: [],
    log: () => {},
    ...options,
  });
  cleanups.push(() => app.close());
  return { app, url: await app.listen({ host: '127.0.0.1', port: 0 }) };
}
/** A server on this machine that is asked for nothing if all goes well. */
async function listener(answer?: Parameters<typeof createServer>[1]) {
  let asked = 0;
  const server: Server = createServer((request, response) => {
    asked++;
    if (answer) return void answer(request, response);
    response.end('{}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise((resolve) => server.close(resolve)));
  return { port: (server.address() as AddressInfo).port, asked: () => asked };
}

describe('scripts/smoke.mjs', () => {
  it('passes on a new demo, which shows every question and every offer', async () => {
    const { url } = await start({ demo: true });
    const { status, output } = await run('smoke.mjs', url);
    expect(output).toContain('Smoke passed');
    expect(status).toBe(0);
    for (const [name, codes] of Object.entries({ QUESTION_CODES, NEXT_CODES, BY_HAND_CODES })) {
      const line = output.split('\n').find((each) => each.startsWith(`${name}: `));
      expect([name, line?.split(' ').slice(1)]).toEqual([name, [...codes].sort()]);
    }
  });

  it('passes when the app was built from the revision that is expected', async () => {
    const { url } = await start({ demo: true, buildRevision: REVISION });
    const { status, output } = await run('smoke.mjs', url, REVISION);
    expect(output).toContain('Smoke passed');
    expect(status).toBe(0);
  });

  it.each([
    ['another one', 'b'.repeat(40)],
    ['none', null],
  ])('fails when a revision is expected and the app says %s', async (_what, buildRevision) => {
    const { url } = await start({ demo: true, buildRevision });
    const { status, output } = await run('smoke.mjs', url, REVISION);
    expect(output).toContain('The revision of the running build');
    expect(status).not.toBe(0);
  });

  it.each(['latest', 'a'.repeat(39), 'A'.repeat(40), ''])(
    'refuses %j as a revision, before it asks anybody',
    async (revision) => {
      const { port, asked } = await listener();
      const { status, output } = await run('smoke.mjs', `http://127.0.0.1:${port}`, revision);
      expect(output).toContain('the full name of a commit');
      expect(status).not.toBe(0);
      expect(asked()).toBe(0);
    },
  );

  it('fails on a start that is no demo', async () => {
    const { url } = await start({ demo: false });
    const { status, output } = await run('smoke.mjs', url);
    expect(output).toContain('JELLYPORT_DEMO');
    expect(status).not.toBe(0);
  });

  it('asks every route of the app that needs a session for its 401', async () => {
    const { app } = await start({ demo: true });
    const { guardedRoutes } = await import('../scripts/smoke.mjs' as string);
    const guarded = app.routes.filter((route) => !OPEN_ROUTES.includes(route));
    const heads = guarded.filter((route) => !route.startsWith('HEAD '));
    expect(heads.length).toBeGreaterThan(30);
    expect([...guardedRoutes()].sort()).toEqual([...new Set(heads)].sort());
  });
});

describe('scripts/smoke-setup.mjs', () => {
  it.each([false, true])('passes on a fresh start, secure cookies %s', async (secureCookie) => {
    const { url } = await start({ demo: false, secureCookie, buildRevision: REVISION });
    const flags = secureCookie ? ['--secure-cookie'] : [];
    const { status, output } = await run('smoke-setup.mjs', url, ...flags);
    expect(output).toContain('Setup smoke passed');
    expect(status).toBe(0);
    // The other way round it notices.
    const other = await run('smoke-setup.mjs', url, ...(secureCookie ? [] : ['--secure-cookie']));
    expect(other.output).toContain('must be set');
    expect(other.status).not.toBe(0);
  });

  it('fails on a demo', async () => {
    const { url } = await start({ demo: true });
    expect((await run('smoke-setup.mjs', url)).status).not.toBe(0);
  });
});

describe.each(['smoke.mjs', 'smoke-setup.mjs'])('scripts/%s', (script) => {
  it('refuses an address that is not this machine, before it asks anybody', async () => {
    // `0.0.0.0` leads here too, so a script that asked would be heard.
    const { port, asked } = await listener();
    for (const address of [
      `http://0.0.0.0:${port}`,
      `http://127.0.0.1@0.0.0.0:${port}`,
      `http://0.0.0.0:${port}/127.0.0.1`,
      `ftp://127.0.0.1:${port}`,
    ]) {
      const { status, output } = await run(script, address);
      expect([address, output]).toEqual([address, expect.stringContaining('target this machine')]);
      expect(status).not.toBe(0);
    }
    expect(asked()).toBe(0);
  });

  it('fails when a route answers without a session, or the page has no policy', async () => {
    const page = (policy: string) =>
      listener((request, response) => {
        const { url } = request;
        const type = url === '/' ? 'text/html' : url === '/app.js' ? 'text/javascript' : null;
        response.setHeader('content-type', type ?? 'application/json');
        response.setHeader('content-security-policy', policy);
        response.end(url === '/' ? '<script src="/app.js"></script>' : '{}');
      });
    const open = await page("script-src 'self'");
    expect((await run(script, `http://127.0.0.1:${open.port}`)).output).toContain(
      'must need a session',
    );
    const loose = await page('');
    expect((await run(script, `http://127.0.0.1:${loose.port}`)).output).toContain(
      "script-src 'self'",
    );
  });
});
