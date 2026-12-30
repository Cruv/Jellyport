import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MediaClient } from '../server/media.js';
import { ObserveOnlyError, readOnlyClient, readOnlyTransport } from '../server/observe.js';
import { startMediaServer, type StandIn } from './fixtures/media-stand-in.js';

let server: StandIn;
beforeEach(async () => {
  server = await startMediaServer('jellyfin');
});
afterEach(() => server.close());

describe('observe-only', () => {
  it('lets only GET and OPTIONS through the transport', async () => {
    const inner = vi.fn(async () => new Response(null, { status: 204 }));
    const transport = readOnlyTransport(inner);
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'post'])
      await expect(transport('http://media.test', { method })).rejects.toThrow(ObserveOnlyError);
    expect(inner).not.toHaveBeenCalled();
    for (const method of ['GET', 'OPTIONS', undefined])
      await transport('http://media.test', { method });
    expect(inner).toHaveBeenCalledTimes(3);
  });

  it('refuses every method of a client that is not a read, the sign-in proof included', async () => {
    const user = server.add('river', { password: 'invented-password' });
    // Without the check of the transport, so that this layer is proved by itself.
    const real = new MediaClient(server.url, 'invented-key', 'jellyfin');
    const client = readOnlyClient(real);
    expect(await client.users()).toHaveLength(1);
    expect((await client.user(user.Id)).Name).toBe('river');
    expect(await client.displayPreferences!(user.Id)).toMatchObject({ Client: 'emby' });
    const writes: (() => Promise<unknown>)[] = [
      () => client.createUser('new', 'invented-password'),
      () => client.setPolicy(user.Id, {}),
      () => client.setConfiguration(user.Id, {}),
      () => client.setDisplayPreferences!(user.Id, {}),
      () => client.updateUserData!(user.Id, 'title', { Played: true }),
      () => client.setPassword(user.Id, 'another'),
      () => client.createJellyfinBackup!(),
      () => client.verifyCreatedAccount!(server.server_id, user.Id, 'river', 'invented-password'),
    ];
    for (const write of writes) await expect(write()).rejects.toThrow(ObserveOnlyError);
    expect(server.writes()).toEqual([]);
    await client.close();
  });
});
