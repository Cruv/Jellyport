// The gate puts two layers around every client in an observe-only start (J), and each function also
// refuses before it gets that far. So here the client is taken from below those early refusals, and
// one layer at a time is switched off, to see that the other one is really in place.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMediaGate } from '../server/media-gate.js';
import { MediaWorkload } from '../server/media-workload.js';
import type { FetchTransport, MediaAPI } from '../server/media.js';
import { startMediaServer, type StandIn } from './fixtures/media-stand-in.js';

const off = vi.hoisted(() => ({ transport: false, client: false }));
vi.mock('../server/observe.js', async (load) => {
  const real = await load<typeof import('../server/observe.js')>();
  return {
    ...real,
    readOnlyTransport: (transport: FetchTransport) =>
      off.transport ? transport : real.readOnlyTransport(transport),
    readOnlyClient: (client: MediaAPI) => (off.client ? client : real.readOnlyClient(client)),
  };
});

let server: StandIn;
beforeEach(async () => {
  server = await startMediaServer('jellyfin');
});
afterEach(async () => {
  Object.assign(off, { transport: false, client: false });
  await server.close();
});

/** The private link of a gate: its client, and what is called before a write goes out. */
function open(observe_only: boolean) {
  const gate = createMediaGate({
    records: { setting: () => ({ state: 'not_connected' }) as never, stepLogin: () => null },
    observe_only,
    workload: new MediaWorkload(),
    client_factory: null,
    timeout_ms: 2_000,
  });
  const link = (
    gate as unknown as {
      link(server: string, to: object): { client: MediaAPI; goes_out: (() => void) | null };
    }
  ).link('jellyfin', { url: server.url, key: 'invented-key', server_id: server.server_id });
  return { gate, link };
}

describe('the clients that the gate makes', () => {
  it.each([
    ['the transport alone', { client: true }],
    ['the client alone', { transport: true }],
  ])('observe-only: %s stops every write, the sign-in proof included', async (_name, without) => {
    Object.assign(off, without);
    const user = server.add('river', { password: 'invented-password' });
    const { gate, link } = open(true);
    const { client } = link;
    expect(await client.users()).toHaveLength(1);
    for (const write of [
      () => client.createUser('new', 'invented-password'),
      () => client.setPolicy(user.Id, {}),
      () => client.setConfiguration(user.Id, {}),
      () => client.setDisplayPreferences!(user.Id, {}),
      () => client.updateUserData!(user.Id, 'title', { Played: true }),
      () => client.verifyCreatedAccount!(server.server_id, user.Id, 'river', 'invented-password'),
    ])
      await expect(write()).rejects.toThrow();
    expect(server.writes()).toEqual([]);
    gate.close();
  });

  it('without observe-only the same client writes', async () => {
    const { gate, link } = open(false);
    await link.client.createUser('new', 'invented-password');
    expect(server.wrote()).toEqual(['POST /Users/New']);
    gate.close();
  });

  it('after `close` nothing goes out, and nothing counts as sent', async () => {
    const { gate, link } = open(false);
    link.goes_out = vi.fn();
    gate.close();
    await expect(link.client.createUser('new', 'invented-password')).rejects.toThrow();
    expect(link.goes_out).not.toHaveBeenCalled();
    expect(server.requests).toEqual([]);
  });
});
