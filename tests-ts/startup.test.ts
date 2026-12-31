import { expect, it, vi } from 'vitest';
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { startupFailureDetail } from '../server/startup.js';

/**
 * An app that hangs is killed after this, so that none is left behind. Each test here passes as soon
 * as its app has ended. It has more time than that, or it would end before the app is killed.
 */
const HANGS_MS = 60_000;
vi.setConfig({ testTimeout: HANGS_MS + 30_000 });

async function runStartup(
  environment: Record<string, string>,
  at = { cwd: process.cwd(), script: 'server/index.ts', root: process.cwd() },
) {
  // Without a folder the start must refuse, so nothing of the person who runs the tests is passed on.
  const { JELLYPORT_DATA_DIR: _theirs, ...inherited } = process.env;
  const tsx = pathToFileURL(join(at.root, 'node_modules/tsx/dist/loader.mjs')).href;
  const child = spawn(process.execPath, ['--import', tsx, at.script], {
    cwd: at.cwd,
    env: { ...inherited, JELLYPORT_DEMO: 'false', ...environment },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (value) => {
    output += String(value);
  });
  child.stderr.on('data', (value) => {
    output += String(value);
  });
  const deadline = setTimeout(() => child.kill('SIGKILL'), HANGS_MS);
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    return { code, output };
  } finally {
    clearTimeout(deadline);
    child.kill();
  }
}

it('ignores an obsolete invalid admin environment password and never logs it or a setup code', async () => {
  const secret = 'short!234';
  const occupied = createServer();
  await new Promise<void>((resolve) => occupied.listen(0, '127.0.0.1', resolve));
  const address = occupied.address();
  if (!address || typeof address === 'string') throw new Error('Test port unavailable.');
  const directory = mkdtempSync(join(tmpdir(), 'jellyport-obsolete-env-'));
  try {
    const { code, output } = await runStartup({
      HOST: '127.0.0.1',
      PORT: String(address.port),
      JELLYPORT_ADMIN_PASSWORD: secret,
      JELLYPORT_DATA_DIR: directory,
    });
    expect(code).toBe(1);
    expect(output).toContain('configured HTTP port is already in use');
    expect(output).not.toContain('JELLYPORT_ADMIN_PASSWORD');
    expect(output).not.toContain('12–512 characters');
    expect(output.toLowerCase()).not.toContain('setup code');
    expect(output).not.toContain(secret);
    expect(output).not.toContain(directory);
  } finally {
    await new Promise<void>((resolve) => occupied.close(() => resolve()));
    rmSync(directory, { force: true, recursive: true });
  }
});

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'reports an inaccessible data volume separately from a password failure',
  async () => {
    const directory = mkdtempSync(join(tmpdir(), 'jellyport-startup-permissions-'));
    chmodSync(directory, 0o000);
    try {
      const { code, output } = await runStartup({
        JELLYPORT_ADMIN_PASSWORD: 'valid-private-password!234',
        JELLYPORT_DATA_DIR: directory,
      });
      expect(code).toBe(1);
      expect(output).toContain('Permission denied.');
      expect(output).toContain('configured container user and group');
      expect(output).not.toContain('12–512 characters');
      expect(output).not.toContain('valid-private-password!234');
      expect(output).not.toContain(directory);
    } finally {
      chmodSync(directory, 0o700);
      rmSync(directory, { force: true, recursive: true });
    }
  },
);

it.each([
  ['EACCES', 'Permission denied.'],
  ['EPERM', 'Permission denied.'],
  ['EROFS', 'read-only'],
  ['ENOSPC', 'no free space'],
  ['EADDRINUSE', 'already in use'],
  ['ERR_SQLITE_ERROR', 'database could not be opened'],
])('reports %s without exposing the original message or path', (code, expected) => {
  const secret = 'private-token-in-error-message';
  const path = '/private/server/path/secret.key';
  const error = Object.assign(new Error(`${secret}: ${path}`), { code, path });
  const detail = startupFailureDetail(error);
  expect(detail).toContain(expected);
  expect(detail).not.toContain(secret);
  expect(detail).not.toContain(path);
});

