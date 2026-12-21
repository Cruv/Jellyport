import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cutover } from '../server/cutover.js';
import { catchUpProof } from '../server/catch-up.js';
import { DemoServers } from '../server/demo.js';
import { discordAuthority } from '../server/discord-authority.js';
import {
  readLifecycle,
  saveLifecycle,
  type AccountLifecycle,
} from '../server/household-lifecycle.js';
import { type JsonObject, type MediaKind } from '../server/media.js';
import { Service, type BotAdapter } from '../server/service.js';
import { Store } from '../server/store.js';

const source = { server_id: 'demo-emby', user_id: 'e-river', username: 'river' };
const owner = '123456789',
  guild = '234567890',
  target = 'j-river';
const guard = () => {};
let dir: string, store: Store, service: Service, media: DemoServers;
let writes: [MediaKind, string, JsonObject][], fault: 'lost' | 'no_write' | 'no_read' | undefined;
let replaced: MediaKind | undefined, afterRead: (kind: MediaKind) => void;
const notify = vi.fn(
  async (_id: string, _guild: string, _user: string, _url: string, current: () => void) => {
    current();
  },
);
const read = () => readLifecycle(store, source);
const run = (disable = true) => cutover(service, read(), disable, guard);
const emby = () => media.users.emby.find((row) => row.Id === source.user_id)!;
const jellyfin = () => media.users.jellyfin.find((row) => row.Id === target)!;

