import { test as base, expect, type Page } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp, type JellyportApp } from '../server/main';
import { DemoServers } from '../server/demo';

// Start with an empty database and the actual anonymous pairing and sign-in flow.
export const test = base.extend<{
  fresh: { app: JellyportApp; servers: DemoServers; url: string };
}>({
  fresh: async ({}, use) => {
    const inherited = Object.entries(process.env).filter(([name]) => name.startsWith('JELLYPORT_'));
    const directory = await mkdtemp(join(tmpdir(), 'jellyport-first-run-'));
    let app: JellyportApp | undefined;
    try {
      for (const [name] of inherited) delete process.env[name];
      const servers = new DemoServers();
      const identity = {
        serverId: 'demo-jellyfin',
        userId: 'fixture-administrator',
        username: 'admin',
        accessToken: 'synthetic-session',
      };
      app = await createApp({
        demo: false,
        dataDir: directory,
        secureCookie: false,
        allowedHosts: ['127.0.0.1'],
        clientFactory: servers.factory,
        authClient: {
          validateApiKey: async (_url, key) => {
            if (key !== 'synthetic-jellyfin-key') throw new Error('Unexpected key');
            return { serverId: identity.serverId, apiKeyName: 'synthetic' };
          },
          authenticate: async (_url, username, password) => {
            if (username !== 'admin' || password !== 'synthetic-password')
              throw new Error('Unexpected identity');
            return identity;
          },
          validateSession: async () => identity,
          signOut: async () => {},
        },
      });
      const url = await app.listen({ host: '127.0.0.1', port: 0 });
      await use({ app, servers, url });
    } finally {
      try {
        await app?.close();
      } finally {
        await rm(directory, { recursive: true, force: true });
        for (const [name, value] of inherited) process.env[name] = value;
      }
    }
  },
  baseURL: async ({ fresh }, use) => use(fresh.url),
  page: async ({ page, fresh }, use) => {
    const failures: string[] = [];
    await page.context().route('**/*', async (route) => {
      if (new URL(route.request().url()).origin === fresh.url) return route.continue();
      failures.push('Unexpected external browser request');
      await route.abort();
    });
    page.on('pageerror', (error) => failures.push(error.message));
    page.on('response', (response) => {
      if (response.status() >= 500) failures.push(new URL(response.url()).pathname);
    });
    await use(page);
    expect(failures).toEqual([]);
  },
});

export async function pairAndSignIn(page: Page, memberAddress?: string) {
  await page.goto('/');
  await page.getByLabel('Jellyfin server URL').fill('http://jellyfin.example.invalid');
  await page.getByLabel('Jellyfin API key').fill('synthetic-jellyfin-key');
  await page.getByRole('button', { name: 'Connect Jellyfin' }).click();
  if (memberAddress) await page.getByLabel(/Public sign-in URL/).fill(memberAddress);
  await page.getByRole('button', { name: 'Continue to sign-in' }).click();
  await page.getByLabel('Jellyfin username').fill('admin');
  await page.getByLabel('Jellyfin password').fill('synthetic-password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Set up your first migration' })).toBeVisible();
}
export { expect };
