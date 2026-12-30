import { writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { CreateAppOptions } from '../server/contracts.js';
import { startCommunity, type Community } from './fixtures/community.js';

let community: Community | undefined;
afterEach(async () => {
  await community?.close().catch(() => {});
  community = undefined;
});

it('runs the app in the world, and starts it again on the same folder', async () => {
  const given: CreateAppOptions[] = [];
  const { createApp } = await import('../server/main.js');
  community = await startCommunity({
    people: 0,
    app: { observeOnly: true },
    createApp: async (options) => {
      given.push(options);
      return createApp(options);
    },
  });
  const { world, app } = community;
  const health = async () => (await fetch(community!.url + '/health')).json();
  expect(await health()).toEqual({ status: 'ok' });
  const first = community.url;
  writeFileSync(join(world.folders.data, 'kept'), 'yes');
  await app.stop();
  await expect(fetch(first + '/health')).rejects.toThrow();
  await app.start();
  expect(await health()).toEqual({ status: 'ok' });
  expect(given).toHaveLength(2);
  expect(given[0]).toMatchObject({
    demo: false,
    observeOnly: true,
    dataDir: world.folders.data,
    allowedHosts: ['127.0.0.1'],
  });
  expect(given[1]!.dataDir).toBe(given[0]!.dataDir);
  // The clients it is given reach the world.
  const client = given[0]!.clientFactory!(world.jellyfin.url, world.jellyfin.key);
  expect(await client.systemInfo()).toMatchObject({ Id: world.jellyfin.state.id });
  await client.close();
  expect(world.takeWrites()).toEqual([]);
  await community.close();
});

it('leaves nothing behind when the app cannot start', async () => {
  let closed = 0;
  await expect(
    startCommunity({
      people: 0,
      createApp: async () => ({
        listen: async () => {
          throw new Error('no port today');
        },
        close: async () => void closed++,
      }),
    }),
  ).rejects.toThrow('no port today');
  expect(closed).toBe(1);
  // The world is over: another one can start, and this process may open what it likes again.
  community = await startCommunity({ people: 0 });
  await community.close();
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  await new Promise((resolve) => server.close(resolve));
});
