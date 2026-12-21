import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DemoServers } from '../server/demo.js';
import { DiscordDeliveryError } from '../server/bot-messages.js';
import { MediaError, ServiceError } from '../server/errors.js';
import {
  Service,
  generatePassword,
  templatePolicy,
  validateUsername,
  MAX_RESULT_DIAGNOSTIC_BYTES,
  type BotAdapter,
  type Job,
} from '../server/service.js';
import { DEFAULT_SETTINGS, Store } from '../server/store.js';
import type { MediaItem } from '../server/media.js';

class FakeBot implements BotAdapter {
  delivered: string[][] = [];
  username = 'alex';
  active: boolean | null = false;
  members: Array<{ id: string; username: string }> | null = [];
  status() {
    return { enabled: true, connected: true };
  }
  async validateRecipient(_id: string) {}
  async recipientIdentity(id: string) {
    return { id, username: this.username };
  }
  async sendCredentials(
    id: string,
    username: string,
    password: string,
    url: string,
    _requireMembership = true,
  ) {
    this.delivered.push([id, username, password, url]);
  }
  async membershipActive(_id: string) {
    return this.active;
  }
  async activeMemberPage() {
    return this.members ? { members: this.members } : null;
  }
}
describe('account migration and subscription safety', () => {
  let directory: string, store: Store, servers: DemoServers, service: Service;
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'jellyport-service-'));
    store = new Store(directory);
    servers = new DemoServers();
    store.saveSettings({
      ...DEFAULT_SETTINGS,
      emby_url: 'http://emby',
      emby_api_key: 'secret-emby',
      jellyfin_url: 'http://jellyfin',
      jellyfin_api_key: 'secret-jellyfin',
      template_user_id: 'template',
    });
    service = new Service(store, { clientFactory: servers.factory });
  });
  afterEach(async () => {
    await service.stop();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  async function finish(job: Job) {
    await service.jobTasks.get(job.id);
    return service.getJob(job.id);
  }

  function savedPreview() {
    const factory = service.clientFactory;
    const snapshotId = '7d1a6301-8c1c-4c1c-a1b1-b2139d712b80';
    service.clientFactory = (...args) => {
      const client = factory(...args);
      if (args[2] === 'emby')
        client.systemInfo = async () => ({ Version: '4.10.1.0', Id: 'fixture-source-server' });
      return client;
    };
    vi.spyOn(service.sourceSnapshots, 'select').mockImplementation(async (userId) => {
      const timestamp = new Date().toISOString();
      return {
        id: snapshotId,
        metadata: {
          id: snapshotId,
          source_server_url: 'http://emby',
          source_server_id: 'fixture-source-server',
          source_server_version: '4.10.1.0',
          source_user_id: userId,
          source_username: 'fixture user',
          scope: 'complete',
          started_at: timestamp,
          finished_at: timestamp,
          expires_at: new Date(Date.now() + 48 * 60 * 60_000).toISOString(),
          items: 0,
          playlists: 0,
          playlist_entries: 0,
          bytes: 4096,
          avatar: false,
          source_type: 'sqlite_online_backup',
          schema: 'emby-4.10.1.0',
        },
        result: {
          id: snapshotId,
          requested_at: timestamp,
          binding: { url: 'http://emby', server_id: 'fixture-source-server', version: '4.10.1.0' },
          ok: true,
          started_at: timestamp,
          finished_at: timestamp,
          identities: { [userId]: 1 },
          schema: 'emby-4.10.1.0',
          bytes: 4096,
        },
      };
    });
    // These are isolated fixture arrays standing in for the already saved database projection.
    vi.spyOn(service.sourceSnapshots, 'items').mockImplementation(async (_saved, id) => {
      const fixture = factory('http://emby', 'fixture', 'emby');
      try {
        return await (fixture.migrationItems ? fixture.migrationItems(id) : fixture.items(id));
      } finally {
        await fixture.close();
      }
    });
  }

  it.each(['template', 'administrator', 'disabled'])(
    'checks a %s destination before scanning catalogs or playlists',
    async (protection) => {
      if (protection === 'template') servers.users.emby[0]!.Name = 'Member template';
      else {
        servers.users.emby[0]!.Name = 'river';
        servers.users.jellyfin[1]!.Policy![
          protection === 'administrator' ? 'IsAdministrator' : 'IsDisabled'
        ] = true;
      }
      const reads = vi.fn(async () => {
        throw new Error('Catalog reads must not start for a protected destination.');
      });
      service.clientFactory = (...args) => {
        const client = servers.factory(...args);
        client.items = reads;
        client.migrationItems = reads;
        client.playlists = reads;
        return client;
      };
      if (protection === 'disabled')
        await expect(service.preview(['e-alex'])).rejects.toThrow('disabled');
      else expect((await service.preview(['e-alex'])).users[0]?.history_only).toBe(true);
      expect(reads).not.toHaveBeenCalled();
    },
  );

  it.each(['different account', 'renamed mapping'])(
    'rejects a source with %s before scanning catalogs or playlists',
    async (mismatch) => {
      if (mismatch === 'renamed mapping') {
        approveMapping('e-alex', 'alex');
        servers.users.emby[0]!.Name = 'changed-source-name';
      }
      const reads = vi.fn(async () => {
        throw new Error('Catalog reads must not start before source identity is checked.');
      });
      service.clientFactory = (...args) => {
        const client = servers.factory(...args);
        if (args[2] === 'emby' && mismatch === 'different account') {
          const original = client.user.bind(client);
          client.user = async (id) => ({ ...(await original(id)), Id: 'different-source-id' });
        }
        client.items = reads;
        client.migrationItems = reads;
        client.playlists = reads;
        return client;
      };
      await expect(service.preview(['e-alex'])).rejects.toThrow(
        mismatch === 'different account' ? 'different source account' : 'renamed',
      );
      expect(reads).not.toHaveBeenCalled();
    },
  );

  it('never reads or copies source playlists during previews or approved watched migration', async () => {
    servers.playlists['e-river'] = [
      {
        Id: 'source-list',
        Name: 'Favorites',
        Type: 'Playlist',
        MediaType: 'Video',
        items: ['2', '1'],
      },
    ];
    const entries = vi.fn();
    const playlists = vi.fn();
    service.clientFactory = (...args) => {
      const client = servers.factory(...args);
      if (args[2] === 'emby') {
        const list = client.playlists!.bind(client);
        client.playlists = async (...parameters) => {
          playlists(...parameters);
          return list(...parameters);
        };
        const original = client.playlistItems!.bind(client);
        client.playlistItems = async (...parameters) => {
          entries(...parameters);
          return original(...parameters);
        };
      }
      return client;
    };
    const preview = await service.preview(['e-river']);
    expect(preview.users[0]?.stats).toBeNull();
    expect(preview.users[0]?.history_deferred).toBe(true);
    expect(playlists).not.toHaveBeenCalled();
    expect(entries).not.toHaveBeenCalled();
    const job = await finish(await service.migrateUsers(['e-river']));
    expect(playlists).not.toHaveBeenCalled();
    expect(entries).not.toHaveBeenCalled();
    expect(job.results[0]?.data?.playlists_created).toBe(0);
    expect(servers.playlists['j-river']).toBeUndefined();
  });

  it.each(['unavailable', 'unsupported', 'over limit'])(
    'ignores source playlist availability when playlists are %s',
    async (condition) => {
      const entries = vi.fn(async () => []);
      service.clientFactory = (...args) => {
        const client = servers.factory(...args);
        if (args[2] === 'emby') {
          client.playlistItems = entries;
          if (condition === 'unsupported') client.playlists = undefined;
          else
            client.playlists = async () => {
              if (condition === 'unavailable') throw new Error('private upstream credential');
              return Array.from({ length: 501 }, (_, index) => ({
                Id: `playlist-${index}`,
                Name: 'Playlist',
                Type: 'Playlist',
              }));
            };
        }
        return client;
      };
      const preview = await service.preview(['e-river']);
      expect(preview.users[0]?.stats).toBeNull();
      expect(preview.users[0]?.history_deferred).toBe(true);
      expect(JSON.stringify(preview)).not.toContain('private upstream credential');
      expect(entries).not.toHaveBeenCalled();
      const job = await finish(await service.migrateUsers(['e-river']));
      expect(job.status).toBe('completed');
      expect(job.results[0]?.source_playlists).toBe(0);
      expect(job.results[0]?.data?.warnings).toEqual([]);
      expect(entries).not.toHaveBeenCalled();
      expect(JSON.stringify(job)).not.toContain('private upstream credential');
    },
  );

  it('checks identities without catalog or playlist scans and reports progress for each reviewed user', async () => {
    const catalogReads = vi.fn(async () => {
      throw new Error('Live preview must not scan catalogs.');
    });
    service.clientFactory = (...args) => {
      const client = servers.factory(...args);
      client.items = catalogReads;
      client.migrationItems = catalogReads;
      client.watchedItems = catalogReads;
      client.playlists = catalogReads;
      client.playlistItems = catalogReads;
      return client;
    };
    const progress = vi.fn();
    const preview = await service.preview(['e-river', 'e-sam'], { progress });
    expect(preview.users.map((user) => user.source_user_id)).toEqual(['e-river', 'e-sam']);
    expect(preview.users.every((user) => user.stats === null && user.history_deferred)).toBe(true);
    expect(
      preview.users.every((user) => user.unmatched.length === 0 && user.ambiguous.length === 0),
    ).toBe(true);
    expect(catalogReads).not.toHaveBeenCalled();
    expect(progress.mock.calls).toEqual([
      [1, 2],
      [2, 2],
    ]);
  });

  it('does not read destination histories or reuse template personal data across lightweight previews', async () => {
    const targetReads = vi.fn();
    servers.userData.template = {
      '1': { Played: true, IsFavorite: true, PlaybackPositionTicks: 5000 },
    };
    service.clientFactory = (...args) => {
      const client = servers.factory(...args);
      if (args[2] === 'jellyfin') {
        const original = client.migrationItems!.bind(client);
        client.migrationItems = async (id) => {
          targetReads(id);
          return original(id);
        };
      }
      return client;
    };
    const preview = await service.preview(['e-alex', 'e-sam', 'e-river']);
    expect(targetReads).not.toHaveBeenCalled();
    expect(preview.users.map((user) => user.stats)).toEqual([null, null, null]);
    expect(preview.users.every((user) => user.history_deferred)).toBe(true);
    expect(JSON.stringify(preview)).not.toContain('PlaybackPositionTicks');
    await service.preview(['e-alex', 'e-sam']);
    expect(targetReads).not.toHaveBeenCalled();
  });

  it('defers saved-preview matching even when history contains many unmatched and ambiguous items', async () => {
    service.clientFactory = (...args) => {
      const client = servers.factory(...args);
      client.migrationItems = async () =>
        args[2] === 'emby'
          ? [
              ...Array.from({ length: 201 }, (_, index) => ({
                Id: `unmatched-${index}`,
                Name: 'Unmatched movie',
                Type: 'Movie',
                ProviderIds: { Tmdb: `missing-${index}` },
                UserData: { Played: true },
              })),
              ...Array.from({ length: 201 }, (_, index) => ({
                Id: `ambiguous-${index}`,
                Name: 'Ambiguous movie',
                Type: 'Movie',
                ProviderIds: { Tmdb: 'multiple-editions' },
                UserData: { Played: true },
              })),
            ]
          : Array.from({ length: 21 }, (_, index) => ({
              Id: `candidate-${index}`,
              Name: 'Candidate movie',
              Type: 'Movie',
              ProviderIds: { Tmdb: 'multiple-editions' },
            }));
      return client;
    };
    savedPreview();
    const preview = await service.preview(['e-river'], { use_snapshots: true });
    expect(preview.users[0]?.stats).toBeNull();
    expect(preview.users[0]?.history_deferred).toBe(true);
    expect(preview.users[0]?.unmatched).toEqual([]);
    expect(preview.users[0]?.ambiguous).toEqual([]);
    expect(service.sourceSnapshots.items).not.toHaveBeenCalled();
    expect(
      preview.users[0]?.warnings.some((warning) => warning.includes('deferred until approval')),
    ).toBe(true);
  });

  it('does not materialize or expose nested upstream history in a saved preview', async () => {
    const privateObject = { private_plugin_token: 'private-plugin-value' };
    service.clientFactory = (...args) => {
      const client = servers.factory(...args);
      client.migrationItems = async () =>
        args[2] === 'emby'
          ? [
              {
                Id: 'nested-source',
                Name: privateObject,
                Type: 'Movie',
                UserData: { Played: true },
              } as unknown as MediaItem,
              {
                Id: 'oversize-id'.repeat(100),
                Name: 'oversize-name'.repeat(100),
                Type: 'Movie',
                UserData: { Played: true },
              },
              {
                Id: 'ambiguous-source',
                Name: privateObject,
                Type: 'Movie',
                ProviderIds: { Tmdb: 'multiple-editions' },
                UserData: { Played: true },
              } as unknown as MediaItem,
              {
                Id: 'nested-type',
                Name: 'Nested type',
                Type: privateObject,
                UserData: { IsFavorite: true },
              } as unknown as MediaItem,
              {
                Id: 'oversize-type',
                Name: 'Oversize type',
                Type: 'unsupported-type'.repeat(100),
                UserData: { IsFavorite: true },
              },
            ]
          : [
              {
                Id: 'nested-candidate',
                Name: privateObject,
                Type: 'Movie',
                ProviderIds: { Tmdb: 'multiple-editions' },
              } as unknown as MediaItem,
              {
                Id: 'oversize-candidate-id'.repeat(100),
                Name: 'oversize-candidate-name'.repeat(100),
                Type: 'Movie',
                ProviderIds: { Tmdb: 'multiple-editions' },
              },
            ];
      return client;
    };
    savedPreview();
    const preview = await service.preview(['e-river'], { use_snapshots: true });
    const details = preview.users[0]!;
    expect(details.unmatched).toEqual([]);
    expect(details.ambiguous).toEqual([]);
    expect(details.stats).toBeNull();
    expect(service.sourceSnapshots.items).not.toHaveBeenCalled();
    expect(JSON.stringify(preview)).not.toContain('private-plugin-value');
    expect(JSON.stringify(preview)).not.toContain('private_plugin_token');
  });

  it('rejects an already canceled preview without opening media clients', async () => {
    const controller = new AbortController();
    controller.abort(new Error('private cancellation reason'));
    const factory = vi.fn(servers.factory);
    service.clientFactory = factory;
    await expect(service.preview(['e-river'], { signal: controller.signal })).rejects.toThrow(
      'History matching was canceled.',
    );
    expect(factory).not.toHaveBeenCalled();
  });

  it('stops before the next user when canceled after a progress update', async () => {
    const controller = new AbortController();
    const sourceUsers = vi.fn();
    service.clientFactory = (...args) => {
      const client = servers.factory(...args);
      if (args[2] === 'emby') {
        const original = client.user.bind(client);
        client.user = async (id) => {
          sourceUsers(id);
          return original(id);
        };
      }
      return client;
    };
    const progress = vi.fn(() => controller.abort());
    await expect(
      service.preview(['e-river', 'e-sam'], { signal: controller.signal, progress }),
    ).rejects.toThrow('History matching was canceled.');
    expect(progress.mock.calls).toEqual([[1, 2]]);
    expect(sourceUsers.mock.calls).toEqual([['e-river']]);
  });

  it('closes both preview clients when canceled during an identity read and returns a safe error', async () => {
    const controller = new AbortController();
    const started = new Set<string>();
    const closed = new Set<string>();
    let ready!: () => void;
    const reading = new Promise<void>((resolve) => {
      ready = resolve;
    });
    service.clientFactory = (...args) => {
      const client = servers.factory(...args);
      const kind = args[2]!;
      let reject!: (reason: Error) => void;
      if (kind === 'emby')
        client.user = async () =>
          new Promise((_, fail) => {
            reject = fail;
            started.add(kind);
            ready();
          });
      client.close = async () => {
        closed.add(kind);
        reject?.(new MediaError('private upstream cancellation details'));
      };
      return client;
    };
    const progress = vi.fn();
    const pending = service.preview(['e-river'], { signal: controller.signal, progress });
    const rejected = expect(pending).rejects.toThrow('History matching was canceled.');
    await reading;
    controller.abort(new Error('private cancellation reason'));
    await rejected;
    expect(closed).toEqual(new Set(['emby', 'jellyfin']));
    expect(progress).not.toHaveBeenCalled();
    expect(store.jobs()).toEqual([]);
  });

  it('removes its cancellation listener after preview clients are closed normally', async () => {
    const controller = new AbortController();
    const close = vi.fn(async () => {});
    service.clientFactory = (...args) => {
      const client = servers.factory(...args);
      client.close = close;
      return client;
    };
    await service.preview(['e-river'], { signal: controller.signal });
    expect(close).toHaveBeenCalledTimes(2);
    controller.abort();
    await Promise.resolve();
    expect(close).toHaveBeenCalledTimes(2);
  });

  it('migrates played items, reveals new credentials once and preserves them on repeated merging', async () => {
    const preview = await service.preview(['e-alex']);
    expect(preview.users[0]?.stats).toBeNull();
    expect(preview.users[0]?.history_deferred).toBe(true);
    const job = await finish(await service.migrateUsers(['e-alex']));
    expect(job.results[0]).toMatchObject({
      source_played: 4,
      matched: 3,
      unmatched: 1,
      ambiguous: 0,
      already_played: 0,
      source_items: 4,
      source_favorites: 0,
      source_resume: 0,
      source_playlists: 0,
    });
    expect(job.status).toBe('partial');
    expect(job.results[0]?.applied).toBe(3);
    const alex = servers.users.jellyfin.find((user) => user.Name === 'alex')!;
    expect(alex.Policy).toEqual(servers.users.jellyfin[0]?.Policy);
    const credentials = store.takeCredentials(job.id);
    expect(credentials).toHaveLength(1);
    expect(credentials[0]?.password).toHaveLength(12);
    expect(store.takeCredentials(job.id)).toEqual([]);
    const repeat = await finish(await service.migrateUsers(['e-alex']));
    expect(repeat.results[0]?.created).toBe(false);
    expect(repeat.results[0]?.applied).toBe(0);
    expect(store.takeCredentials(repeat.id)).toEqual([]);
    expect(servers.users.jellyfin.filter((user) => user.Name === 'alex')).toHaveLength(1);
  });
  it('preserves an existing account password, permissions and Jellyfin-only played items', async () => {
    const river = servers.users.jellyfin[1]!;
    river.Policy!.EnableAllFolders = false;
    const before = structuredClone(river);
    servers.played['j-river']!.add('3');
    const job = await finish(await service.migrateUsers(['e-river']));
    expect(job.status).toBe('completed');
    expect(river).toEqual(before);
    expect(servers.played['j-river']).toEqual(new Set(['1', '2', '3']));
    expect(store.takeCredentials(job.id)).toEqual([]);
  });
  it.each(['complete', 'watched_only'] as const)(
    'retains explicit legacy scope %s and preserves all unrelated destination data',
    async (requestedScope) => {
      servers.userData['e-river'] = {
        '2': {
          IsFavorite: true,
          PlayCount: 8,
          PlaybackPositionTicks: 700,
          Rating: 9,
          Likes: false,
          LastPlayedDate: '2026-10-09T12:00:00.000Z',
        },
        '3': { IsFavorite: true, PlaybackPositionTicks: 1000 },
      };
      servers.userData['j-river'] = {
        '2': {
          PlaybackPositionTicks: 800,
          PlayCount: 2,
          Rating: 4,
          LastPlayedDate: '2026-10-07T12:00:00.000Z',
        },
      };
      const watchedReads = vi.fn();
      const excluded = vi.fn(async () => {
        throw new Error('Quick migration must not import this data.');
      });
      const patches: unknown[] = [];
      service.clientFactory = (...args) => {
        const client = servers.factory(...args);
        if (args[2] === 'emby') {
          const original = client.migrationItems!.bind(client);
          client.catalogItems = async () =>
            (await original()).map(({ UserData: _state, ...item }) => item as MediaItem);
          client.migrationState = async (id, _catalog, scope) => {
            watchedReads(id, scope);
            return (await original(id)).filter((item) => item.UserData?.Played === true);
          };
          client.watchedItems = excluded;
          client.migrationItems = excluded;
          client.playlists = excluded;
          client.playlistItems = excluded;
          client.userImage = excluded;
        } else {
          const update = client.updateUserData!.bind(client);
          client.updateUserData = async (...parameters) => {
            patches.push(parameters[2]);
            await update(...parameters);
          };
          client.createPlaylist = excluded;
          client.setConfiguration = excluded;
          client.setUserImage = excluded;
        }
        return client;
      };
      const preview = await service.preview(['e-river'], { migration_scope: requestedScope });
      expect(preview.migration_scope).toBe('watched_only');
      expect(preview.users[0]?.stats).toBeNull();
      expect(preview.users[0]?.history_deferred).toBe(true);
      expect(watchedReads).not.toHaveBeenCalled();
      const job = await finish(
        await service.migrateUsers(['e-river'], {}, undefined, requestedScope),
      );
      expect(job.status).toBe('completed');
      expect(job.migration_scope).toBe('watched_only');
      expect(job.results[0]?.applied).toBe(1);
      expect(watchedReads.mock.calls).toEqual([['e-river', 'watched_only']]);
      expect(excluded).not.toHaveBeenCalled();
      expect(patches).toEqual([{ Played: true }]);
      expect(servers.userData['j-river']?.['2']).toEqual({
        Played: true,
        PlaybackPositionTicks: 800,
        PlayCount: 2,
        Rating: 4,
        LastPlayedDate: '2026-10-07T12:00:00.000Z',
      });
      expect(servers.userData['j-river']?.['3']).toBeUndefined();
    },
  );

  it('new accounts keep template defaults and legacy complete requests never import other personal data', async () => {
    servers.users.emby[2]!.Configuration = { AudioLanguagePreference: 'spa' };
    servers.images['e-sam'] = { contentType: 'image/png', data: new Uint8Array([137, 80]) };
    servers.userData['e-sam'] = { '1': { IsFavorite: true, PlaybackPositionTicks: 500 } };
    const quick = await finish(
      await service.migrateUsers(['e-sam'], {}, undefined, 'watched_only'),
    );
    expect(quick.status).toBe('completed');
    const target = servers.users.jellyfin.find((user) => user.Name === 'sam')!;
    expect(target.Configuration).toEqual(servers.users.jellyfin[0]!.Configuration);
    expect(target.Policy).toEqual(servers.users.jellyfin[0]!.Policy);
    expect(servers.images[target.Id]).toBeUndefined();
    expect(servers.userData[target.Id]?.['1']).toBeUndefined();
    expect(store.takeCredentials(quick.id)).toHaveLength(1);
    const complete = await finish(await service.migrateUsers(['e-sam'], {}, undefined, 'complete'));
    expect(complete.migration_scope).toBe('watched_only');
    expect(complete.results[0]?.created).toBe(false);
    expect(servers.userData[target.Id]?.['1']).toBeUndefined();
    expect(target.Configuration).toEqual(servers.users.jellyfin[0]!.Configuration);
    expect(servers.images[target.Id]).toBeUndefined();
    expect(store.takeCredentials(complete.id)).toEqual([]);
  });

  it.each([undefined, 'complete', 'watched_only'] as const)(
    'narrows durable legacy scope %s to watched-only across a store restart',
    async (legacyScope) => {
      await service.stop();
      const timestamp = new Date().toISOString();
      const queued: Job = {
        id: 'durable-quick-job',
        kind: 'migrate',
        status: 'queued',
        created_at: timestamp,
        updated_at: timestamp,
        migration_scope: legacyScope,
        progress: { processed: 0, total: 1 },
        results: [],
      };
      servers.userData['e-river'] = { '3': { IsFavorite: true } };
      store.saveQueuedJob(
        queued,
        [
          {
            source_user_id: 'e-river',
            migration_scope: legacyScope,
            migration_source: { server_id: 'demo-emby', user_id: 'e-river', username: 'river' },
            migration_destination: {
              server_id: 'demo-jellyfin',
              target_user_id: 'j-river',
              username: 'river',
              source_username: 'river',
            },
          },
        ],
        store.settings(),
      );
      store.close();
      store = new Store(directory);
      service = new Service(store, { clientFactory: servers.factory });
      await service.start();
      const job = await finish(queued);
      expect(job.status).toBe('completed');
      expect(job.migration_scope).toBe('watched_only');
      expect(job.results[0]?.data?.favorites).toBe(0);
      expect(servers.userData['j-river']?.['3']).toBeUndefined();
    },
  );

  it('retains a trusted review duration across queue restart and adds the whole accepted job duration', async () => {
    await service.stop();
    const timestamp = new Date().toISOString();
    const previewTiming = {
      preview_id: '00000000-0000-4000-8000-000000000001',
      started_at: '2026-10-16T00:00:00.000Z',
      finished_at: '2026-10-16T00:00:01.234Z',
      elapsed_ms: 1234,
      user_count: 1,
    };
    const queued: Job = {
      id: 'reviewed-durable-job',
      kind: 'migrate',
      status: 'queued',
      created_at: timestamp,
      updated_at: timestamp,
      preview_timing: previewTiming,
      progress: { processed: 0, total: 1 },
      results: [],
    };
    store.saveQueuedJob(
      queued,
      [
        {
          source_user_id: 'e-river',
          migration_source: { server_id: 'demo-emby', user_id: 'e-river', username: 'river' },
          migration_destination: {
            server_id: 'demo-jellyfin',
            target_user_id: 'j-river',
            username: 'river',
            source_username: 'river',
          },
        },
      ],
      store.settings(),
    );
    store.close();
    store = new Store(directory);
    service = new Service(store, { clientFactory: servers.factory });
    await service.start();
    const result = await finish(queued);
    expect(result.status).toBe('completed');
    expect(result.preview_timing).toEqual(previewTiming);
    expect(result.workflow_elapsed_ms).toBe(1234 + result.elapsed_ms!);
    expect(result.results[0]?.data?.verification?.mismatched).toBe(0);
  });

  it('copies accepted review timing so later caller mutations cannot alter durable measurements', async () => {
    const previewTiming = {
      preview_id: '00000000-0000-4000-8000-000000000001',
      started_at: '2026-10-16T00:00:00.000Z',
      finished_at: '2026-10-16T00:00:01.234Z',
      elapsed_ms: 1234,
      user_count: 1,
    };
    const queued = await service.migrateUsers(
      ['e-river'],
      {},
      undefined,
      'watched_only',
      undefined,
      previewTiming,
    );
    previewTiming.elapsed_ms = 0;
    const result = await finish(queued);
    expect(result.preview_timing?.elapsed_ms).toBe(1234);
    expect(result.workflow_elapsed_ms).toBe(1234 + result.elapsed_ms!);
  });

  it.each(['jellyfin_url', 'emby_url', 'discord_enabled'] as const)(
    'rejects a concurrent %s configuration change during asynchronous migration preflight',
    async (field) => {
      const bot = new FakeBot();
      let release!: () => void;
      const validating = vi.spyOn(bot, 'validateRecipient').mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      });
      service.bot = bot;
      const clients = vi.fn(servers.factory);
      service.clientFactory = clients;
      const pending = service.migrateUsers(['e-alex'], { 'e-alex': '123456789' });
      const rejected = expect(pending).rejects.toThrow(
        'Configuration changed during migration preparation',
      );
      await vi.waitFor(() => expect(validating).toHaveBeenCalledOnce());
      store.saveSettings({
        ...store.settings(),
        [field]: field === 'discord_enabled' ? true : 'http://different-media-server',
      });
      release();
      await rejected;
      expect(store.jobs()).toEqual([]);
      expect(store.queuedJobs()).toEqual([]);
      expect(service.jobTasks.size).toBe(0);
      expect(clients).not.toHaveBeenCalled();
      expect(servers.users.jellyfin).toHaveLength(2);
      expect(servers.played['j-river']).toEqual(new Set(['1']));
    },
  );

  it('rejects unknown migration scopes before any reads or queued mutations', async () => {
    const reads = vi.fn();
    service.clientFactory = (...args) => {
      reads();
      return servers.factory(...args);
    };
    await expect(
      service.preview(['e-river'], { migration_scope: 'unknown' as never }),
    ).rejects.toThrow('Choose played-status and favorites migration');
    await expect(
      service.migrateUsers(['e-river'], {}, undefined, 'unknown' as never),
    ).rejects.toThrow('Choose played-status and favorites migration');
    expect(reads).not.toHaveBeenCalled();
    expect(store.jobs()).toEqual([]);
  });

  it.each(['complete', 'watched_only'] as const)(
    'uses approved database history for %s preview and execution without live source catalogs',
    async (scope) => {
      const approved = '7d1a6301-8c1c-4c1c-a1b1-b2139d712b80';
      let latest = approved;
      const sourceItems = await servers.factory('http://emby', 'fixture', 'emby').items('e-river');
      const captured = (id: string, userId: string) => {
        const timestamp = new Date().toISOString();
        return {
          id,
          metadata: {
            id,
            source_server_url: 'http://emby',
            source_server_id: 'fixture-source-server',
            source_server_version: '4.10.1.0',
            source_user_id: userId,
            source_username: 'river',
            scope: 'complete' as const,
            started_at: timestamp,
            finished_at: timestamp,
            expires_at: new Date(Date.now() + 48 * 60 * 60_000).toISOString(),
            items: sourceItems.length,
            playlists: 0,
            playlist_entries: 0,
            bytes: 4096,
            avatar: false,
            source_type: 'sqlite_online_backup' as const,
            schema: 'emby-4.10.1.0',
          },
          result: {
            id,
            requested_at: timestamp,
            binding: {
              url: 'http://emby',
              server_id: 'fixture-source-server',
              version: '4.10.1.0',
            },
            ok: true,
            started_at: timestamp,
            finished_at: timestamp,
            identities: { 'e-river': 1 },
            schema: 'emby-4.10.1.0',
            bytes: 4096,
          },
        };
      };
      const select = vi
        .spyOn(service.sourceSnapshots, 'select')
        .mockImplementation(async (userId, _settings, serverId, id) => {
          expect(serverId).toBe('fixture-source-server');
          return captured(id ?? latest, userId);
        });
      const items = vi
        .spyOn(service.sourceSnapshots, 'items')
        .mockImplementation(async (selected, userId, selectedScope) => {
          expect(selected.id).toBe(approved);
          expect(userId).toBe('e-river');
          expect(selectedScope).toBe('watched_only');
          return structuredClone(sourceItems);
        });
      const forbiddenSourceReads = vi.fn(async () => {
        throw new Error('Saved history must not scan the live source library.');
      });
      const freshTargetReads = vi.fn();
      const sourcePlaylists = vi.fn();
      service.clientFactory = (...args) => {
        const client = servers.factory(...args);
        if (args[2] === 'emby') {
          client.systemInfo = async () => ({ Version: '4.10.1.0', Id: 'fixture-source-server' });
          client.items = forbiddenSourceReads;
          client.migrationItems = forbiddenSourceReads;
          client.watchedItems = forbiddenSourceReads;
          const playlists = client.playlists!.bind(client);
          client.playlists = async (id) => {
            sourcePlaylists(id);
            return playlists(id);
          };
        } else {
          const userData = client.userData!.bind(client);
          client.userData = async (userId, itemId) => {
            freshTargetReads(userId, itemId);
            return userData(userId, itemId);
          };
        }
        return client;
      };
      const preview = await service.preview(['e-river'], {
        migration_scope: scope,
        use_snapshots: true,
      });
      expect(preview.source_snapshot_ids).toEqual({ 'e-river': approved });
      expect(preview.users[0]?.source_snapshot).toMatchObject({
        id: approved,
        source_username: 'river',
      });
      latest = '99b59955-98ea-453d-9d25-a2b3f3cbac0b';
      const job = await finish(
        await service.migrateUsers(['e-river'], {}, undefined, scope, preview.source_snapshot_ids),
      );
      expect(job.status).toBe('completed');
      expect(job.source_snapshot_ids).toEqual({ 'e-river': approved });
      expect(job.results[0]?.source_snapshot).toMatchObject({ id: approved });
      expect(items).toHaveBeenCalledTimes(1);
      expect(select.mock.calls.map((call) => call[3])).toEqual([undefined, approved, approved]);
      expect(forbiddenSourceReads).not.toHaveBeenCalled();
      expect(freshTargetReads).not.toHaveBeenCalled();
      expect(servers.played['j-river']).toEqual(new Set(['1', '2']));
      expect(store.takeCredentials(job.id)).toEqual([]);
      expect(preview.migration_scope).toBe('watched_only');
      expect(job.migration_scope).toBe('watched_only');
      expect(sourcePlaylists).not.toHaveBeenCalled();
    },
  );

  it.each(['expired', 'unsupported', 'missing'])(
    'refuses %s database captures before creating a job or writing to Jellyfin',
    async (reason) => {
      const before = structuredClone(servers.users.jellyfin);
      const played = structuredClone(servers.played);
      const snapshot = '7d1a6301-8c1c-4c1c-a1b1-b2139d712b80';
      const sourceReads = vi.fn();
      const targetWrites = vi.fn(async () => {});
      service.clientFactory = (...args) => {
        const client = servers.factory(...args);
        if (args[2] === 'emby') {
          client.systemInfo = async () => ({ Version: '4.10.1.0', Id: 'fixture-source-server' });
          client.items = async () => {
            sourceReads();
            return [];
          };
          client.migrationItems = client.items;
          client.watchedItems = client.items;
        } else {
          client.setPolicy = targetWrites;
          client.setConfiguration = targetWrites;
          client.updateUserData = targetWrites;
          client.markPlayed = targetWrites;
        }
        return client;
      };
      vi.spyOn(service.sourceSnapshots, 'select').mockRejectedValue(
        new ServiceError(`The saved capture is ${reason}. Capture it again.`),
      );
      await expect(service.preview(['e-river'], { use_snapshots: true })).rejects.toThrow(reason);
      await expect(
        service.migrateUsers(['e-river'], {}, undefined, 'complete', { 'e-river': snapshot }),
      ).rejects.toThrow(reason);
      expect(store.jobs()).toEqual([]);
      expect(sourceReads).not.toHaveBeenCalled();
      expect(targetWrites).not.toHaveBeenCalled();
      expect(servers.users.jellyfin).toEqual(before);
      expect(servers.played).toEqual(played);
    },
  );
  it('does not reset a duplicate fresh account', async () => {
    const before = structuredClone(servers.users.jellyfin[1]);
    await expect(service.createAccount('river')).rejects.toThrow('already exists');
    expect(store.jobs()).toEqual([]);
    expect(servers.users.jellyfin[1]).toEqual(before);
  });
  it('requires explicit recovery for a tracked incomplete creation and preserves its saved password', async () => {
    store.saveSettings({ ...store.settings(), password_length: 16 });
    let failing = true;
    service.clientFactory = (...args) => {
      const client = servers.factory(...args),
        original = client.setPolicy.bind(client);
      client.setPolicy = async (...policyArgs) => {
        if (failing) throw new MediaError('Jellyfin rejected the request (HTTP 503).', 503);
        await original(...policyArgs);
      };
      return client;
    };
    expect((await finish(await service.createAccount('casey'))).status).toBe('failed');
    expect(store.account('casey')?.status).toBe('provisioning');
    const savedPassword = store.accountPassword(store.account('casey')!);
    expect(savedPassword).toHaveLength(16);
    store.saveSettings({ ...store.settings(), password_length: 64 });
    failing = false;
    const jobsBeforeRecovery = store.jobs().length;
    await expect(service.createAccount('casey')).rejects.toThrow('Recover account');
    expect(store.jobs()).toHaveLength(jobsBeforeRecovery);
    const recovery = await service.recoveryInfo('casey');
    expect(recovery.eligible).toBe(true);
    expect(recovery.target_user_id).toBeTruthy();
    const retry = await finish(await service.recoverAccount('casey', recovery.target_user_id!));
    expect(retry.status).toBe('completed');
    expect(servers.users.jellyfin.filter((user) => user.Name === 'casey')).toHaveLength(1);
    const credentials = store.takeCredentials(retry.id);
    expect(credentials).toHaveLength(1);
    expect(credentials[0]?.password).toBe(savedPassword);
  });
  it('captures the configured password length and account message before account creation starts', async () => {
    const template = 'Welcome {username}!\nSign in at {server_url}\nPassword: {password}';
    store.saveSettings({
      ...store.settings(),
      password_length: 16,
      credential_message_template: template,
      jellyfin_public_url: 'https://watch.example.test',
    });
    service.clientFactory = (...args) => {
      const client = servers.factory(...args);
      const original = client.createUser.bind(client);
      client.createUser = async (username, password) => {
        expect(password).toHaveLength(16);
        expect(password).toMatch(/^[A-Za-z2-9]+$/);
        expect(password).not.toMatch(/[0Oo1IilL]/);
        store.saveSettings({
          ...store.settings(),
          password_length: 64,
          credential_message_template: 'Changed {username}: {password} at {server_url}',
        });
        return original(username, password);
      };
      return client;
    };
    const job = await finish(await service.createAccount('casey'));
    expect(job.status).toBe('completed');
    const credentials = store.takeCredentials(job.id);
    expect(credentials).toHaveLength(1);
    const credential = credentials[0]!;
    expect(credential.password).toHaveLength(16);
    expect(credential.message).toBe(
      `Welcome casey!\nSign in at https://watch.example.test\nPassword: ${credential.password}`,
    );
    expect(JSON.stringify(job)).not.toContain(credential.password);
    expect(JSON.stringify(job)).not.toContain(credential.message);
  });
  it('rejects an unusable saved message before issuing any account or password mutation', async () => {
    store.saveSettings({
      ...store.settings(),
      credential_message_template: 'Missing server URL: {username} {password}',
    });
    const create = vi.fn();
    const password = vi.fn();
    service.clientFactory = (...args) => {
      const client = servers.factory(...args);
      client.createUser = create;
      client.setPassword = password;
      return client;
    };
    await expect(service.createAccount('casey')).rejects.toThrow(
      'must include {username}, {password} and {server_url}',
    );
    expect(store.jobs()).toEqual([]);
    expect(create).not.toHaveBeenCalled();
    expect(password).not.toHaveBeenCalled();
    expect(store.account('casey')).toBeNull();
  });
  it('never retries an uncertain creation or resets its password automatically', async () => {
    const calls: string[] = [];
    service.clientFactory = (...args) => {
      const client = servers.factory(...args);
      client.createUser = async (username) => {
        calls.push(username);
        throw new MediaError('Jellyfin request timed out.');
      };
      return client;
    };
    expect((await finish(await service.createAccount('casey'))).status).toBe('failed');
    await expect(service.createAccount('casey')).rejects.toThrow('uncertain');
    expect(store.jobs()).toHaveLength(1);
    expect(calls).toEqual(['casey']);
    expect(store.account('casey')?.status).toBe('uncertain');
  });
  it('journals uncertain account creation before sending the request, then confirms its identity', async () => {
    const sent = vi.fn();
    service.clientFactory = (...args) => {
      const client = servers.factory(...args);
      const original = client.createUser.bind(client);
      client.createUser = async (username, password) => {
        const pending = store.account(username)!;
        expect(pending.status).toBe('uncertain');
        expect(pending.remote_id).toBeNull();
        expect(store.accountPassword(pending)).toBe(password);
        sent();
        return original(username, password);
      };
      return client;
    };
    const job = await finish(await service.createAccount('casey'));
    expect(job.status).toBe('completed');
    expect(sent).toHaveBeenCalledOnce();
    expect(store.account('casey')?.status).toBe('ready');
    expect(store.account('casey')?.remote_id).toBe(job.results[0]?.target_user_id);
  });

  it('bounds observational history checkpoints to time rather than write count and flushes completion', async () => {
    const catalog = Array.from({ length: 64 }, (_, index) => ({
      Id: `bulk-${index}`,
      Name: `Movie ${index}`,
      Type: 'Movie',
      ProviderIds: { Tmdb: `bulk-${index}` },
    }));
    service.clientFactory = (...args) => {
      const client = servers.factory(...args);
      if (args[2] === 'emby')
        client.migrationItems = async () =>
          catalog.map((item) => ({ ...item, UserData: { Played: true } }));
      return client;
    };
    servers.media = structuredClone(catalog);
    const snapshots: Job[] = [];
    const originalSave = store.saveJob.bind(store);
    vi.spyOn(store, 'saveJob').mockImplementation((job) => {
      snapshots.push(structuredClone(job));
      originalSave(job);
    });
    const clock = vi.spyOn(performance, 'now').mockReturnValue(performance.now());
    try {
      const job = await finish(await service.migrateUsers(['e-river']));
      expect(job.status).toBe('completed');
      expect(job.results[0]?.applied).toBe(64);
      const history = snapshots.filter((entry) => entry.progress.phase === 'transferring_history');
      expect(history).toHaveLength(3); // Two phase-entry saves and one final flush.
      expect(history.filter((entry) => Number(entry.progress.items_processed) > 0)).toHaveLength(1);
      expect(job.results[0]?.timing?.checkpoints).toEqual({
        count: 1,
        total_duration_ms: 0,
        max_duration_ms: 0,
      });
      expect(history.at(-1)?.progress).toMatchObject({
        processed: 0,
        total: 1,
        current_user: 'river',
        items_processed: 64,
        items_total: 64,
        items_updated: 64,
      });
      expect(snapshots.map((entry) => entry.progress.phase)).toEqual(
        expect.arrayContaining([
          'reading_source',
          'preparing_account',
          'reading_target',
          'transferring_history',
          'verifying_history',
        ]),
      );
      expect(job.progress).toEqual({ processed: 1, total: 1 });
      expect(Date.parse(job.started_at!)).toBeGreaterThan(0);
      expect(Date.parse(job.finished_at!)).toBeGreaterThanOrEqual(Date.parse(job.started_at!));
    } finally {
      clock.mockRestore();
    }
  });

  it('bounds persisted migration diagnostics and never serializes arbitrary upstream name objects', async () => {
    service.clientFactory = (...args) => {
      const client = servers.factory(...args);
      client.migrationItems = async () =>
        args[2] === 'emby'
          ? ([
              ...Array.from({ length: 201 }, (_, index) => ({
                Id: `unmatched-${index}`,
                Name: { credential: 'upstream-private-diagnostic' },
                Type: 'Movie',
                ProviderIds: { Tmdb: `missing-${index}` },
                UserData: { Played: true },
              })),
              ...Array.from({ length: 201 }, (_, index) => ({
                Id: `ambiguous-${index}`,
                Name: 'A'.repeat(700),
                Type: 'Movie',
                SeriesName: 'S'.repeat(700),
                ProductionYear: 2024,
                Path: 'https://user:PRIVATE_PASSWORD@host/item?api_key=PRIVATE_KEY#PRIVATE_FRAGMENT',
                ProviderIds: { Tmdb: 'duplicate' },
                UserData: { Played: true },
              })),
            ] as unknown as MediaItem[])
          : Array.from({ length: 21 }, (_, index) => ({
              Id: `candidate-${index}`,
              Name: 'C'.repeat(700),
              Type: 'Movie',
              Path: '/media/' + 'P'.repeat(2000),
              ProviderIds: { Tmdb: 'duplicate', PluginCredential: 'PRIVATE_PROVIDER_CREDENTIAL' },
              UserData: { PrivateSession: 'PRIVATE_SESSION' },
            }));
      return client;
    };
    const job = await finish(await service.migrateUsers(['e-river']));
    expect(job.status).toBe('partial');
    expect(job.results[0]).toMatchObject({ unmatched: 201, ambiguous: 201 });
    expect(job.results[0]?.unmatched_items).toHaveLength(200);
    expect(job.results[0]?.unmatched_items?.[0]?.name).toBe('');
    expect(job.results[0]?.ambiguous_items?.length).toBeGreaterThan(0);
    expect(job.results[0]?.ambiguous_items?.length).toBeLessThan(200);
    expect(job.results[0]?.ambiguous_items?.[0]?.name).toHaveLength(512);
    expect(job.results[0]?.ambiguous_items?.[0]?.candidate_ids).toHaveLength(20);
    const diagnostic = job.results[0]?.ambiguous_items?.[0];
    expect(diagnostic).toMatchObject({
      type: 'Movie',
      production_year: 2024,
      candidate_count: 21,
      method: 'provider_id',
      reason_codes: ['duplicate_provider_id'],
      path_resolution: 'no_candidate_at_path',
    });
    expect(diagnostic?.series_name).toHaveLength(512);
    expect(diagnostic?.path).toBeUndefined();
    expect(diagnostic?.candidates).toHaveLength(20);
    expect(diagnostic?.candidates?.[0]?.name).toHaveLength(512);
    expect(diagnostic?.candidates?.[0]?.path).toHaveLength(1024);
    expect(diagnostic?.candidates?.[0]?.provider_ids).toEqual({ Tmdb: 'duplicate' });
    expect(diagnostic?.candidate_ids).toEqual(
      diagnostic?.candidates?.map((candidate) => candidate.id),
    );
    expect(JSON.stringify(job)).not.toMatch(/PRIVATE_|PluginCredential|PrivateSession/);
    expect(
      Buffer.byteLength(
        JSON.stringify({
          ambiguous_items: job.results[0]?.ambiguous_items,
          unmatched_items: job.results[0]?.unmatched_items,
        }),
      ),
    ).toBeLessThanOrEqual(MAX_RESULT_DIAGNOSTIC_BYTES);
    expect(job.results[0]?.data?.warnings).toContain(
      'Result diagnostic details are limited to 1 MiB per account. Full counts are shown; migration checks every item.',
    );
    expect(JSON.stringify(job)).not.toContain('upstream-private-diagnostic');
    expect(job.results[0]?.data?.warnings).toContain(
      'Result details are limited to 200 unmatched items, 200 ambiguous items, and 20 candidates per item. Full counts are shown; migration checks every item.',
    );
  });
  it('persists actionable episode and candidate identity context without changing conflict decisions', async () => {
    const before = structuredClone(servers.played);
    service.clientFactory = (...args) => {
      const client = servers.factory(...args);
      client.migrationItems = async () => [
        {
          Id: args[2] === 'emby' ? 'source-episode' : 'target-episode',
          Name: args[2] === 'emby' ? 'The Double Episode' : 'The Other Episode',
          Type: 'Episode',
          SeriesName: args[2] === 'emby' ? 'The Source Show' : 'The Destination Show',
          ProductionYear: 2020,
          ParentIndexNumber: 2,
          IndexNumber: args[2] === 'emby' ? 4 : 5,
          IndexNumberEnd: 6,
          Path: '/media/show/episode.mkv',
          ProviderIds: { Tvdb: '555' },
          SeriesProviderIds: { Tvdb: args[2] === 'emby' ? '100' : '200' },
          UserData: { Played: args[2] === 'emby' },
        },
      ];
      return client;
    };
    const job = await finish(await service.migrateUsers(['e-river']));
    expect(job.results[0]).toMatchObject({ ambiguous: 1, applied: 0 });
    expect(job.results[0]?.ambiguous_items).toEqual([
      {
        id: 'source-episode',
        name: 'The Double Episode',
        type: 'Episode',
        series_name: 'The Source Show',
        production_year: 2020,
        season_number: 2,
        episode_number: 4,
        episode_number_end: 6,
        path: '/media/show/episode.mkv',
        provider_ids: { Tvdb: '555' },
        series_provider_ids: { Tvdb: '100' },
        candidate_ids: ['target-episode'],
        candidate_count: 1,
        method: 'provider_id',
        reason_codes: ['numbering_conflict', 'provider_conflict'],
        reason:
          'Provider IDs disagree or contain contradictory aliases; episode or season numbering also disagrees. An exact path cannot override conflicting identity metadata.',
        path_resolution: 'conflict_prevents_path_resolution',
        candidates: [
          {
            id: 'target-episode',
            name: 'The Other Episode',
            type: 'Episode',
            series_name: 'The Destination Show',
            production_year: 2020,
            season_number: 2,
            episode_number: 5,
            episode_number_end: 6,
            path: '/media/show/episode.mkv',
            provider_ids: { Tvdb: '555' },
            series_provider_ids: { Tvdb: '200' },
          },
        ],
      },
    ]);
    expect(servers.played).toEqual(before);
  });
  it('omits credential-bearing URL and control-character paths while retaining local filesystem context', async () => {
    const paths = [
      'http://user:PRIVATE_PASSWORD@host/item?api_key=PRIVATE_KEY#PRIVATE_FRAGMENT',
      'smb://user:PRIVATE_PASSWORD@host/share/item',
      'custom:PRIVATE_TOKEN',
      '//user:PRIVATE_PASSWORD@host/item',
      '\\\\user:PRIVATE_PASSWORD@host\\item',
      '/media/movie\nPRIVATE_CONTROL.mkv',
      ' https://user:PRIVATE_PASSWORD@host/item?api_key=PRIVATE_KEY ',
      'C:\\media\\source.mkv',
      '/media/source.mkv',
    ];
    service.clientFactory = (...args) => {
      const client = servers.factory(...args);
      client.migrationItems = async () =>
        args[2] === 'emby'
          ? paths.map((Path, index) => ({
              Id: `source-${index}`,
              Name: 'A source movie',
              Type: 'Movie',
              Path,
              ProviderIds: { Tmdb: 'duplicate' },
              UserData: { Played: true },
            }))
          : [
              {
                Id: 'a',
                Type: 'Movie',
                Path: 'C:\\media\\a.mkv',
                ProviderIds: { Tmdb: 'duplicate' },
              },
              { Id: 'b', Type: 'Movie', Path: '/media/b.mkv', ProviderIds: { Tmdb: 'duplicate' } },
            ];
      return client;
    };
    const job = await finish(await service.migrateUsers(['e-river']));
    const issues = job.results[0]?.ambiguous_items;
    expect(issues).toHaveLength(paths.length);
    expect(issues?.slice(0, 7).every((issue) => issue.path === undefined)).toBe(true);
    expect(issues?.slice(7).map((issue) => issue.path)).toEqual(paths.slice(7));
    expect(issues?.[0]?.candidates?.map((candidate) => candidate.path)).toEqual([
      'C:\\media\\a.mkv',
      '/media/b.mkv',
    ]);
    expect(JSON.stringify(job)).not.toContain('PRIVATE');
  });
  it('reads source history successfully before creating any target account', async () => {
    service.clientFactory = (...args) => {
      const client = servers.factory(...args);
      if (args[2] === 'emby')
        client.items = async () => {
          throw new MediaError('Emby unavailable.');
        };
      return client;
    };
    const before = structuredClone(servers.users.jellyfin);
    const job = await finish(await service.migrateUsers(['e-alex']));
    expect(job.status).toBe('failed');
    expect(servers.users.jellyfin).toEqual(before);
  });
  it('removes delivered credentials and excludes passwords from audit records', async () => {
    const bot = new FakeBot();
    service.bot = bot;
    const job = await finish(await service.migrateUsers(['e-alex'], { 'e-alex': '123456789' }));
    expect(bot.delivered).toHaveLength(1);
    expect(JSON.stringify(job)).not.toContain(bot.delivered[0]![2]);
    expect(store.takeCredentials(job.id)).toEqual([]);
    expect(store.link('123456789')?.username).toBe('alex');
  });
  it('passes the exact captured administrator message to private Discord delivery', async () => {
    const template = 'Ahoy {username}!\n{server_url}\nYour password: {password}';
    store.saveSettings({ ...store.settings(), credential_message_template: template });
    const bot = new FakeBot();
    const delivery = vi.spyOn(bot, 'sendCredentials');
    service.bot = bot;
    service.clientFactory = (...args) => {
      const client = servers.factory(...args);
      const original = client.createUser.bind(client);
      client.createUser = async (...parameters) => {
        store.saveSettings({
          ...store.settings(),
          credential_message_template: 'Changed {username}: {password} at {server_url}',
        });
        return original(...parameters);
      };
      return client;
    };
    const job = await finish(await service.createAccount('alex', '123456789'));
    expect(job.status).toBe('completed');
    expect(job.results[0]?.discord_delivery).toBe('sent');
    expect(job.results[0]?.delivery_issue).toBeUndefined();
    expect(store.botMessages(job.id)[0]).toMatchObject({ status: 'sent', content: '' });
    expect(store.botMessages(job.id)[0]?.delivery_issue).toBeUndefined();
    const args = delivery.mock.calls[0] as unknown as [
      string,
      string,
      string,
      string,
      boolean,
      string,
    ];
    expect(args[3]).toBe('');
    expect(args[5]).toBe(`Ahoy alex!\nyour Jellyfin sign-in address\nYour password: ${args[2]}`);
    expect(store.takeCredentials(job.id)).toEqual([]);
    expect(JSON.stringify(job)).not.toContain(args[2]);
  });
  it('retains one-time credentials after failed Discord delivery without exposing library exceptions', async () => {
    const bot = new FakeBot();
    const delivery = vi
      .spyOn(bot, 'sendCredentials')
      .mockRejectedValueOnce(new Error('library-secret-error'));
    service.bot = bot;
    const job = await finish(await service.createAccount('alex', '123456789'));
    expect(job.status).toBe('partial');
    expect(job.results[0]).toMatchObject({
      discord_delivery: 'failed',
      delivery_issue: 'send_error',
    });
    expect(store.botMessages(job.id)[0]).toMatchObject({
      status: 'uncertain',
      delivery_issue: 'send_error',
      content: '',
    });
    expect(JSON.stringify(job)).not.toContain('library-secret-error');
    expect(store.takeCredentials(job.id)).toHaveLength(1);
    expect(delivery).toHaveBeenCalledOnce();
  });

  it.each([
    { issue: 'rejected', status: 'failed' },
    { issue: 'timeout', status: 'uncertain' },
    { issue: 'interrupted', status: 'uncertain' },
    { issue: 'unavailable', status: 'failed' },
  ] as const)(
    'records a $issue event without losing credentials or repeating Discord delivery',
    async ({ issue, status }) => {
      const bot = new FakeBot();
      const delivery = vi
        .spyOn(bot, 'sendCredentials')
        .mockRejectedValueOnce(new DiscordDeliveryError(issue, 'synthetic-private-provider-error'));
      service.bot = bot;
      const job = await finish(await service.createAccount('alex', '123456789'));
      expect(job.status).toBe('partial');
      expect(job.results[0]).toMatchObject({ discord_delivery: 'failed', delivery_issue: issue });
      const messages = store.botMessages(job.id);
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatchObject({ status, delivery_issue: issue, content: '' });
      expect(JSON.stringify({ messages, job })).not.toContain('synthetic-private-provider-error');
      expect(store.takeCredentials(job.id)).toHaveLength(1);
      expect(delivery).toHaveBeenCalledOnce();
    },
  );

  it('keeps a local failure before submission out of Discord outcome history', async () => {
    const bot = new FakeBot();
    const delivery = vi.spyOn(bot, 'sendCredentials');
    service.bot = bot;
    vi.spyOn(store, 'saveBotMessage').mockImplementationOnce(() => {
      throw new Error('synthetic archive failure');
    });
    const job = await finish(await service.createAccount('alex', '123456789'));
    expect(job.results[0]).toMatchObject({ discord_delivery: 'failed' });
    expect(job.results[0]?.delivery_issue).toBeUndefined();
    expect(store.botMessages(job.id)).toEqual([]);
    expect(store.takeCredentials(job.id)).toHaveLength(1);
    expect(delivery).not.toHaveBeenCalled();
  });

  it('checks recipient membership again immediately before sending credentials', async () => {
    const bot = new FakeBot();
    let validations = 0;
    bot.validateRecipient = async () => {
      if (++validations > 1) throw new Error('Membership expired');
    };
    service.bot = bot;
    const job = await finish(await service.createAccount('alex', '123456789'));
    expect(job.results[0]).toMatchObject({
      discord_delivery: 'failed',
      delivery_issue: 'unavailable',
    });
    expect(store.botMessages(job.id)).toEqual([]);
    expect(bot.delivered).toEqual([]);
    expect(store.takeCredentials(job.id)).toHaveLength(1);
  });
  it('suspends and reenables only a linked account while preserving policy details and watch history', async () => {
    const bot = new FakeBot();
    service.bot = bot;
    expect((await finish(await service.createAccount('alex', '123456789'))).status).toBe(
      'completed',
    );
    const alex = servers.users.jellyfin.find((user) => user.Name === 'alex')!,
      before = structuredClone(alex.Policy);
    servers.played[alex.Id] = new Set(['1']);
    await service.recordSubscription({
      id: 'expire',
      action: 'expire',
      discord_user_id: '123456789',
      source: 'discord_role',
    });
    await service.applySubscription('expire');
    expect(alex.Policy?.IsDisabled).toBe(true);
    expect(store.link('123456789')?.disabled_by_jellyport).toBe(1);
    await service.recordSubscription({
      id: 'subscribe',
      action: 'subscribe',
      discord_user_id: '123456789',
      source: 'discord_role',
    });
    await service.applySubscription('subscribe');
    expect(alex.Policy).toEqual(before);
    expect(store.link('123456789')?.disabled_by_jellyport).toBe(0);
    expect(servers.played[alex.Id]).toEqual(new Set(['1']));
  });
  it('keeps cancellation in review by default and deduplicates events', async () => {
    const event = {
      id: 'cancel',
      action: 'cancel' as const,
      username: 'alex',
      discord_user_id: '123456789',
      source: 'mee6_message',
    };
    await service.recordSubscription(event);
    await service.recordSubscription(event);
    expect(store.subscriptions()).toHaveLength(1);
    expect(store.subscription('cancel')?.status).toBe('pending');
  });
  it('cannot disable an unlinked account based on a username', async () => {
    service.bot = new FakeBot();
    const before = structuredClone(servers.users.jellyfin);
    await service.recordSubscription({
      id: 'unlinked',
      action: 'expire',
      username: 'river',
      discord_user_id: '123456789',
      source: 'discord_role',
    });
    await expect(service.applySubscription('unlinked')).rejects.toThrow(
      'no Jellyport identity link',
    );
    expect(servers.users.jellyfin).toEqual(before);
  });
  it('does not claim an existing account during automated subscription provisioning', async () => {
    const bot = new FakeBot();
    bot.username = 'river';
    service.bot = bot;
    await service.setMembershipAccess({
      discord_user_id: '123456789',
      access_mode: 'subscription',
      tier_id: 'sloop',
      provision_jellyfin: true,
    });
    const before = structuredClone(servers.users.jellyfin);
    await service.recordSubscription({
      id: 'unlinked',
      action: 'subscribe',
      discord_user_id: '123456789',
      source: 'mee6_message',
    });
    await expect(service.applySubscription('unlinked')).rejects.toThrow('admin-approved migration');
    expect(servers.users.jellyfin).toEqual(before);
    expect(store.link('123456789')).toBeNull();
  });
  it('classifies verified transfer separately from informational saved-history warnings', async () => {
    savedPreview();
    const select = vi.mocked(service.sourceSnapshots.select).getMockImplementation()!;
    vi.mocked(service.sourceSnapshots.select).mockImplementation(async (...args) => {
      const selected = await select(...args);
      selected.metadata.diagnostics = {
        unsupported_state_items: 0,
        invalid_resume_positions: 0,
        invalid_display_names: 0,
        orphan_state_items: 545,
      };
      return selected;
    });
    const preview = await service.preview(['e-river'], { use_snapshots: true });
    const job = await finish(
      await service.migrateUsers(
        ['e-river'],
        {},
        undefined,
        'watched_only',
        preview.source_snapshot_ids,
      ),
    );
    expect(job.status).toBe('partial');
    expect(job.results[0]).toMatchObject({
      migration_outcome: { version: 1, execution: 'verified', unresolved_source_history: 545 },
      data: { verification: { missing: 0, mismatched: 0 } },
    });
    expect(job.results[0]?.data?.warnings).toHaveLength(1);
  });
  it.each(['failed write', 'failed readback', 'unverified capabilities'])(
    'never labels a migration operationally verified after %s',
    async (failure) => {
      const factory = service.clientFactory;
      let reads = 0;
      service.clientFactory = (...args) => {
        const client = factory(...args);
        if (args[2] === 'jellyfin') {
          if (failure === 'failed write')
            client.updateUserData = async () => {
              throw new MediaError('Fixture rejected update.');
            };
          if (failure === 'unverified capabilities')
            client.migrationCapabilities = async () => {
              throw new MediaError('Fixture capability failure.');
            };
          if (failure === 'failed readback') {
            const destinationItems = client.destinationItems!.bind(client);
            client.destinationItems = async (...values) => {
              const items = await destinationItems(...values);
              if (++reads === 2) throw new MediaError('Fixture failed independent readback.');
              return items;
            };
          }
        }
        return client;
      };
      const job = await finish(await service.migrateUsers(['e-river']));
      expect(job.status).toBe('partial');
      expect(job.results[0]?.migration_outcome).toEqual({
        version: 1,
        execution: 'needs_review',
        unresolved_source_history: 0,
      });
    },
  );
  it('requires reviewed history-only targets for template and administrator migrations', async () => {
    servers.users.emby[0]!.Name = 'Member template';
    expect((await service.preview(['e-alex'])).users[0]?.history_only).toBe(true);
    expect((await finish(await service.migrateUsers(['e-alex']))).status).toBe('failed');
    servers.users.emby[0]!.Name = 'river';
    servers.users.jellyfin[1]!.Policy!.IsAdministrator = true;
    expect((await service.preview(['e-alex'])).users[0]?.history_only).toBe(true);
    expect((await finish(await service.migrateUsers(['e-alex']))).status).toBe('failed');
  });
  it('never uses template watch history as a new account baseline', async () => {
    servers.played.template = new Set(['1', '2', '3']);
    expect((await service.preview(['e-alex'])).users[0]?.stats).toBeNull();
    const job = await finish(await service.migrateUsers(['e-alex']));
    expect(job.results[0]?.already_played).toBe(0);
    expect(job.results[0]?.applied).toBe(3);
  });
  it('keeps Jellyfin template users visible when Emby is unavailable', async () => {
    service.clientFactory = (...args) => {
      const client = servers.factory(...args);
      if (args[2] === 'emby')
        client.users = async () => {
          throw new MediaError('Unable to connect to Emby.');
        };
      return client;
    };
    const users = await service.users();
    expect(users.emby).toEqual([]);
    expect(users.jellyfin[0]?.Id).toBe('template');
    expect(users.errors).toEqual({ emby: 'Unable to connect to Emby.' });
  });
  it('does not reenable a manually disabled account on renewal', async () => {
    service.bot = new FakeBot();
    const river = servers.users.jellyfin[1]!;
    river.Policy!.IsDisabled = true;
    store.saveLink('123456789', 'river', 'j-river', false);
    await service.recordSubscription({
      id: 'renewal',
      action: 'subscribe',
      discord_user_id: '123456789',
      source: 'mee6_message',
    });
    await service.applySubscription('renewal');
    expect(river.Policy?.IsDisabled).toBe(true);
  });
  it('provisions offline role joins once and reconciles later expiration only when opted in', async () => {
    const bot = new FakeBot();
    bot.active = true;
    bot.members = [{ id: '123456789', username: 'alex' }];
    service.bot = bot;
    store.saveSettings({
      ...store.settings(),
      discord_role_events: true,
      discord_member_role_id: '12345678',
      auto_provision: true,
      auto_disable: true,
    });
    await service.setMembershipAccess({
      discord_user_id: '123456789',
      access_mode: 'subscription',
      tier_id: 'sloop',
      provision_jellyfin: true,
    });
    await service.reconcileMemberships();
    expect(store.link('123456789')?.username).toBe('alex');
    expect(store.subscriptions()).toHaveLength(1);
    await service.reconcileMemberships();
    expect(store.subscriptions()).toHaveLength(1);
    bot.active = false;
    bot.members = [];
    await service.reconcileMemberships();
    expect(store.link('123456789')?.disabled_by_jellyport).toBe(1);
    expect(servers.users.jellyfin.find((user) => user.Name === 'alex')?.Policy?.IsDisabled).toBe(
      true,
    );
  });
  it('does not auto-disable cancellation unless that separate option is enabled', async () => {
    service.bot = new FakeBot();
    store.saveLink('123456789', 'river', 'j-river');
    store.saveSettings({ ...store.settings(), auto_disable: true });
    await service.recordSubscription({
      id: 'cancel',
      action: 'cancel',
      discord_user_id: '123456789',
      source: 'mee6_message',
    });
    expect(store.subscription('cancel')?.status).toBe('pending');
    expect(servers.users.jellyfin[1]?.Policy?.IsDisabled).toBe(false);
  });
  it('cannot link different Discord members to one destination', async () => {
    const bot = new FakeBot();
    bot.username = 'river';
    service.bot = bot;
    store.saveLink('owner', 'river', 'j-river');
    const job = await finish(await service.migrateUsers(['e-river'], { 'e-river': '123456789' }));
    expect(job.status).toBe('failed');
    expect(job.results[0]?.error).toContain('another Discord user');
    expect(store.link('owner')?.remote_id).toBe('j-river');
    expect(store.link('123456789')).toBeNull();
  });
  it('requires the current Discord username for first linking and fresh creation', async () => {
    service.bot = new FakeBot();
    await expect(service.createAccount('Server Nickname', '123456789')).rejects.toThrow(
      'Discord username',
    );
    const job = await finish(await service.migrateUsers(['e-river'], { 'e-river': '123456789' }));
    expect(job.status).toBe('failed');
    expect(job.results[0]?.error).toContain('must match');
  });
  it('preserves a durable identity link when a Discord username changes', async () => {
    const bot = new FakeBot();
    bot.username = 'newname';
    service.bot = bot;
    store.saveLink('123456789', 'river', 'j-river');
    const job = await finish(await service.migrateUsers(['e-river'], { 'e-river': '123456789' }));
    expect(job.status).toBe('completed');
    expect(store.link('123456789')?.username).toBe('river');
    expect(job.results[0]?.discord_delivery).toBe('skipped_existing_account');
  });
  it('rejects duplicate or out-of-scope batch recipients and users', async () => {
    await expect(service.migrateUsers(['e-alex', 'e-alex'])).rejects.toBeInstanceOf(ServiceError);
    await expect(service.migrateUsers(['e-alex'], { 'e-river': '123456789' })).rejects.toThrow(
      'selected',
    );
    await expect(
      service.migrateUsers(['e-alex', 'e-river'], { 'e-alex': 'same', 'e-river': 'same' }),
    ).rejects.toThrow('different');
  });
  function approveMapping(
    sourceId: string,
    targetName: string,
    targetId: string | null = null,
    discordId: string | null = null,
  ) {
    const source = servers.users.emby.find((user) => user.Id === sourceId)!;
    return service.mappings.save(
      {
        source_user_id: sourceId,
        source_username: source.Name,
        target_user_id: targetId,
        target_username: targetName,
        discord_user_id: discordId,
        discord_username: discordId ? 'verified.original' : null,
      },
      store.settings(),
    );
  }
  it('legacy played-only scope imports only played flags while excluding resume, favorites, dates, counts and container-only state', async () => {
    servers.media.push(
      { Id: 'series', Type: 'Series', Name: 'Continuing show', ProviderIds: { Tvdb: '100' } },
      {
        Id: 'season',
        Type: 'Season',
        Name: 'Season one',
        SeriesProviderIds: { Tvdb: '100' },
        IndexNumber: 1,
      },
    );
    servers.userData['e-sam'] = {
      '1': {
        IsFavorite: true,
        PlaybackPositionTicks: 300_000_000,
        PlayCount: 5,
        LastPlayedDate: '2026-10-07T01:00:00.000Z',
        Likes: false,
        Rating: 7.5,
      },
      '3': { LastPlayedDate: '2023-03-14T18:00:00.000Z' },
      series: { IsFavorite: true },
      season: { IsFavorite: true },
    };
    const preview = await service.preview(['e-sam'], { migration_scope: 'watched_only' });
    expect(preview.users[0]?.stats).toBeNull();
    expect(preview.users[0]?.history_deferred).toBe(true);
    const job = await finish(await service.migrateUsers(['e-sam'], {}, undefined, 'watched_only'));
    expect(job.results[0]).toMatchObject({
      source_items: 1,
      source_played: 1,
      source_favorites: 0,
      source_resume: 0,
    });
    expect(job.status).toBe('completed');
    const target = servers.users.jellyfin.find((user) => user.Name === 'sam')!;
    expect(servers.userData[target.Id]?.['1']).toBeUndefined();
    expect(servers.userData[target.Id]?.['3']).toEqual({ Played: true });
    expect(servers.userData[target.Id]?.series).toBeUndefined();
    expect(servers.userData[target.Id]?.season).toBeUndefined();
    expect(job.results[0]?.data).toMatchObject({
      favorites: 0,
      resume_positions: 0,
      play_counts: 0,
      last_played_dates: 0,
      ratings: 0,
      failed_items: 0,
    });
    const repeat = await finish(
      await service.migrateUsers(['e-sam'], {}, undefined, 'watched_only'),
    );
    expect(repeat.results[0]?.applied).toBe(0);
    expect(repeat.results[0]?.data?.items_updated).toBe(0);
  });
  it('uses only Jellyfin template preferences for new accounts and never copies the source avatar', async () => {
    servers.users.emby[2]!.Policy = { IsAdministrator: true, EnableAllFolders: false };
    servers.users.emby[2]!.Configuration = {
      AudioLanguagePreference: 'spa',
      SubtitleMode: 'Always',
      EnableNextEpisodeAutoPlay: true,
      OrderedViews: ['emby-library-id'],
      private_token: 'private-source-config-secret',
    };
    const picture = {
      contentType: 'image/png' as const,
      data: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    };
    servers.images['e-sam'] = picture;
    const job = await finish(await service.migrateUsers(['e-sam']));
    const target = servers.users.jellyfin.find((user) => user.Name === 'sam')!;
    expect(target.Policy).toEqual(servers.users.jellyfin[0]!.Policy);
    expect(target.Configuration).toEqual(servers.users.jellyfin[0]!.Configuration);
    expect(target.Configuration).not.toHaveProperty('OrderedViews');
    expect(target.Configuration).not.toHaveProperty('private_token');
    expect(servers.images[target.Id]).toBeUndefined();
    expect(job.results[0]?.data?.avatar).toBe(false);
    expect(job.results[0]?.data?.preferences).toEqual([]);
    expect(JSON.stringify(job)).not.toContain('private-source-config-secret');
  });
  it('preserves existing preferences, avatar, favorites, ratings and newer Jellyfin playback progress', async () => {
    const river = servers.users.jellyfin[1]!;
    river.Configuration = { AudioLanguagePreference: 'fra' };
    servers.users.emby[1]!.Configuration = { AudioLanguagePreference: 'spa' };
    servers.images['e-river'] = { contentType: 'image/png', data: new Uint8Array([1, 2]) };
    servers.images['j-river'] = { contentType: 'image/png', data: new Uint8Array([3, 4]) };
    servers.userData['e-river'] = {
      '2': {
        IsFavorite: false,
        PlaybackPositionTicks: 100,
        LastPlayedDate: '2025-01-01T00:00:00.000Z',
        PlayCount: 2,
        Likes: true,
        Rating: 7,
      },
    };
    servers.userData['j-river'] = {
      '2': {
        IsFavorite: true,
        PlaybackPositionTicks: 200,
        LastPlayedDate: '2026-01-01T00:00:00.000Z',
        PlayCount: 10,
        Likes: false,
        Rating: 9,
      },
    };
    const before = structuredClone(river);
    const job = await finish(await service.migrateUsers(['e-river']));
    expect(river).toEqual(before);
    expect(servers.images['j-river']?.data).toEqual(new Uint8Array([3, 4]));
    expect(servers.userData['j-river']?.['2']).toMatchObject({
      IsFavorite: true,
      PlaybackPositionTicks: 200,
      PlayCount: 10,
      Likes: false,
      Rating: 9,
      LastPlayedDate: '2026-01-01T00:00:00.000Z',
    });
    expect(job.results[0]?.data).toMatchObject({ avatar: false, preferences: [] });
  });
  it('preserves existing playlists without importing any source playlists on migration or rerun', async () => {
    servers.playlists['e-river'] = [
      {
        Id: 'source-playlist',
        Name: 'Favorites',
        Type: 'Playlist',
        MediaType: 'Video',
        items: ['2', '1', '2', 'not-present'],
      },
    ];
    servers.playlists['j-river'] = [
      { Id: 'existing', Name: 'Favorites', Type: 'Playlist', MediaType: 'Video', items: ['3'] },
    ];
    const before = structuredClone(servers.playlists['j-river']);
    const job = await finish(await service.migrateUsers(['e-river']));
    expect(job.status).toBe('completed');
    expect(servers.playlists['j-river']).toEqual(before);
    expect(job.results[0]?.data).toMatchObject({
      playlists_created: 0,
      playlist_items_added: 0,
      playlist_items_skipped: 0,
    });
    const repeat = await finish(await service.migrateUsers(['e-river']));
    expect(servers.playlists['j-river']).toEqual(before);
    expect(repeat.results[0]?.data?.playlists_created).toBe(0);
  });
  it('uses explicit mappings for unusual source names, pins created target IDs and does not DM a label', async () => {
    servers.users.emby[2]!.Name = '<Source / Account>';
    const mapping = approveMapping('e-sam', 'simple.alias');
    const bot = new FakeBot();
    service.bot = bot;
    const preview = await service.preview(['e-sam']);
    expect(preview.users[0]).toMatchObject({
      source_username: '<Source / Account>',
      username: 'simple.alias',
      mapping_id: mapping.id,
      mapping_revision: mapping.revision,
      target_exists: false,
      discord_user_id: null,
    });
    const job = await finish(
      await service.migrateUsers(['e-sam'], {}, { 'e-sam': mapping.revision }),
    );
    expect(job.status).toBe('completed');
    const target = servers.users.jellyfin.find((user) => user.Name === 'simple.alias')!;
    const bound = service.mappings.getForSource('e-sam', store.settings())!;
    expect(bound.target_user_id).toBe(target.Id);
    expect(bound.revision).not.toBe(mapping.revision);
    expect(store.takeCredentials(job.id)[0]?.username).toBe('simple.alias');
    expect(bot.delivered).toEqual([]);
    const repeat = await finish(await service.migrateUsers(['e-sam']));
    expect(repeat.status).toBe('completed');
    expect(repeat.results[0]?.created).toBe(false);
    expect(servers.users.jellyfin.filter((user) => user.Name === 'simple.alias')).toHaveLength(1);
  });
  it('permits different usernames only through a mapping with the verified stable Discord ID', async () => {
    const bot = new FakeBot();
    bot.username = 'current.discord';
    service.bot = bot;
    approveMapping('e-sam', 'friendly.alias', null, '123456789');
    const job = await finish(await service.migrateUsers(['e-sam'], { 'e-sam': '123456789' }));
    expect(job.status).toBe('completed');
    expect(bot.delivered[0]?.[1]).toBe('friendly.alias');
    expect(store.link('123456789')?.username).toBe('friendly.alias');
    await expect(service.createAccount('current.discord', '123456789')).rejects.toThrow(
      'approved Emby mapping',
    );
  });
  it('does not use username-only Discord labels to claim an identity', async () => {
    const bot = new FakeBot();
    bot.username = 'current.discord';
    service.bot = bot;
    const mapping = approveMapping('e-sam', 'friendly.alias');
    service.mappings.save({ ...mapping, discord_username: 'current.discord' }, store.settings());
    const before = structuredClone(servers.users.jellyfin);
    const job = await finish(await service.migrateUsers(['e-sam'], { 'e-sam': '123456789' }));
    expect(job.status).toBe('failed');
    expect(job.results[0]?.error).toContain('verified user ID');
    expect(servers.users.jellyfin).toEqual(before);
    expect(store.link('123456789')).toBeNull();
    expect(bot.delivered).toEqual([]);
  });
  it('rejects changed mapping revisions between preview, queueing and execution', async () => {
    const mapping = approveMapping('e-sam', 'first.alias');
    const changed = service.mappings.save(
      { ...mapping, target_username: 'second.alias' },
      store.settings(),
    );
    await expect(
      service.migrateUsers(['e-sam'], {}, { 'e-sam': mapping.revision }),
    ).rejects.toThrow('after preview');
    await expect(service.migrateUsers(['e-sam'], {}, {})).rejects.toThrow('exactly');
    await expect(
      service.migrateUsers(['e-sam'], {}, { 'e-sam': changed.revision, extra: null }),
    ).rejects.toThrow('exactly');
    const job = await service.migrateUsers(['e-sam'], {}, { 'e-sam': changed.revision });
    service.mappings.save({ ...changed, target_username: 'third.alias' }, store.settings());
    const finished = await finish(job);
    expect(finished.status).toBe('failed');
    expect(finished.results[0]?.error).toContain('queued');
    expect(servers.users.jellyfin).toHaveLength(2);
  });
  it('rejects a newly added mapping when the preview explicitly showed no mapping', async () => {
    const preview = await service.preview(['e-sam']);
    expect(preview.users[0]?.mapping_revision).toBeNull();
    approveMapping('e-sam', 'new.alias');
    await expect(service.migrateUsers(['e-sam'], {}, { 'e-sam': null })).rejects.toThrow(
      'after preview',
    );
  });
  it('revalidates mapped source names, target IDs, and protection before mutations', async () => {
    const mapping = approveMapping('e-sam', 'river', 'j-river');
    const before = structuredClone(servers.played['j-river']);
    servers.users.emby[2]!.Name = 'renamed-source';
    expect((await finish(await service.migrateUsers(['e-sam']))).results[0]?.error).toContain(
      'Emby account was renamed',
    );
    servers.users.emby[2]!.Name = mapping.source_username;
    servers.users.jellyfin[1]!.Policy!.IsAdministrator = true;
    expect((await finish(await service.migrateUsers(['e-sam']))).results[0]?.error).toContain(
      'permissions changed',
    );
    servers.users.jellyfin[1]!.Policy!.IsAdministrator = false;
    servers.users.jellyfin[1]!.Name = 'renamed-target';
    expect((await finish(await service.migrateUsers(['e-sam']))).results[0]?.error).toContain(
      'removed or renamed',
    );
    expect(servers.played['j-river']).toEqual(before);
  });
  it('does not claim a new mapped name that appeared after approval', async () => {
    approveMapping('e-sam', 'reserved.alias');
    servers.users.jellyfin.push({
      Id: 'external-account',
      Name: 'reserved.alias',
      Policy: { IsAdministrator: false, IsDisabled: false },
    });
    const before = structuredClone(servers.users.jellyfin);
    const job = await finish(await service.migrateUsers(['e-sam']));
    expect(job.status).toBe('failed');
    expect(job.results[0]?.error).toContain('now exists');
    expect(servers.users.jellyfin).toEqual(before);
  });
  it('honors verified mappings during subscription provisioning and later lifecycle actions', async () => {
    const bot = new FakeBot();
    bot.username = 'different.discord';
    service.bot = bot;
    approveMapping('e-sam', 'river', 'j-river', '123456789');
    await service.setMembershipAccess({
      discord_user_id: '123456789',
      access_mode: 'subscription',
      tier_id: 'sloop',
      provision_jellyfin: true,
    });
    await service.recordSubscription({
      id: 'mapped-subscribe',
      action: 'subscribe',
      discord_user_id: '123456789',
      source: 'mee6_message',
    });
    expect((await service.applySubscription('mapped-subscribe')).status).toBe('applied');
    expect(store.link('123456789')?.remote_id).toBe('j-river');
    expect(bot.delivered).toEqual([]);
    await service.recordSubscription({
      id: 'mapped-expire',
      action: 'expire',
      discord_user_id: '123456789',
      source: 'mee6_message',
    });
    await service.applySubscription('mapped-expire');
    expect(servers.users.jellyfin[1]!.Policy?.IsDisabled).toBe(true);
    await service.recordSubscription({
      id: 'mapped-renew',
      action: 'subscribe',
      discord_user_id: '123456789',
      source: 'mee6_message',
    });
    await service.applySubscription('mapped-renew');
    expect(servers.users.jellyfin[1]!.Policy?.IsDisabled).toBe(false);
  });
  it('protects disabled accounts in ordinary preview and migration', async () => {
    servers.users.jellyfin[1]!.Policy!.IsDisabled = true;
    await expect(service.preview(['e-river'])).rejects.toThrow('disabled');
    const before = structuredClone(servers.users.jellyfin[1]);
    const job = await finish(await service.migrateUsers(['e-river']));
    expect(job.status).toBe('failed');
    expect(job.results[0]?.error).toContain('disabled');
    expect(servers.users.jellyfin[1]).toEqual(before);
  });
  it('projects preview issues to safe summaries instead of exposing upstream plugin data', async () => {
    service.clientFactory = (...args) => {
      const client = servers.factory(...args);
      if (args[2] === 'emby') {
        const original = client.migrationItems!.bind(client);
        client.migrationItems = async (...parameters) =>
          (await original(...parameters)).map((item) => ({
            ...item,
            private_plugin_token: 'private-library-token',
          }));
      }
      return client;
    };
    savedPreview();
    const preview = await service.preview(['e-alex'], { use_snapshots: true });
    expect(JSON.stringify(preview)).not.toContain('private-library-token');
    expect(preview.users[0]?.unmatched).toEqual([]);
    expect(preview.users[0]?.stats).toBeNull();
    const job = await finish(
      await service.migrateUsers(
        ['e-alex'],
        {},
        undefined,
        'complete',
        preview.source_snapshot_ids,
      ),
    );
    expect(job.results[0]?.unmatched_items?.[0]).toEqual({
      id: 'missing',
      name: 'An unmatched library item',
      type: 'Movie',
      provider_ids: { Tmdb: '999999999' },
    });
    expect(JSON.stringify(job)).not.toContain('private-library-token');
  });
  it('prevents an unmapped source or fresh create from claiming a reserved destination ID or name', async () => {
    approveMapping('e-sam', 'river', 'j-river');
    const before = structuredClone(servers.played['j-river']);
    await expect(service.preview(['e-river'])).rejects.toThrow('reserved');
    await expect(service.createAccount('river')).rejects.toThrow('reserved');
    const first = await finish(await service.migrateUsers(['e-river']));
    expect(first.status).toBe('failed');
    expect(first.results[0]?.error).toContain('reserved');
    // Renaming the upstream account cannot escape its stable-ID reservation.
    servers.users.jellyfin[1]!.Name = 'renamed';
    servers.users.emby[1]!.Name = 'renamed';
    const renamed = await finish(await service.migrateUsers(['e-river']));
    expect(renamed.status).toBe('failed');
    expect(renamed.results[0]?.error).toContain('reserved');
    expect(servers.played['j-river']).toEqual(before);
  });
  it('reserves a mapped new alias before its Jellyfin account is created', async () => {
    approveMapping('e-sam', 'reserved.new');
    servers.users.emby[1]!.Name = 'reserved.new';
    await expect(service.createAccount('reserved.new')).rejects.toThrow('reserved');
    const job = await finish(await service.migrateUsers(['e-river']));
    expect(job.status).toBe('failed');
    expect(job.results[0]?.error).toContain('reserved');
    expect(servers.users.jellyfin.some((user) => user.Name === 'reserved.new')).toBe(false);
  });
  it('rechecks destination ownership after asynchronous item reads before writing state', async () => {
    const before = structuredClone(servers.played['j-river']);
    let changed = false;
    service.clientFactory = (...args) => {
      const client = servers.factory(...args);
      if (args[2] === 'jellyfin') {
        const original = client.destinationItems!.bind(client);
        client.destinationItems = async (...parameters) => {
          const data = await original(...parameters);
          if (!changed) {
            changed = true;
            approveMapping('e-sam', 'river', 'j-river');
          }
          return data;
        };
      }
      return client;
    };
    const job = await finish(await service.migrateUsers(['e-river']));
    expect(job.status).toBe('failed');
    expect(job.results[0]?.error).toContain('reserved');
    expect(servers.played['j-river']).toEqual(before);
  });
  it('preserves generated credentials if the mapping changes during the final Discord membership check', async () => {
    const bot = new FakeBot();
    service.bot = bot;
    approveMapping('e-sam', 'mapped.alias', null, '123456789');
    let validations = 0;
    bot.validateRecipient = async () => {
      if (++validations === 2) {
        const mapping = service.mappings.getForSource('e-sam', store.settings())!;
        service.mappings.save({ ...mapping, discord_username: bot.username }, store.settings());
      }
    };
    const job = await finish(await service.migrateUsers(['e-sam'], { 'e-sam': '123456789' }));
    expect(job.status).toBe('partial');
    expect(job.results[0]?.discord_delivery).toBe('failed');
    expect(bot.delivered).toEqual([]);
    expect(store.takeCredentials(job.id)[0]?.username).toBe('mapped.alias');
  });
  it('recovers a mapped account after Emby is replaced and requires a fresh review for history', async () => {
    approveMapping('e-sam', 'recover.alias');
    let first = true;
    let replaceEmby = false;
    const sourceReads = vi.fn();
    service.clientFactory = (...args) => {
      const client = servers.factory(...args);
      if (args[2] === 'jellyfin') {
        const original = client.createUser.bind(client);
        client.createUser = async (...parameters) => {
          const created = await original(...parameters);
          if (first) {
            first = false;
            throw new MediaError('Creation response timed out.');
          }
          return created;
        };
      } else if (replaceEmby) {
        client.systemInfo = async () => ({ Id: 'replacement', Version: '4.10.2.0' });
        const migrationState = client.migrationState!.bind(client);
        client.migrationState = async (...params) => {
          sourceReads();
          return migrationState(...params);
        };
      }
      return client;
    };
    expect((await finish(await service.migrateUsers(['e-sam']))).status).toBe('failed');
    expect(store.account('recover.alias')?.status).toBe('uncertain');
    const savedPassword = store.accountPassword(store.account('recover.alias')!);
    store.saveSettings({ ...store.settings(), password_length: 64 });
    const target = servers.users.jellyfin.find((user) => user.Name === 'recover.alias')!;
    const info = await service.recoveryInfo('recover.alias');
    expect(info.eligible).toBe(true);
    const targetHistory = structuredClone(servers.userData[target.Id]);
    replaceEmby = true;
    const recovered = await finish(await service.recoverAccount('recover.alias', target.Id));
    expect(recovered.status).toBe('completed');
    expect(sourceReads).not.toHaveBeenCalled();
    expect(servers.userData[target.Id]).toEqual(targetHistory);
    expect(service.mappings.getForSource('e-sam', store.settings())?.target_user_id).toBe(
      target.Id,
    );
    expect(servers.users.jellyfin.filter((user) => user.Name === 'recover.alias')).toHaveLength(1);
    const credentials = store.takeCredentials(recovered.id);
    expect(credentials).toHaveLength(1);
    expect(credentials[0]?.password).toBe(savedPassword);
  });
  it('retains printable existing target names through explicit ID mappings', async () => {
    servers.users.jellyfin[1]!.Name = 'Existing / Family Account';
    approveMapping('e-sam', 'Existing / Family Account', 'j-river');
    const before = structuredClone(servers.users.jellyfin[1]);
    const job = await finish(await service.migrateUsers(['e-sam']));
    expect(job.status).toBe('completed');
    expect(job.results[0]?.username).toBe('Existing / Family Account');
    expect(servers.users.jellyfin[1]).toEqual(before);
    expect(store.takeCredentials(job.id)).toEqual([]);
  });
});

