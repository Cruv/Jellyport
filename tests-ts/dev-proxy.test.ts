import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'vite';
import { expect, it } from 'vitest';
import { createApp } from '../server/main.js';
import config from '../vite.config.js';

it('signs in through the Vite proxy only with the browser origin and session CSRF token', async ({
  onTestFinished,
}) => {
  const root = mkdtempSync(join(tmpdir(), 'jellyport-dev-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const host = '127.0.0.1';
  const api = await createApp({
    demo: true,
    dataDir: join(root, 'data'),
    staticDir: root,
    secureCookie: false,
    allowedHosts: [],
  });
  onTestFinished(() => api.close());
  const target = await api.listen({ host, port: 0 });

  // Keep Vite's proxy semantics, substituting only the isolated server's port.
  const proxy = config.server!.proxy!['/api'];
  const vite = await createServer({
    root: join(root, 'ui'),
    configFile: false,
    envDir: false,
    optimizeDeps: { noDiscovery: true },
    server: {
      host,
      port: 0,
      hmr: false,
      proxy: { '/api': typeof proxy === 'string' ? target : { ...proxy, target } },
    },
  });
  onTestFinished(() => vite.close());
  await vite.listen();
  const address = vite.httpServer!.address();
  if (!address || typeof address === 'string') throw new Error('Missing Vite port');
  const origin = `http://${host}:${address.port}`;
  const session = await fetch(`${origin}/api/session`);
  expect(session.status).toBe(200);
  const cookie = session.headers.get('set-cookie')!.split(';')[0];
  const { csrf_token } = (await session.json()) as { csrf_token: string };
  const login = (source: string, token = csrf_token) =>
    fetch(`${origin}/api/login`, {
      method: 'POST',
      headers: {
        origin: source,
        cookie,
        'x-csrf-token': token,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ username: 'admin', password: 'demo-jellyport' }),
    });

  expect((await login('https://untrusted.example')).status).toBe(403);
  expect((await login(target)).status).toBe(403);
  const invalid = await login(origin, 'wrong-token');
  expect(invalid.status).toBe(403);
  expect(await invalid.json()).toMatchObject({ detail: expect.stringContaining('CSRF') });
  const response = await login(origin);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ authenticated: true });
});
