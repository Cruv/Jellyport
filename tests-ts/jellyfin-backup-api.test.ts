import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { JELLYFIN_BACKUP_ANSWER_MS, MediaClient, type FetchTransport } from '../server/media.js';
import { MediaError } from '../server/errors.js';
import {
  parseJellyfinBackupManifest,
  parseJellyfinBackups,
  validJellyfinBackupName,
} from '../server/jellyfin-backup-api.js';

const privatePath = '/synthetic-private-server/data/backups/jellyfin-backup-20261018021530.zip';
const nativeManifest = () => ({
  ServerVersion: '12.2.0.0',
  BackupEngineVersion: '0.2.0',
  DateCreated: '2026-10-18T02:15:30.1234567+00:00',
  Path: privatePath,
  Options: { Database: true, Metadata: false, Trickplay: false, Subtitles: false },
  UnrelatedPrivateData: 'synthetic-private-value',
});
const projected = {
  name: 'jellyfin-backup-20261018021530.zip',
  created_at: '2026-10-18T02:15:30.123Z',
  server_version: '12.2.0.0',
  backup_engine_version: '0.2.0',
  database: true,
  metadata: false,
  trickplay: false,
  subtitles: false,
};
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
const clients: MediaClient[] = [];
function client(transport: FetchTransport, options: { timeoutMs?: number } = {}) {
  const value = new MediaClient(
    'https://jellyfin.test/base/',
    'synthetic-private-key',
    'jellyfin',
    {
      transport,
      ...options,
    },
  );
  clients.push(value);
  return value;
}
afterEach(async () => {
  await Promise.all(clients.splice(0).map((value) => value.close()));
  vi.useRealTimers();
});

