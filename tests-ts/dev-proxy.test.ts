import { mkdtempSync, rmSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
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
  // A server of ours listens for it: Vite's own first tries its port on every address of the machine.
  const web = createHttpServer((request, response) => vite.middlewares(request, response));
  const vite = await createServer({
    root: join(root, 'ui'),
    configFile: false,
    envDir: false,
    optimizeDeps: { noDiscovery: true },
    server: {
      middlewareMode: { server: web },
      hmr: false,
      proxy: { '/api': typeof proxy === 'string' ? target : { ...proxy, target } },
    },
  });
  onTestFinished(() => vite.close());
  await new Promise<void>((resolve) => web.listen(0, host, resolve));
  onTestFinished(() => {
    web.closeAllConnections();
    web.close();
  });
  const address = web.address();
  if (!address || typeof address === 'string') throw new Error('Missing Vite port');
  const origin = `http://${host}:${address.port}`;
  const session = await fetch(`${origin}/api/session`);
  expect(session.status).toBe(200);
  const cookie = session.headers.get('set-cookie')!.split(';')[0];
  const { token: given } = (await session.json()) as { token: string };
  const login = (source: string, token = given) =>
    fetch(`${origin}/api/login`, {
      method: 'POST',
      headers: {
        origin: source,
        cookie,
        'x-csrf-token': token,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ name: 'admin', password: 'demo-jellyport' }),
    });

  for (const wrong of [
    await login('https://untrusted.example'),
    await login(target),
    await login(origin, 'wrong-token'),
  ]) {
    expect(wrong.status).toBe(403);
    expect(await wrong.json()).toEqual({ code: 'cross_site', facts: {} });
  }
  const response = await login(origin);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ signed_in: true });
});