function open() {
  store = new Store(dir);
  service = new Service(store, {
    clientFactory: (url, key, kind = 'jellyfin') => {
      const client = media.factory(url, key, kind);
      const get = client.user.bind(client),
        write = client.setPolicy.bind(client),
        info = client.systemInfo.bind(client);
      client.systemInfo = async () => (replaced === kind ? { Id: 'replacement' } : info());
      client.user = async (id) => {
        if (fault === 'no_read' && writes.length) throw new Error('private upstream failure');
        const result = await get(id);
        afterRead(kind);
        return result;
      };
      client.setPolicy = async (id, policy) => {
        writes.push([kind, id, policy]);
        if (fault !== 'no_write') await write(id, policy);
        if (fault) throw new Error('private provider info');
      };
      return client;
    },
  });
  service.bot = {
    authority: () => discordAuthority(store.settings()),
    sendCutover: notify,
  } as unknown as BotAdapter;
}
async function reopen() {
  await service.stop();
  store.close();
  open();
}
function link(slot = 1) {
  service.mediaOwnerships.save(
    [
      {
        kind: 'emby',
        server_id: source.server_id,
        account_id: source.user_id,
        username: source.username,
        discord_user_id: owner,
        slot,
      },
    ],
    store.settings(),
  );
  store.saveLink(owner, 'river', target, false, slot);
}
function sync() {
  const at = new Date().toISOString();
  const record: AccountLifecycle = {
    source,
    state: 'migrated',
    last_job_id: 'final',
    verified_job_id: 'final',
    last_synced_at: at,
    last_outcome: 'completed',
    coverage: 0.91,
    target_id: target,
    target_username: 'river',
    target_server_id: 'demo-jellyfin',
    scope: 'played_favorites',
    history_only: false,
    use_snapshots: true,
  };
  record.pendingCutover = {
    job_id: 'final',
    proof: catchUpProof(service, record),
    requested_at: at,
    use_snapshots: true,
  };
  saveLifecycle(store, record);
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'jellyport-cutover-'));
  media = new DemoServers();
  emby().Policy!.EnabledFolders = ['approved'];
  fault = undefined;
  replaced = undefined;
  afterRead = () => {};
  writes = [];
  notify.mockClear();
  open();
  const url = 'https://paired.example.test';
  store.completeAuth(
    store.resetAuth(url).generation,
    { kind: 'configured', serverUrl: url, serverId: 'demo-jellyfin', apiKeyName: 'synthetic' },
    (settings) => ({
      ...settings,
      emby_url: 'https://emby.example.test',
      emby_api_key: 'synthetic-emby',
      jellyfin_url: url,
      jellyfin_api_key: 'synthetic-key',
      jellyfin_public_url: 'https://public.example.test',
      discord_enabled: true,
      discord_guild_id: guild,
    }),
  );
  store.assertMediaIdentity('emby', store.settings(), source.server_id);
  sync();
});
afterEach(async () => {
  await service.stop();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('Emby cutover', () => {
  it.each([false, true])(
    'only restores a paid MEE6 slot with fresh payment, verified and ToS roles and unchanged policy (cached tier stale: %s)',
    async (stale) => {
      link(2);
      const member = {
        discord_user_id: owner,
        base_username: 'river',
        tier_id: 'brigantine',
        account_limit: 2,
      };
      const paid = '800001',
        verified = '800002',
        tos = '800003';
      store.saveSettings({
        ...store.settings(),
        new_subscriber_source: 'mee6_roles',
        onboarding_roles: {
          guild_id: guild,
          verified_role_id: verified,
          tos_role_id: tos,
          tiers: [{ role_id: paid, tier_id: 'brigantine' }],
        },
      });
      service.memberships.save(member, store.settings());
      const eligible = { id: owner, username: 'river', roles: [paid, verified, tos] };
      const live = vi.fn(async () => eligible);
      service.bot!.onboardingMember = live;
      sync();
      await run();
      for (const missing of eligible.roles) {
        live.mockResolvedValueOnce({
          ...eligible,
          roles: eligible.roles.filter((role) => role !== missing),
        });
        await expect(run(false)).rejects.toThrow('Verify the paid tier');
      }
      live.mockImplementationOnce(async () => {
        emby().Policy!.EnabledFolders = ['newer'];
        return eligible;
      });
      await expect(run(false)).rejects.toThrow('changed');
      expect(emby().Policy!.EnabledFolders).toEqual(['newer']);
      emby().Policy!.EnabledFolders = ['approved'];
      live.mockImplementationOnce(async () => {
        service.memberships.save({ ...member, active: false }, store.settings());
        return eligible;
      });
      await expect(run(false)).rejects.toThrow();
      expect(writes).toHaveLength(1);
      expect(read().cutover?.phase).toBe('disabled');
      // A newly upgraded household may still have a one-account cached tier.
      service.memberships.save(
        stale ? { ...member, tier_id: 'sloop', account_limit: 1 } : member,
        store.settings(),
      );
      await run(false);
      expect(live).toHaveBeenCalledTimes(6);
      expect(writes).toHaveLength(2);
      expect(read().cutover?.phase).toBe('enabled');
    },
  );
  it.each(['tier reduction', 'inactive', 'billing expiry'])(
    'refuses to restore a linked slot after %s while Jellyfin remains enabled',
    async (change) => {
      link(2);
      const member = {
        discord_user_id: owner,
        base_username: 'river',
        tier_id: 'brigantine',
        account_limit: 2,
      };
      service.memberships.save(member, store.settings());
      if (change === 'billing expiry')
        store.saveSettings({ ...store.settings(), new_subscriber_source: 'stripe' });
      sync();
      await run();
      afterRead = (kind) => {
        if (kind !== 'emby') return;
        afterRead = () => {};
        if (change === 'billing expiry') {
          service.currentStripeAccountEntitlement = () => ({
            provider: 'stripe',
            event_id: 'stripe-' + '1'.repeat(64),
            discord_user_id: owner,
            action: 'expire',
            customer_id: 'cus_fixture',
            subscription_id: 'sub_fixture',
            invoice_id: 'in_fixture',
            tier_id: 'brigantine',
            price_id: 'price_fixture',
            generation: 'synthetic',
            authority_revision: 'fixture',
            activation_revision: 'activation',
            created_at: '2026-11-01T00:00:00.000Z',
            observed_at: '2026-11-20T00:00:00.000Z',
            paid_through: '2026-11-19T00:00:00.000Z',
            is_new: false,
          });
        } else {
          service.memberships.save(
            change === 'inactive'
              ? { ...member, active: false }
              : { ...member, tier_id: 'sloop', account_limit: 1 },
            store.settings(),
          );
        }
      };
      await expect(run(false)).rejects.toThrow('household');
      expect(read().cutover?.phase).toBe('disabled');
      expect(emby().Policy!.IsDisabled).toBe(true);
      expect(jellyfin().Policy!.IsDisabled).toBe(false);
      expect(writes).toHaveLength(1);
    },
  );
  it('journals exactly one Emby change, preserves all other settings, notifies the paired owner privately and supports undo', async () => {
    link();
    sync();
    const previous = structuredClone(media.users);
    notify.mockImplementationOnce(async (_owner, _guild, _name, _url, check) => {
      expect(read().cutover?.notification).toBe('sending');
      check();
    });
    await expect(run()).resolves.toMatchObject({ message: expect.stringContaining('notified') });
    expect(writes).toEqual([
      ['emby', source.user_id, { ...previous.emby[1]!.Policy, IsDisabled: true }],
    ]);
    expect(media.users.jellyfin).toEqual(previous.jellyfin);
    expect(read()).toMatchObject({
      state: 'cut_over',
      cutover: { phase: 'disabled', notification: 'sent', owner },
      coverage: 0.91,
    });
    expect(read().pendingCutover).toBeUndefined();
    await run();
    expect(notify).toHaveBeenCalledExactlyOnceWith(
      owner,
      guild,
      'river',
      'https://public.example.test',
      expect.any(Function),
    );
    await run(false);
    await run(false);
    expect(media.users).toEqual(previous);
    expect(read()).toMatchObject({ state: 'migrated', cutover: { phase: 'enabled' } });
    expect(writes).toHaveLength(2);
    expect(notify).toHaveBeenCalledOnce();
    await expect(run()).rejects.toThrow('fresh');
  });
  it('allows an unassigned pair, with no guessed notification', async () => {
    await expect(run()).resolves.toMatchObject({
      message: expect.stringContaining('No confirmed Discord owner'),
    });
    expect(notify).not.toHaveBeenCalled();
    expect(emby().Policy!.IsDisabled).toBe(true);
  });
  it.each([
    ['older sync', { last_synced_at: new Date(Date.now() - 700000).toISOString() }],
    ['future sync', { last_synced_at: new Date(Date.now() + 700000).toISOString() }],
    ['in progress', { state: 'migrating' }],
    ['failed', { last_outcome: 'failed' }],
    ['unverified', { verified_job_id: 'previous' }],
    ['different job', { last_job_id: 'another' }],
    ['ordinary sync', { pendingCutover: undefined }],
  ] as const)('rejects %s', async (_reason, edits) => {
    saveLifecycle(store, { ...read(), ...edits });
    await expect(run()).rejects.toThrow();
    expect(writes).toHaveLength(0);
  });
  it.each(['emby', 'jellyfin'] as const)(
    'checks exact %s server identity, account labels, protection and current access',
    async (kind) => {
      const user = kind === 'emby' ? emby() : jellyfin();
      replaced = kind;
      await expect(run()).rejects.toThrow();
      replaced = undefined;
      user.Name = 'replacement';
      await expect(run()).rejects.toThrow();
      user.Name = 'river';
      user.Policy!.IsAdministrator = true;
      await expect(run()).rejects.toThrow();
      user.Policy!.IsAdministrator = false;
      user.Policy!.IsDisabled = true;
      await expect(run()).rejects.toThrow();
      await expect(run(false)).rejects.toThrow();
      user.Policy!.IsDisabled = false;
      service.profiles.save(
        { kind, user_id: user.Id, owner_name: '', notes: '', family: true },
        store.settings(),
      );
      await expect(run()).rejects.toThrow('Family');
      expect(writes).toHaveLength(0);
      expect(notify).not.toHaveBeenCalled();
    },
  );
  it('rejects a template target, unresolved prior creation or incomplete confirmed ownership', async () => {
    store.saveSettings({ ...store.settings(), template_user_id: target });
    await expect(run()).rejects.toThrow();
    store.saveSettings({ ...store.settings(), template_user_id: '' });
    store.saveAccount('river', target, 'provisioning');
    await expect(run()).rejects.toThrow();
    store.saveAccount('river', target, 'ready');
    store.saveLink(owner, 'river', target);
    await expect(run()).rejects.toThrow();
    expect(writes).toHaveLength(0);
  });
  it('rejects even a consistent owner assignment made after the final sync', async () => {
    link();
    await expect(run()).rejects.toThrow();
    expect(writes).toHaveLength(0);
  });
  it('revalidates after awaiting the last read and stops an expired approval', async () => {
    let approved = true;
    afterRead = (kind) => {
      if (kind === 'emby') approved = false;
    };
    await expect(
      cutover(service, read(), true, () => {
        if (!approved) throw new Error('expired');
      }),
    ).rejects.toThrow('expired');
    expect(writes).toHaveLength(0);
  });
  it('recovers a lost response with independent policy readback', async () => {
    fault = 'lost';
    await run();
    expect(read().state).toBe('cut_over');
    expect(writes).toHaveLength(1);
  });
  it('never repeats an unconfirmed write after restart or a concurrent retry', async () => {
    fault = 'no_write';
    await expect(run()).rejects.toThrow('could not be confirmed');
    expect(read().cutover?.phase).toBe('disabling');
    await reopen();
    fault = undefined;
    await expect(run()).rejects.toThrow('could not be confirmed');
    await run(false);
    expect(read().state).toBe('migrated');
    expect(writes).toHaveLength(1);
  });
  it.each([true, false])(
    'cancels an unconfirmed change only on the original unchanged policy (disable %s)',
    async (disable) => {
      link();
      sync();
      if (!disable) await run();
      fault = 'no_write';
      await expect(run(disable)).rejects.toThrow('could not be confirmed');
      const prior = read();
      const count = writes.length;
      expect(prior.cutover?.phase).toBe(disable ? 'disabling' : 'enabling');
      fault = undefined;
      await reopen();
      emby().Policy!.EnabledFolders = ['independent'];
      await expect(run(!disable)).rejects.toThrow('could not be confirmed');
      expect(read()).toEqual(prior);
      emby().Policy!.EnabledFolders = ['approved'];
      emby().Policy!.IsDisabled = disable;
      await expect(run(!disable)).rejects.toThrow('could not be confirmed');
      expect(read()).toEqual(prior);
      emby().Policy!.IsDisabled = !disable;
      await run(!disable);
      expect(writes).toHaveLength(count);
      expect(read().cutover?.phase).toBe(disable ? 'enabled' : 'disabled');
      expect(read().state).toBe(disable ? 'migrated' : 'cut_over');
      expect(notify).toHaveBeenCalledTimes(disable ? 0 : 1);
      if (!disable) {
        expect(read().cutover?.notification).toBe('sent');
        await run(false);
        expect(read().cutover?.phase).toBe('enabled');
        expect(writes).toHaveLength(count + 1);
      }
    },
  );
  it('recovers lost disable and undo replies after restart with no duplicate effect', async () => {
    link();
    sync();
    fault = 'no_read';
    await expect(run()).rejects.toThrow('could not be confirmed');
    expect(read().cutover?.phase).toBe('disabling');
    await reopen();
    fault = undefined;
    await Promise.allSettled([run(), run()]);
    expect(read().state).toBe('cut_over');
    expect(notify).toHaveBeenCalledOnce();
    expect(writes).toHaveLength(1);
    writes = [];
    fault = 'no_read';
    await expect(run(false)).rejects.toThrow('could not be confirmed');
    expect(read().cutover?.phase).toBe('enabling');
    await reopen();
    fault = undefined;
    service.memberships.save(
      {
        discord_user_id: owner,
        base_username: 'river',
        tier_id: 'sloop',
        account_limit: 1,
        active: false,
      },
      store.settings(),
    );
    await run(false);
    expect(read().state).toBe('migrated');
    expect(writes).toHaveLength(1);
    expect(notify).toHaveBeenCalledOnce();
  });
  it('never resends an uncertain private message across restart', async () => {
    link();
    sync();
    notify.mockRejectedValueOnce(new Error('private exact payload'));
    await run();
    expect(read().cutover?.notification).toBe('unconfirmed');
    await reopen();
    await run();
    expect(notify).toHaveBeenCalledOnce();
    expect(JSON.stringify(read())).not.toContain('private');
  });
  it('does not claim independently changed access or repeat a disable after reactivation', async () => {
    await run();
    emby().Policy!.EnabledFolders = ['changed'];
    await expect(run(false)).rejects.toThrow('independently');
    emby().Policy!.IsDisabled = false;
    await run();
    expect(read().state).toBe('migrated');
    expect(writes).toHaveLength(1);
  });
  it('a later manual access decision removes undo authority for that slot', async () => {
    await run();
    await service.setAccountAccess({
      kind: 'emby',
      user_id: source.user_id,
      expected_username: 'river',
      expected_profile_revision: '',
      disabled: true,
    });
    await expect(run(false)).rejects.toThrow('Only a cutover');
    expect(writes).toHaveLength(1);
    expect(emby().Policy!.IsDisabled).toBe(true);
  });
});