describe('native Jellyfin backup API', () => {
  it('uses the saved token and returns only bounded safe manifest data', async () => {
    const transport = vi.fn(async (address: string, init: RequestInit) => {
      expect(address).toBe('https://jellyfin.test/base/Backup');
      expect(init.method).toBe('GET');
      expect(init.redirect).toBe('manual');
      expect(init.headers).toMatchObject({
        Authorization: expect.stringContaining('Token="synthetic-private-key"'),
      });
      expect(address).not.toContain('synthetic-private-key');
      return json([nativeManifest()]);
    });
    const result = await client(transport).jellyfinBackups();
    expect(result).toEqual([projected]);
    expect(JSON.stringify(result)).not.toContain('synthetic-private');
    expect(JSON.stringify(result)).not.toContain(privatePath);
    expect(transport).toHaveBeenCalledOnce();
  });

  it.each([
    privatePath,
    'C:\\synthetic-private-server\\backups\\jellyfin-backup-20261018021530.zip',
    'jellyfin-backup-20261018021530.zip',
  ])('projects a canonical basename without retaining native path %s', (path) => {
    expect(parseJellyfinBackupManifest({ ...nativeManifest(), Path: path })).toEqual(projected);
  });

  it('normalizes an explicit native time offset and accepts non-minimal existing backups', () => {
    expect(
      parseJellyfinBackupManifest({
        ...nativeManifest(),
        DateCreated: '2026-10-17T22:15:30.1234567-04:00',
        Options: { Database: true, Metadata: true, Trickplay: true, Subtitles: true },
      }),
    ).toEqual({ ...projected, metadata: true, trickplay: true, subtitles: true });
  });

  it('selects importable archives from a native list containing other valid backups', async () => {
    const database = nativeManifest();
    const inventory = [
      { ...database, Path: '/synthetic-private/copied-backup.zip' },
      database,
      {
        ...database,
        Path: '/synthetic-private/jellyfin-backup-20261019021530.zip',
        Options: { ...database.Options, Database: false, Metadata: true },
      },
    ];
    const transport = vi.fn(async () => json(inventory));
    const media = client(transport);
    await expect(media.jellyfinBackups('catalog-import')).resolves.toEqual([projected]);
    await expect(media.jellyfinBackups()).rejects.toThrow('invalid backup information');
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it.each([
    [undefined, undefined],
    [99, 'malformed\nlabel'],
  ])(
    'keeps completed archive evidence when release labels are missing or unusable (%j, %j)',
    async (server, engine) => {
      const body = { ...nativeManifest(), ServerVersion: server, BackupEngineVersion: engine };
      const { server_version: _server, backup_engine_version: _engine, ...selected } = projected;
      expect(parseJellyfinBackups([body])).toEqual([selected]);
      await expect(client(async () => json(body)).createJellyfinBackup()).resolves.toEqual(
        selected,
      );
    },
  );

  it('creates exactly one database-only backup with fixed supported options', async () => {
    const transport = vi.fn(async (address: string, init: RequestInit) => {
      expect(address).toBe('https://jellyfin.test/base/Backup/Create');
      expect(init.method).toBe('POST');
      expect(init.redirect).toBe('manual');
      expect(JSON.parse(String(init.body))).toEqual({
        Database: true,
        Metadata: false,
        Trickplay: false,
        Subtitles: false,
      });
      expect(init.headers).toMatchObject({
        'Content-Type': 'application/json',
        Authorization: expect.stringContaining('Token="synthetic-private-key"'),
      });
      return json(nativeManifest());
    });
    await expect(client(transport).createJellyfinBackup()).resolves.toEqual(projected);
    expect(transport).toHaveBeenCalledOnce();
  });

  it.each(['Metadata', 'Trickplay', 'Subtitles'] as const)(
    'does not report database-only creation when Jellyfin confirms %s data',
    async (option) => {
      const transport = vi.fn(async () => {
        const manifest = nativeManifest();
        manifest.Options[option] = true;
        return json(manifest);
      });
      await expect(client(transport).createJellyfinBackup()).rejects.toThrow(
        'did not confirm a database-only backup',
      );
      expect(transport).toHaveBeenCalledOnce();
    },
  );

  it.each([301, 302, 307, 308, 403, 429, 500, 503])(
    'never retries or follows a backup creation HTTP %s response',
    async (status) => {
      const transport = vi.fn(
        async () =>
          new Response('synthetic-private-response', {
            status,
            headers: { Location: 'https://private-other-host.test', 'Retry-After': '0' },
          }),
      );
      await expect(client(transport).createJellyfinBackup()).rejects.toThrow(
        `Jellyfin rejected the request (HTTP ${status}).`,
      );
      expect(transport).toHaveBeenCalledOnce();
    },
  );

  it('keeps a timed-out backup mutation uncertain without automatically retrying', async () => {
    vi.useFakeTimers();
    const transport = vi.fn(() => new Promise<Response>(() => {}));
    const pending = client(transport, { timeoutMs: 30_000 }).createJellyfinBackup();
    const result = expect(pending).rejects.toThrow(
      'Jellyfin request timed out. The operation may have been applied; check before retrying.',
    );
    let ended = false;
    void pending.catch(() => (ended = true));
    // The limit of every other request does not end this one.
    await vi.advanceTimersByTimeAsync(JELLYFIN_BACKUP_ANSWER_MS - 1);
    expect(ended).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await result;
    expect(transport).toHaveBeenCalledOnce();
  });

  it('gives no other request the longer limit', async () => {
    vi.useFakeTimers();
    const transport = vi.fn(() => new Promise<Response>(() => {}));
    const result = expect(
      client(transport, { timeoutMs: 30_000 }).jellyfinBackups(),
    ).rejects.toThrow('Jellyfin request timed out.');
    await vi.advanceTimersByTimeAsync(30_000);
    await result;
  });

  describe('over a real connection', () => {
    let server: Server | undefined;
    afterEach(async () => {
      server?.closeAllConnections();
      await new Promise((resolve) => (server ? server.close(resolve) : resolve(null)));
      server = undefined;
    });
    async function listen(answer: RequestListener, options: { maxResponseBytes?: number } = {}) {
      server = createServer(answer);
      await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as AddressInfo;
      const value = new MediaClient(
        `http://127.0.0.1:${port}/base`,
        'synthetic-private-key',
        'jellyfin',
        options,
      );
      clients.push(value);
      return value;
    }
    it('sends the request and reads the answer', async () => {
      const seen: unknown[] = [];
      const jellyfin = await listen((request, response) => {
        let body = '';
        request.on('data', (part: Buffer) => (body += part.toString()));
        request.on('end', () => {
          seen.push(
            request.method,
            request.url,
            request.headers['content-type'],
            String(request.headers.authorization).includes('Token="synthetic-private-key"'),
            JSON.parse(body),
          );
          response.setHeader('Content-Type', 'application/json');
          response.end(JSON.stringify(nativeManifest()));
        });
      });
      expect(await jellyfin.createJellyfinBackup()).toEqual(projected);
      expect(seen).toEqual([
        'POST',
        '/base/Backup/Create',
        'application/json',
        true,
        { Database: true, Metadata: false, Trickplay: false, Subtitles: false },
      ]);
    });
    it('keeps a refusal, a redirect and a lost connection apart', async () => {
      let requests = 0;
      const jellyfin = await listen((request, response) => {
        requests++;
        if (requests === 1) response.writeHead(403).end();
        else if (requests === 2) response.writeHead(302, { Location: '/elsewhere' }).end();
        else request.socket.destroy();
      });
      await expect(jellyfin.createJellyfinBackup()).rejects.toMatchObject({ statusCode: 403 });
      await expect(jellyfin.createJellyfinBackup()).rejects.toThrow('HTTP 302');
      await expect(jellyfin.createJellyfinBackup()).rejects.toThrow(
        'The operation may have been applied; check before retrying.',
      );
      expect(requests).toBe(3);
    });
    it('does not go through `fetch`, which gives up after five minutes', async () => {
      vi.stubGlobal('fetch', () => {
        throw new Error('The request for a backup used fetch.');
      });
      try {
        const jellyfin = await listen((_request, response) => {
          response.setHeader('Content-Type', 'application/json');
          response.end(JSON.stringify(nativeManifest()));
        });
        expect(await jellyfin.createJellyfinBackup()).toEqual(projected);
        // The other requests do, so the stand-in is in use.
        await expect(jellyfin.jellyfinBackups()).rejects.toThrow('Unable to connect to Jellyfin.');
      } finally {
        vi.unstubAllGlobals();
      }
    });
    it('does not follow a redirect, and sends its target nothing', async () => {
      const reached: unknown[] = [];
      const target = createServer((request, response) => {
        reached.push(request.headers);
        response.setHeader('Content-Type', 'application/json');
        response.end(JSON.stringify(nativeManifest()));
      });
      target.on('connection', () => reached.push('connection'));
      await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
      try {
        const { port } = target.address() as AddressInfo;
        const paths: unknown[] = [];
        const jellyfin = await listen((request, response) => {
          paths.push(request.url);
          response.writeHead(302, { Location: `http://127.0.0.1:${port}/Backup/Create` }).end();
        });
        await expect(jellyfin.createJellyfinBackup()).rejects.toMatchObject({ statusCode: 302 });
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(paths).toEqual(['/base/Backup/Create']);
        expect(reached).toEqual([]);
      } finally {
        target.closeAllConnections();
        await new Promise((resolve) => target.close(resolve));
      }
    });
    it.each(['a stated length', 'no stated length'])(
      'refuses an answer over the size limit like any other request (%s)',
      async (length) => {
        const maxResponseBytes = 2048;
        const large = JSON.stringify({
          ...nativeManifest(),
          Padding: 'x'.repeat(maxResponseBytes),
        });
        let closed = 0;
        const jellyfin = await listen(
          (request, response) => {
            response.on('close', () => closed++);
            response.setHeader('Content-Type', 'application/json');
            // Neither answer is ever finished: only the client can end it.
            if (length === 'a stated length')
              response.setHeader('Content-Length', Buffer.byteLength(large) + 1);
            response.write(large);
          },
          { maxResponseBytes },
        );
        const refused = 'Jellyfin API response exceeds the supported size.';
        await expect(jellyfin.jellyfinBackups()).rejects.toThrow(refused);
        await expect(jellyfin.createJellyfinBackup()).rejects.toThrow(refused);
        // The rest of the answer is not waited for.
        await vi.waitFor(() => expect(closed).toBe(2));
      },
    );
    it('ends the request when the app stops', async () => {
      let closed = false;
      const arrived = new Promise<void>((resolve) => {
        void listen((request) => {
          request.socket.on('close', () => (closed = true));
          resolve();
        }).then((jellyfin) => {
          void jellyfin.createJellyfinBackup().catch(() => {});
          void arrived.then(() => jellyfin.close());
        });
      });
      await arrived;
      await vi.waitFor(() => expect(closed).toBe(true));
    });
  });

  it('sanitizes transport exceptions without leaking token, path or response data', async () => {
    const transport = vi.fn(async () => {
      throw new Error(`synthetic-private-key ${privatePath} synthetic-private-response`);
    });
    await expect(client(transport).createJellyfinBackup()).rejects.toThrow(
      'Unable to connect to Jellyfin. The operation may have been applied; check before retrying.',
    );
    expect(transport).toHaveBeenCalledOnce();
  });

  it.each(['jellyfinBackups', 'jellyfinBackupTasks'] as const)(
    'does not retry the %s observation after a transient API failure',
    async (method) => {
      const transport = vi.fn(async () => json('synthetic-private-response', 503));
      await expect(client(transport)[method]()).rejects.toThrow('HTTP 503');
      expect(transport).toHaveBeenCalledOnce();
    },
  );

  it('reads only task keys and states without retaining task details', async () => {
    const transport = vi.fn(async (address: string, init: RequestInit) => {
      expect(address).toBe('https://jellyfin.test/base/ScheduledTasks');
      expect(init.method).toBe('GET');
      return json(
        ['Idle', 'Running', 'Cancelling'].map((State) => ({
          Key: `RefreshLibrary${State}`,
          State,
          Name: 'synthetic-private-name',
          Description: privatePath,
          LastExecutionResult: { ErrorMessage: 'synthetic-private-response' },
        })),
      );
    });
    const result = await client(transport).jellyfinBackupTasks();
    expect(result).toEqual([
      { key: 'RefreshLibraryIdle', state: 'Idle' },
      { key: 'RefreshLibraryRunning', state: 'Running' },
      { key: 'RefreshLibraryCancelling', state: 'Cancelling' },
    ]);
    expect(JSON.stringify(result)).not.toContain('synthetic-private');
  });

  it.each(['jellyfinBackups', 'createJellyfinBackup', 'jellyfinBackupTasks'] as const)(
    'rejects %s for Emby without any request',
    async (method) => {
      const transport = vi.fn(async () => json(nativeManifest()));
      const emby = new MediaClient('http://emby.test', 'synthetic-private-key', 'emby', {
        transport,
      });
      clients.push(emby);
      await expect(emby[method]()).rejects.toThrow('requires Jellyfin');
      expect(transport).not.toHaveBeenCalled();
    },
  );
});

describe('strict native backup observation validation', () => {
  it.each([
    null,
    [],
    {},
    { ...nativeManifest(), Path: `${privatePath}\nprivate` },
    { ...nativeManifest(), Path: '/private/not-a-backup.zip' },
    { ...nativeManifest(), Path: '/private/jellyfin-backup-20260230021530.zip' },
    { ...nativeManifest(), Path: '/private/jellyfin-backup-20261018241530.zip' },
    { ...nativeManifest(), Path: `${'a'.repeat(4096)}/${projected.name}` },
    { ...nativeManifest(), Options: null },
    { ...nativeManifest(), Options: { ...nativeManifest().Options, Database: false } },
    { ...nativeManifest(), Options: { ...nativeManifest().Options, Metadata: 'false' } },
    { ...nativeManifest(), Options: { Database: true } },
    { ...nativeManifest(), DateCreated: 'private-invalid-time' },
    { ...nativeManifest(), DateCreated: '2026-02-30T02:15:30Z' },
    { ...nativeManifest(), DateCreated: '2026-10-18T24:15:30Z' },
    { ...nativeManifest(), DateCreated: '2026-10-18T02:15:30+14:01' },
    { ...nativeManifest(), DateCreated: '2026-10-18T02:15:30' },
    { ...nativeManifest(), DateCreated: '2026-10-18T02:15:30.12345678Z' },
    { ...nativeManifest(), DateCreated: '2026-10-18T02:15:30Z\n' },
  ])('rejects invalid or unsupported manifests with a fixed safe error', (value) => {
    expect(() => parseJellyfinBackupManifest(value)).toThrow(
      'Jellyfin returned invalid backup information.',
    );
  });

  it('rejects duplicate names and overlarge manifest lists before adoption', () => {
    expect(() => parseJellyfinBackups([nativeManifest(), nativeManifest()])).toThrow(MediaError);
    expect(() => parseJellyfinBackups(Array(10_001).fill(nativeManifest()))).toThrow(MediaError);
  });

  it('rejects malformed rows and conflicting archive names during manual selection too', () => {
    const database = nativeManifest();
    const duplicate = { ...database, Options: { ...database.Options, Database: false } };
    expect(() => parseJellyfinBackups([database, duplicate], 'catalog-import')).toThrow(MediaError);
    expect(() => parseJellyfinBackups([database, null], 'catalog-import')).toThrow(MediaError);
  });

  it('accepts exactly ten thousand distinct bounded manifest observations', () => {
    const values = Array.from({ length: 10_000 }, (_, index) => {
      const date = new Date(Date.UTC(2026, 9, 18, 0, 0, index));
      const timestamp = date.toISOString().slice(0, 19).replace(/[-:T]/g, '');
      return {
        ...nativeManifest(),
        Path: `/synthetic-private-server/jellyfin-backup-${timestamp}.zip`,
        DateCreated: date.toISOString(),
      };
    });
    expect(parseJellyfinBackups(values)).toHaveLength(10_000);
  });

  it.each([null, {}, [null], [nativeManifest(), null]])(
    'rejects malformed backup lists from the actual client',
    async (value) => {
      await expect(client(async () => json(value)).jellyfinBackups()).rejects.toThrow(
        'Jellyfin returned invalid backup information.',
      );
    },
  );

  it.each([
    null,
    {},
    [null],
    [{ Key: 'RefreshLibrary', State: 'Unknown' }],
    [{ Key: 'private/path', State: 'Idle' }],
    [{ Key: 'RefreshLibrary\n', State: 'Idle' }],
    [{ Key: 'a'.repeat(129), State: 'Idle' }],
    Array(10_001).fill({ Key: 'RefreshLibrary', State: 'Idle' }),
  ])('rejects malformed or overlarge task lists', async (value) => {
    await expect(client(async () => json(value)).jellyfinBackupTasks()).rejects.toThrow(
      'Jellyfin returned invalid backup information.',
    );
  });

  it('requires a canonical valid archive name rather than accepting paths in the public name', () => {
    expect(validJellyfinBackupName(projected.name)).toBe(true);
    expect(validJellyfinBackupName('jellyfin-backup-20240229000000.zip')).toBe(true);
    expect(validJellyfinBackupName('jellyfin-backup-20230229000000.zip')).toBe(false);
    expect(validJellyfinBackupName(privatePath)).toBe(false);
    expect(validJellyfinBackupName('../' + projected.name)).toBe(false);
    expect(validJellyfinBackupName(projected.name + '\n')).toBe(false);
    expect(validJellyfinBackupName(undefined)).toBe(false);
  });
});