describe('password and template validation', () => {
  it('generates readable 12-character cryptographic passwords containing letters and digits', () => {
    const values = new Set(Array.from({ length: 100 }, generatePassword));
    expect(values.size).toBe(100);
    for (const value of values) {
      expect(value).toHaveLength(12);
      expect(value).toMatch(/[A-Z]/);
      expect(value).toMatch(/[a-z]/);
      expect(value).toMatch(/[0-9]/);
      expect(value).toMatch(/^[A-Za-z0-9]+$/);
      expect(value).not.toMatch(/[0Oo1IilL]/);
    }
  });
  it('rejects disabled, administrator and empty templates while preserving lockout settings', () => {
    for (const Policy of [{}, { IsAdministrator: true }, { IsDisabled: true }])
      expect(() => templatePolicy({ Policy })).toThrow(ServiceError);
    const Policy = {
      IsAdministrator: false,
      LoginAttemptsBeforeLockout: 3,
      InvalidLoginAttemptCount: 9,
      FailedLoginAttempts: 9,
    };
    expect(templatePolicy({ Policy })).toEqual({
      IsAdministrator: false,
      LoginAttemptsBeforeLockout: 3,
    });
    expect(Policy.InvalidLoginAttemptCount).toBe(9);
  });
  it.each(['', ' leading', 'trailing ', 'a/b', 'a\\b', '<name>', 'a\n', 'x'.repeat(65)])(
    'rejects an invalid username: %j',
    (username) => {
      expect(() => validateUsername(username)).toThrow(ServiceError);
    },
  );
});