// The key that is missing or does not fit is a code now, not a text (`db-first-start.test.ts`); each
// code has its fixed sentence, which `startup-messages.test.ts` goes through.
it.each([
  new Error('private-token-in-error-message at /private/server/path'),
  Object.assign(new Error('private-token-in-error-message'), { code: 'UNKNOWN_SECRET_CODE' }),
  'private-token-in-error-message',
  null,
])('keeps unrecognized startup failures redacted', (error) => {
  expect(startupFailureDetail(error)).toBe('Check the data volume and configuration.');
});

it('closes the application and exits when its HTTP port is already occupied', async () => {
  const occupied = createServer();
  await new Promise<void>((resolve) => occupied.listen(0, '127.0.0.1', resolve));
  const address = occupied.address();
  if (!address || typeof address === 'string') throw new Error('Test port unavailable.');
  const directory = mkdtempSync(join(tmpdir(), 'jellyport-startup-'));
  const child = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(address.port),
      JELLYPORT_DEMO: 'true',
      JELLYPORT_ADMIN_PASSWORD: 'demo-jellyport',
      JELLYPORT_DATA_DIR: directory,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (value) => {
    output += String(value);
  });
  child.stderr.on('data', (value) => {
    output += String(value);
  });
  const deadline = setTimeout(() => child.kill('SIGKILL'), HANGS_MS);
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    expect(code).toBe(1);
    expect(output).toContain('Jellyport could not start.');
    expect(output).toContain('configured HTTP port is already in use');
    expect(output).not.toContain('demo-jellyport');
  } finally {
    clearTimeout(deadline);
    child.kill();
    await new Promise<void>((resolve) => occupied.close(() => resolve()));
    rmSync(directory, { force: true, recursive: true });
  }
});

it('refuses to start without a data folder, and makes none of its own', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'jellyport-no-folder-'));
  const root = process.cwd();
  try {
    for (const JELLYPORT_DATA_DIR of [null, '', '  ']) {
      const { code, output } = await runStartup(
        {
          HOST: '127.0.0.1',
          PORT: '0',
          ...(JELLYPORT_DATA_DIR !== null && { JELLYPORT_DATA_DIR }),
        },
        { cwd: directory, script: join(root, 'server/index.ts'), root },
      );
      expect(code).toBe(1);
      expect(output).toContain('JELLYPORT_DATA_DIR is not set');
      expect(output).not.toContain(directory);
    }
    expect(readdirSync(directory)).toEqual([]);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

it('ends when it is told to, and has closed its records', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'jellyport-signal-'));
  const { JELLYPORT_DATA_DIR: _theirs, ...inherited } = process.env;
  const child = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
    env: {
      ...inherited,
      HOST: '127.0.0.1',
      PORT: '0',
      JELLYPORT_DEMO: 'true',
      JELLYPORT_DATA_DIR: directory,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const deadline = setTimeout(() => child.kill('SIGKILL'), HANGS_MS);
  let output = '';
  child.stderr.on('data', (value) => (output += String(value)));
  try {
    const ended = new Promise<number | null>((resolve) => child.once('close', resolve));
    await new Promise<void>((resolve, reject) => {
      child.once('close', () => reject(new Error('It ended by itself. ' + output)));
      child.stdout.on('data', (value) => {
        if (String(value).includes('listening')) resolve();
      });
    });
    child.kill('SIGTERM');
    expect(await ended).toBe(0);
    // SQLite removes both when the last connection closes.
    const left = readdirSync(directory).filter((name) => /-(wal|shm)$/.test(name));
    expect(left).toEqual([]);
  } finally {
    clearTimeout(deadline);
    child.kill('SIGKILL');
    rmSync(directory, { force: true, recursive: true });
  }
});
