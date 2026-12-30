// Both nightly classes together, on one shared folder and one lock, as the app runs them (decision I),
// and what an observe-only start leaves alone (decision J).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';
import type { FileId } from '../server/contracts.js';
import { ImportCoordinator } from '../server/daily-import-schedule.js';
import {
  backupStatus,
  DestinationCatalogs,
  filesReady,
  JELLYFIN_BACKUP_WAIT_MS,
  type JellyfinBackupState,
} from '../server/destination-catalogs.js';
import {
  destinationCatalogPrefix,
  type DestinationCatalogRequest,
  type DestinationCatalogResult,
} from '../server/destination-catalog-files.js';
import { MediaError } from '../server/errors.js';
import type { JellyfinBackupManifest, JellyfinBackupTask } from '../server/jellyfin-backup-api.js';
import {
  BACKUP_CLEANUP_DEADLINE,
  backupCleanupPrefix,
  processJellyfinBackupCleanupRequest,
  type BackupCleanupRequest,
  type OwnedJellyfinBackup,
} from '../server/jellyfin-backup-retention.js';
import {
  JELLYFIN_BACKUP_ANSWER_MS,
  MediaClient,
  type FetchTransport,
  type MediaAPI,
} from '../server/media.js';
import {
  encryptDatabase,
  readEnvelope,
  snapshotKey,
  writeEnvelope,
  type CaptureRequest,
  type CaptureResult,
} from '../server/snapshot-files.js';
import { SourceSnapshots, type EmbyHistoryState } from '../server/source-snapshots.js';
import type { ServerId } from '../server/http/answers.js';
import { memoryState, nightlyInputs, nightlyWorld } from './fixtures/nightly.js';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const embyId = 'fixture-emby-server';
const jellyfinId = 'a'.repeat(32);
const user = '0123456789ab4cde81230123456789ab';
const jellyfinUrl = 'http://jellyfin.test:8096/';
const evening = Date.parse('2026-10-17T20:00:00.000Z');
/** 03:00 and 05:00 of the night after `evening`, the times of decision I. */
const jellyfinTime = Date.parse('2026-10-18T03:00:00.000Z');
const embyTime = Date.parse('2026-10-18T05:00:00.000Z');

const manifest = (time = Date.now()): JellyfinBackupManifest => ({
  name: `jellyfin-backup-${new Date(time).toISOString().slice(0, 19).replace(/[-:T]/g, '')}.zip`,
  created_at: new Date(time).toISOString(),
  server_version: '12.2.0.0',
  backup_engine_version: '0.2.0',
  database: true,
  metadata: false,
  trickplay: false,
  subtitles: false,
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
const stops: Array<() => Promise<void>> = [];
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(evening);
  vi.stubEnv('TZ', 'Etc/UTC');
  vi.stubEnv('JELLYPORT_JELLYFIN_CATALOG_MODE', undefined);
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const stop of stops.splice(0)) await stop();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

type Helper = 'current' | 'old' | 'away';
type Folder = 'present' | 'missing' | 'unusable';
interface Options {
  observe_only?: boolean;
  helper?: Helper;
  folder?: Folder;
  /** Leaves the real timers of the two classes running. */
  timers?: boolean;
  /** Uses the real client for Jellyfin, on this transport. */
  transport?: FetchTransport;
}
async function world(options: Options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'jellyport-synthetic-nightly-'));
  const shared = join(root, 'shared');
  const folder = options.folder ?? 'present';
  if (folder === 'unusable') await writeFile(shared, 'not a folder');
  vi.stubEnv('JELLYPORT_SNAPSHOT_DIR', folder === 'missing' ? undefined : shared);

  /** Every backup in Jellyfin's list. A request adds one, as the real server does. */
  const listed: JellyfinBackupManifest[] = [];
  const made = vi.fn<() => Promise<JellyfinBackupManifest>>(async () => {
    const backup = manifest();
    listed.push(backup);
    return backup;
  });
  const jellyfinClient = {
    systemInfo: vi.fn<MediaAPI['systemInfo']>(async () => ({ Id: jellyfinId, Version: '12.2.0' })),
    jellyfinBackups: vi.fn(async () => [...listed]),
    jellyfinBackupTasks: vi.fn(async (): Promise<JellyfinBackupTask[]> => [
      { key: 'RefreshLibrary', state: 'Idle' },
    ]),
    createJellyfinBackup: made,
    close: vi.fn(async () => {}),
  };
  const embyClient = {
    systemInfo: vi.fn<MediaAPI['systemInfo']>(async () => ({ Id: embyId, Version: '4.10.1.0' })),
    users: vi.fn(async () => [{ Id: user, Name: 'fixture-user' }]),
    close: vi.fn(async () => {}),
  };
  const clientFactory = (url: string, key: string, kind?: string) =>
    kind !== 'emby' && options.transport
      ? new MediaClient(url, key, 'jellyfin', { transport: options.transport })
      : ((kind === 'emby' ? embyClient : jellyfinClient) as unknown as MediaAPI);

  const embyWorld = nightlyWorld<'emby'>(
    { url: 'http://emby.test:8096', key: 'synthetic-emby-key', server_id: embyId },
    { at: { hour: 5, minute: 0 }, observe_only: options.observe_only },
  );
  const jellyfinWorld = nightlyWorld<'jellyfin'>(
    { url: jellyfinUrl, key: 'synthetic-jellyfin-key', server_id: jellyfinId },
    { at: { hour: 3, minute: 0 }, observe_only: options.observe_only },
  );
  const embyState = memoryState<EmbyHistoryState>();
  const jellyfinState = memoryState<JellyfinBackupState>();
  let imports!: ImportCoordinator;
  let emby!: SourceSnapshots;
  let jellyfin!: DestinationCatalogs;
  let helper: Helper = options.helper ?? 'current';
  let key: Buffer | undefined;

  async function heartbeat() {
    if (folder !== 'present') return;
    key ??= await snapshotKey(shared, true);
    if (helper === 'away') return rm(join(shared, 'helper.status'), { force: true });
    await writeEnvelope(
      join(shared, 'helper.status'),
      {
        version: 1,
        updated_at: new Date().toISOString(),
        capture_method: 'plugin_backup',
        jellyfin_catalog_enabled: true,
        ...(helper === 'current'
          ? { jellyfin_backup_selection_enabled: true, jellyfin_backup_cleanup_enabled: true }
          : {}),
      },
      key,
    );
  }
  const stopTimer = (value: unknown) =>
    clearInterval((value as { timer?: ReturnType<typeof setInterval> }).timer);
  async function start() {
    imports = new ImportCoordinator();
    emby = new SourceSnapshots(nightlyInputs(embyWorld, embyState), { clientFactory, imports });
    jellyfin = new DestinationCatalogs(nightlyInputs(jellyfinWorld, jellyfinState), {
      clientFactory,
      imports,
    });
    await heartbeat();
    await emby.start();
    if (!options.timers) stopTimer(emby);
    await jellyfin.start();
    if (!options.timers) stopTimer(jellyfin);
  }
  async function stop() {
    await emby.stop();
    await jellyfin.stop();
  }
  const tickOf = async (value: unknown) => (value as { tick(): Promise<void> }).tick();
  /** One look of each class, Jellyfin first. */
  async function tick() {
    await heartbeat();
    await tickOf(jellyfin);
    await tickOf(emby);
  }
  async function at(time: number) {
    vi.setSystemTime(time);
    await tick();
  }
  /** Lets the answer to a request for a backup arrive. */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
  const names = async () => (folder === 'present' ? (await readdir(shared)).sort() : []);
  async function requests() {
    const found = (await names()).filter((name) => name.endsWith('.request'));
    // A leftover of another program is not a request of ours.
    const read = async <T>(names: string[]) =>
      (
        await Promise.all(
          names.map((name) => readEnvelope<T>(join(shared, name), key!).catch(() => null)),
        )
      ).filter((value) => value !== null);
    const [emby, jellyfin, cleanup] = [
      found.filter((name) => /^[a-f0-9-]{36}\.request$/.test(name)),
      found.filter((name) => /^jellyfin-[a-f0-9-]{36}\.request$/.test(name)),
      found.filter((name) => name.startsWith('jellyfin-cleanup-')),
    ];
    return {
      emby: await read<CaptureRequest>(emby!),
      jellyfin: await read<DestinationCatalogRequest>(jellyfin!),
      cleanup: await read<BackupCleanupRequest>(cleanup!),
    };
  }
  async function encrypted(id: string, target: string) {
    const plaintext = `synthetic-database-${id}`;
    const raw = join(root, `${id}.raw`);
    await writeFile(raw, plaintext);
    await encryptDatabase(raw, target, key!, id);
    await rm(raw);
    return Buffer.byteLength(plaintext);
  }
  /** What the helper does with a request for the Emby file. */
  async function finishEmby(override: Partial<CaptureResult> = {}) {
    const [request] = (await requests()).emby;
    const now = new Date().toISOString();
    const result: CaptureResult = {
      ...request!,
      ok: true,
      started_at: now,
      finished_at: now,
      schema: 'emby-4.10.1.0',
      bytes: await encrypted(request!.id, join(shared, `${request!.id}.db.enc`)),
      identities: { [user]: 7 },
      backup_created_at: now,
      backup_fingerprint: createHash('sha256').update(request!.id).digest('hex'),
      ...override,
    };
    await writeEnvelope(join(shared, `${request!.id}.result`), result, key!);
    await rm(join(shared, `${request!.id}.request`));
    await tick();
    return result;
  }
  /** What the helper does with a request for the Jellyfin list. */
  async function finishJellyfin(override: Partial<DestinationCatalogResult> = {}) {
    const [request] = (await requests()).jellyfin;
    const now = new Date().toISOString();
    const prefix = destinationCatalogPrefix(request!.id);
    const result: DestinationCatalogResult = {
      ...request!,
      ok: true,
      started_at: now,
      finished_at: now,
      bytes: await encrypted(request!.id, join(shared, `${prefix}.db.enc`)),
      items: 1,
      keys: 1,
      backup_created_at: request!.expected_backup!.created_at,
      backup_fingerprint: createHash('sha256').update(request!.id).digest('hex'),
      projection_format: 1,
      ...override,
    };
    await writeEnvelope(join(shared, `${prefix}.result`), result, key!);
    await rm(join(shared, `${prefix}.request`));
    await tick();
    return result;
  }
  await start();
  stops.push(async () => {
    await stop();
    await rm(root, { recursive: true, force: true });
  });
  return {
    root,
    shared,
    listed,
    made,
    jellyfinClient,
    embyClient,
    embyWorld,
    jellyfinWorld,
    embyState,
    jellyfinState,
    get emby() {
      return emby;
    },
    get jellyfin() {
      return jellyfin;
    },
    get imports() {
      return imports;
    },
    get key() {
      return key!;
    },
    helper(next: Helper) {
      helper = next;
    },
    heartbeat,
    start,
    stop,
    tick,
    tickEmby: () => tickOf(emby),
    tickJellyfin: () => tickOf(jellyfin),
    at,
    settle,
    names,
    requests,
    finishEmby,
    finishJellyfin,
    status: async () => (await jellyfin.nightly()).jellyfin,
    async restart() {
      await stop();
      await start();
    },
  };
}
type World = Awaited<ReturnType<typeof world>>;
/** Asks for the backup of the night and loses the answer. Jellyfin made nothing that is listed. */
async function loseAnswer(w: World) {
  w.made.mockRejectedValueOnce(new MediaError('Jellyfin request timed out.'));
  await w.at(jellyfinTime);
  await w.settle();
  expect(w.made).toHaveBeenCalledOnce();
}

describe('a Jellyfin backup without the helper (decision I)', () => {
  it('place 1: looks at the clock although there is no shared folder', async () => {
    const w = await world({ folder: 'missing', timers: true });
    vi.setSystemTime(jellyfinTime);
    await vi.waitFor(() => expect(w.made).toHaveBeenCalledOnce(), { timeout: 5000 });
  });
  it('place 2: is on from the first start, and an owner who changes the time changes nothing else', async () => {
    const w = await world({ helper: 'away' });
    expect(await w.status()).toMatchObject({
      at: { hour: 3, minute: 0 },
      next_run_at: '2026-10-18T03:00:00.000Z',
    });
    w.jellyfinWorld.at = { hour: 21, minute: 0 };
    await w.at(evening + 60 * MINUTE);
    expect(w.made).toHaveBeenCalledOnce();
  });
  it.each(['missing', 'unusable'] as const)(
    'place 3: asks for a backup when the shared folder is %s',
    async (folder) => {
      const w = await world({ folder });
      expect(await w.jellyfin.run()).toEqual({ ok: true, value: undefined });
      expect(w.made).toHaveBeenCalledOnce();
    },
  );
  it('place 4: asks for a backup beside a helper that cannot take a named one', async () => {
    const w = await world({ helper: 'old' });
    expect(await w.jellyfin.run()).toEqual({ ok: true, value: undefined });
    await w.settle();
    await w.tick();
    expect(await w.status()).toMatchObject({
      attempt: null,
      last_made_at: '2026-10-17T20:00:00.000Z',
    });
    expect((await w.requests()).jellyfin).toEqual([]);
  });
  it('place 5: a finished backup is a success, and the next night is free', async () => {
    const w = await world({ helper: 'away' });
    await w.at(jellyfinTime);
    await w.settle();
    await w.tick();
    expect(await w.status()).toMatchObject({
      attempt: null,
      code: null,
      running: false,
      last_made_at: '2026-10-18T03:00:00.000Z',
      last_read_at: null,
      next_run_at: '2026-10-19T03:00:00.000Z',
    });
    expect(w.imports.busy).toBe(false);
  });
  it('place 6: goes on without the key of the shared folder', async () => {
    const w = await world({ folder: 'unusable' });
    await w.at(jellyfinTime);
    await w.settle();
    await w.tick();
    expect(await w.status()).toMatchObject({
      attempt: null,
      last_made_at: '2026-10-18T03:00:00.000Z',
    });
  });
  it('place 7: an unknown backup gives the lock back, and does not take it at a restart', async () => {
    const w = await world();
    await loseAnswer(w);
    expect(w.imports.busy).toBe(true);
    await w.restart();
    expect(w.imports.busy).toBe(true);
    await w.at(jellyfinTime + JELLYFIN_BACKUP_WAIT_MS);
    expect((await w.status()).attempt?.uncertain).toBe(true);
    expect(w.imports.busy).toBe(false);
    await w.restart();
    expect((await w.status()).attempt?.uncertain).toBe(true);
    expect(w.imports.busy).toBe(false);
  });
  it('place 8: a backup that turns up late waits for the lock', async () => {
    const w = await world();
    await loseAnswer(w);
    await w.at(jellyfinTime + JELLYFIN_BACKUP_WAIT_MS);
    expect(w.imports.acquire('emby:synthetic-other-import')).toBe(true);
    w.listed.push(manifest(jellyfinTime));
    await w.at(jellyfinTime + JELLYFIN_BACKUP_WAIT_MS + MINUTE);
    expect((await w.requests()).jellyfin).toEqual([]);
    expect(await w.status()).toMatchObject({
      attempt: { uncertain: true },
      last_made_at: '2026-10-18T03:00:00.000Z',
    });
    w.imports.release('emby:synthetic-other-import');
    await w.at(jellyfinTime + JELLYFIN_BACKUP_WAIT_MS + 2 * MINUTE);
    expect((await w.requests()).jellyfin).toHaveLength(1);
    expect(w.imports.busy).toBe(true);
    expect((await w.status()).attempt).toBeNull();
  });

  it.each([
    ['no folder', { folder: 'missing' }],
    ['an unusable folder', { folder: 'unusable' }],
    ['no helper', { helper: 'away' }],
    ['an old helper', { helper: 'old' }],
  ] satisfies Array<[string, Options]>)(
    'three nights with %s make three backups and leave nothing to ask the owner',
    async (_name, options) => {
      const w = await world(options);
      for (const night of [0, 1, 2]) {
        await w.at(jellyfinTime + night * DAY);
        await w.settle();
        await w.at(jellyfinTime + night * DAY + 20_000);
        expect(w.made).toHaveBeenCalledTimes(night + 1);
        expect(await w.status()).toMatchObject({
          attempt: null,
          code: null,
          last_good_at: new Date(jellyfinTime + night * DAY).toISOString(),
          last_made_at: new Date(jellyfinTime + night * DAY).toISOString(),
          last_read_at: null,
          cleans_up: false,
          left_over: night + 1,
        });
        if (night === 1) await w.restart();
      }
      expect(w.imports.busy).toBe(false);
      // Made is not read: there is still no list of titles to copy with.
      expect((await w.jellyfin.ready()).ready).toBe(false);
      // The owner removes one in Jellyfin. The next night no longer counts it.
      w.listed.shift();
      await w.at(jellyfinTime + 3 * DAY);
      await w.settle();
      await w.at(jellyfinTime + 3 * DAY + 20_000);
      expect((await w.status()).left_over).toBe(3);
    },
  );
  it('makes a backup although Jellyfin also lists files that are not its own', async () => {
    const w = await world({ helper: 'away' });
    await w.at(jellyfinTime);
    expect(w.jellyfinClient.jellyfinBackups).toHaveBeenCalledWith('catalog-import');
  });
  const scanning: JellyfinBackupTask[] = [{ key: 'RefreshLibrary', state: 'Running' }];
  it('says that Jellyfin is scanning, and tries again within the hour', async () => {
    const w = await world();
    w.jellyfinClient.jellyfinBackupTasks.mockResolvedValue(scanning);
    await w.at(jellyfinTime);
    expect(w.made).not.toHaveBeenCalled();
    expect(await w.status()).toMatchObject({ code: 'media_busy', running: false, attempt: null });
    w.jellyfinClient.jellyfinBackupTasks.mockResolvedValue([]);
    await w.at(jellyfinTime + 2 * MINUTE);
    expect(w.made).toHaveBeenCalledOnce();
    expect((await w.status()).code).toBeNull();
  });
  it('refuses a try by hand while Jellyfin is scanning', async () => {
    const w = await world();
    w.jellyfinClient.jellyfinBackupTasks.mockResolvedValue(scanning);
    expect(await w.jellyfin.run()).toEqual({
      ok: false,
      refusal: { code: 'media_busy', facts: { server: 'jellyfin' } },
    });
    expect(w.made).not.toHaveBeenCalled();
    expect(w.imports.busy).toBe(false);
  });
  it('shows a night of nothing but scanning as that, after a look every minute for an hour', async () => {
    const w = await world();
    w.jellyfinClient.jellyfinBackupTasks.mockResolvedValue(scanning);
    for (let second = 0; second < 70 * 60; second += 30) await w.at(jellyfinTime + second * 1000);
    expect(w.jellyfinClient.jellyfinBackupTasks).toHaveBeenCalledTimes(60);
    expect(w.made).not.toHaveBeenCalled();
    expect(await w.status()).toMatchObject({
      code: 'media_busy',
      running: false,
      next_run_at: '2026-10-19T03:00:00.000Z',
    });
  });
  it('keeps the result of the last night when a try by hand is refused', async () => {
    const w = await world();
    await w.at(jellyfinTime);
    await w.settle();
    await w.tick();
    await w.finishJellyfin();
    await w.at(embyTime);
    await w.finishEmby();
    const good = [await w.jellyfin.status(), await w.emby.status()];
    const shown = [await w.status(), (await w.emby.nightly()).emby_history];
    expect(shown).toMatchObject([{ code: null }, { code: null }]);
    vi.setSystemTime(embyTime + 60 * MINUTE);
    await w.heartbeat();
    w.jellyfinClient.jellyfinBackupTasks.mockResolvedValue(scanning);
    w.embyClient.systemInfo.mockRejectedValue(new MediaError('Unable to connect.'));
    const refused = async () => {
      expect(await w.jellyfin.run()).toMatchObject({ refusal: { code: 'media_busy' } });
      expect(await w.emby.run()).toMatchObject({ refusal: { code: 'media_offline' } });
    };
    await refused();
    await w.restart();
    expect([await w.jellyfin.status(), await w.emby.status()]).toEqual(good);
    expect([await w.status(), (await w.emby.nightly()).emby_history]).toEqual(shown);

    // Refused inside the hour of the next night, it does not use that night up either.
    vi.setSystemTime(jellyfinTime + DAY);
    await w.heartbeat();
    expect(await w.jellyfin.run()).toMatchObject({ refusal: { code: 'media_busy' } });
    w.jellyfinClient.jellyfinBackupTasks.mockResolvedValue([]);
    await w.tick();
    expect(w.made).toHaveBeenCalledTimes(2);
  });
  it('does not lose the night of the Emby file to a refused try by hand', async () => {
    const w = await world({ helper: 'away' });
    vi.setSystemTime(embyTime);
    expect(await w.emby.run()).toMatchObject({ refusal: { code: 'history_not_ready' } });
    w.helper('current');
    await w.tick();
    expect((await w.requests()).emby).toHaveLength(1);
  });
});

describe('one lock for both imports', () => {
  it('N1: is held from the first server lookup until the import has ended, in both directions', async () => {
    const w = await world();
    const lookup = deferred<{ Id: string }>();
    w.embyClient.systemInfo.mockReturnValueOnce(lookup.promise);
    const emby = w.emby.run();
    await vi.waitFor(() => expect(w.embyClient.systemInfo).toHaveBeenCalledOnce());
    expect(await w.jellyfin.run()).toMatchObject({ ok: false, refusal: { code: 'busy' } });
    expect(w.jellyfinClient.systemInfo).not.toHaveBeenCalled();
    lookup.resolve({ Id: embyId });
    expect((await emby).ok).toBe(true);
    expect(await w.jellyfin.run()).toMatchObject({ ok: false, refusal: { code: 'busy' } });
    await w.finishEmby();

    const other = deferred<{ Id: string }>();
    w.jellyfinClient.systemInfo.mockReturnValueOnce(other.promise);
    const jellyfin = w.jellyfin.run();
    await vi.waitFor(() => expect(w.jellyfinClient.systemInfo).toHaveBeenCalledOnce());
    w.embyClient.systemInfo.mockClear();
    expect(await w.emby.run()).toMatchObject({ ok: false, refusal: { code: 'busy' } });
    other.resolve({ Id: jellyfinId });
    expect((await jellyfin).ok).toBe(true);
    expect(await w.emby.run()).toMatchObject({ ok: false, refusal: { code: 'busy' } });
    await w.settle();
    await w.tick();
    expect(await w.emby.run()).toMatchObject({ ok: false, refusal: { code: 'busy' } });
    expect(w.embyClient.systemInfo).not.toHaveBeenCalled();
    await w.finishJellyfin();
    expect((await w.emby.run()).ok).toBe(true);
    expect(w.made).toHaveBeenCalledOnce();
  });
  it('N2: an unfinished import of either kind takes the lock back at a restart', async () => {
    const w = await world();
    expect((await w.emby.run()).ok).toBe(true);
    await w.restart();
    expect(w.imports.busy).toBe(true);
    expect(await w.jellyfin.run()).toMatchObject({ ok: false, refusal: { code: 'busy' } });
    await w.finishEmby();
    expect(w.imports.busy).toBe(false);

    expect((await w.jellyfin.run()).ok).toBe(true);
    await w.settle();
    await w.tick();
    expect((await w.requests()).jellyfin).toHaveLength(1);
    await w.restart();
    expect(await w.emby.run()).toMatchObject({ ok: false, refusal: { code: 'busy' } });
    await w.finishJellyfin();
    expect(w.imports.busy).toBe(false);
    expect((await w.emby.run()).ok).toBe(true);
  });
  it.each([false, true])(
    'an unknown Jellyfin backup does not stop the Emby import (restart=%s)',
    async (restart) => {
      const w = await world();
      await loseAnswer(w);
      await w.at(jellyfinTime + JELLYFIN_BACKUP_WAIT_MS);
      if (restart) await w.restart();
      await w.at(embyTime);
      expect((await w.requests()).emby).toHaveLength(1);
      await w.finishEmby();
      expect(await w.emby.ready()).toMatchObject({ ready: true });
      expect((await w.status()).attempt?.uncertain).toBe(true);
      // The next night too, and still without a second request to Jellyfin.
      await w.at(jellyfinTime + DAY);
      await w.at(embyTime + DAY);
      expect((await w.requests()).emby).toHaveLength(1);
      expect(w.made).toHaveBeenCalledOnce();
    },
  );
  it('a late import and an Emby import never run at the same time', async () => {
    const w = await world();
    const never: string[] = [];
    const look = async () => {
      const { emby, jellyfin } = await w.requests();
      if (emby.length && jellyfin.length) never.push(new Date().toISOString());
    };
    await loseAnswer(w);
    await w.at(jellyfinTime + JELLYFIN_BACKUP_WAIT_MS);
    await w.at(embyTime);
    expect((await w.requests()).emby).toHaveLength(1);
    // The backup turns up while the helper reads the Emby file.
    w.listed.push(manifest(jellyfinTime));
    for (const minute of [1, 2, 3]) {
      await w.at(embyTime + minute * MINUTE);
      await look();
    }
    expect((await w.requests()).jellyfin).toEqual([]);
    await w.finishEmby();
    await w.at(embyTime + 5 * MINUTE);
    await look();
    expect((await w.requests()).jellyfin).toHaveLength(1);
    // Now the other way round: the Emby import waits for the late one.
    expect(await w.emby.run()).toMatchObject({ ok: false, refusal: { code: 'busy' } });
    await w.finishJellyfin();
    expect((await w.emby.run()).ok).toBe(true);
    await look();
    expect(never).toEqual([]);
    expect(w.made).toHaveBeenCalledOnce();
  });
  it('an Emby import that is due waits for a late Jellyfin import and then runs', async () => {
    const w = await world();
    await loseAnswer(w);
    await w.at(jellyfinTime + JELLYFIN_BACKUP_WAIT_MS);
    w.listed.push(manifest(jellyfinTime));
    await w.at(embyTime - MINUTE);
    expect((await w.requests()).jellyfin).toHaveLength(1);
    await w.at(embyTime);
    expect((await w.requests()).emby).toEqual([]);
    await w.finishJellyfin();
    await w.tick();
    expect((await w.requests()).emby).toHaveLength(1);
  });
  it('an answer after the wait is settled as a late backup, not as one that still has the lock', async () => {
    const w = await world();
    const answer = deferred<JellyfinBackupManifest>();
    w.made.mockReturnValueOnce(answer.promise);
    await w.at(jellyfinTime);
    await w.at(jellyfinTime + JELLYFIN_BACKUP_WAIT_MS);
    expect((await w.status()).attempt?.uncertain).toBe(true);
    await w.at(embyTime);
    expect((await w.requests()).emby).toHaveLength(1);
    const backup = manifest(jellyfinTime);
    w.listed.push(backup);
    answer.resolve(backup);
    await w.settle();
    await w.tick();
    expect((await w.requests()).jellyfin).toEqual([]);
    await w.finishEmby();
    await w.at(embyTime + 2 * MINUTE);
    expect((await w.requests()).jellyfin).toHaveLength(1);
    const result = await w.finishJellyfin();
    // The answer named the file, so it is the app's own.
    expect(w.jellyfinState.saved().owned_backups).toMatchObject([
      { manifest: { name: backup.name }, fingerprint: result.backup_fingerprint },
    ]);
  });
});

describe('a lost answer', () => {
  it('that is lost only after the wait leaves the result unknown and the lock free', async () => {
    const w = await world();
    const answer = deferred<JellyfinBackupManifest>();
    w.made.mockReturnValueOnce(answer.promise);
    await w.at(jellyfinTime);
    await w.at(jellyfinTime + JELLYFIN_BACKUP_WAIT_MS);
    answer.reject(new MediaError('Jellyfin request timed out.'));
    await w.settle();
    expect(await w.status()).toMatchObject({ attempt: { uncertain: true }, running: false });
    await w.at(embyTime);
    w.listed.push(manifest(jellyfinTime));
    await w.at(embyTime + 2 * MINUTE);
    expect((await w.requests()).jellyfin).toEqual([]);
  });
  it.each(['at once', 'before the wait is over', 'after the wait'])(
    'never makes a second request (restart %s)',
    async (when) => {
      const w = await world();
      await loseAnswer(w);
      if (when === 'at once') await w.restart();
      await w.at(jellyfinTime + 10 * MINUTE);
      if (when === 'before the wait is over') await w.restart();
      await w.at(jellyfinTime + JELLYFIN_BACKUP_WAIT_MS);
      if (when === 'after the wait') await w.restart();
      for (const night of [1, 2, 3]) {
        await w.at(jellyfinTime + night * DAY);
        await w.settle();
        expect(await w.jellyfin.run()).toEqual({
          ok: false,
          refusal: { code: 'result_unknown', facts: {} },
        });
      }
      expect(w.made).toHaveBeenCalledOnce();
      expect(await w.status()).toMatchObject({
        attempt: { uncertain: true, started_at: '2026-10-18T03:00:00.000Z' },
        code: 'result_unknown',
      });
      // It is settled by reading: the backup is in the list after all.
      w.listed.push(manifest(jellyfinTime));
      await w.at(jellyfinTime + 3 * DAY + 2 * MINUTE);
      expect((await w.status()).attempt).toBeNull();
    },
  );
  it('leaves a backup that may be ours: it is counted, and never named in a clean-up', async () => {
    const w = await world();
    w.jellyfinWorld.keep = 1;
    await loseAnswer(w);
    const unknown = manifest(jellyfinTime);
    w.listed.push(unknown);
    await w.at(jellyfinTime + MINUTE);
    await w.finishJellyfin();
    expect(await w.status()).toMatchObject({ left_over: 1, last_read_at: expect.any(String) });
    for (const night of [1, 2, 3]) {
      await w.at(jellyfinTime + night * DAY);
      await w.settle();
      await w.tick();
      await w.finishJellyfin();
      const { cleanup } = await w.requests();
      for (const request of cleanup) {
        expect(request.backups.map((entry) => entry.manifest.name)).not.toContain(unknown.name);
        await writeEnvelope(
          join(w.shared, `${backupCleanupPrefix(request.id)}.result`),
          {
            ...request,
            ok: true,
            removed: request.backups.map((entry) => entry.manifest.name),
            finished_at: new Date().toISOString(),
          },
          w.key,
        );
        await w.tick();
      }
    }
    expect((await w.status()).left_over).toBe(1);
  });
});

/** A small real archive, as the clean-up in the helper reads it. All contents are invented. */
function archive(created: string, items = '[]'): Buffer {
  const entries = {
    'manifest.json': JSON.stringify({
      ServerVersion: '12.2.0.0',
      BackupEngineVersion: '0.2.0',
      DateCreated: created,
      DatabaseTables: ['Synthetic'],
      Options: { Database: true, Metadata: false, Trickplay: false, Subtitles: false },
    }),
    'Database/BaseItems.json': items,
    'Database/BaseItemProviders.json': '[]',
  };
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [entry, text] of Object.entries(entries)) {
    const name = Buffer.from(entry);
    const raw = Buffer.from(text);
    const compressed = deflateRawSync(raw);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(8, 8);
    header.writeUInt32LE(crc32(raw), 14);
    header.writeUInt32LE(compressed.length, 18);
    header.writeUInt32LE(raw.length, 22);
    header.writeUInt16LE(name.length, 26);
    local.push(header, name, compressed);
    const directory = Buffer.alloc(46);
    directory.writeUInt32LE(0x02014b50);
    directory.writeUInt16LE(20, 4);
    directory.writeUInt16LE(20, 6);
    directory.writeUInt16LE(8, 10);
    directory.writeUInt32LE(crc32(raw), 16);
    directory.writeUInt32LE(compressed.length, 20);
    directory.writeUInt32LE(raw.length, 24);
    directory.writeUInt16LE(name.length, 28);
    directory.writeUInt32LE(offset, 42);
    central.push(directory, name);
    offset += header.length + name.length + compressed.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(3, 8);
  end.writeUInt16LE(3, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}
const sha256 = (value: Buffer) => createHash('sha256').update(value).digest('hex');

describe('keep seven', () => {
  /** Nights with a helper that reads every backup from a real folder of archives. */
  async function nights(w: World, count: number) {
    const backups = join(w.root, 'backups');
    await mkdir(backups, { recursive: true });
    for (let night = 0; night < count; night++) {
      await w.at(jellyfinTime + night * DAY);
      await w.settle();
      const backup = w.listed.at(-1)!;
      const bytes = archive(backup.created_at);
      await writeFile(join(backups, backup.name), bytes);
      await w.at(jellyfinTime + night * DAY + 20_000);
      await w.finishJellyfin({ backup_fingerprint: sha256(bytes) });
      if (night < count - 1) expect((await w.requests()).cleanup).toEqual([]);
    }
    return backups;
  }
  async function cleanUp(w: World, backups: string) {
    const [request] = (await w.requests()).cleanup;
    const done = await processJellyfinBackupCleanupRequest(
      `${backupCleanupPrefix(request!.id)}.request`,
      w.shared,
      backups,
      true,
      w.key,
      new AbortController().signal,
    );
    expect(done).toBe(true);
    await w.tick();
    return request!;
  }
  it('is on by itself, and removes the oldest backup that the app made and read', async () => {
    const w = await world();
    const backups = join(w.root, 'backups');
    await mkdir(backups);
    // One of the owner's own, older than all others.
    const own = manifest(jellyfinTime - DAY);
    w.listed.push(own);
    await writeFile(join(backups, own.name), archive(own.created_at));
    await nights(w, 8);
    expect((await w.status()).cleans_up).toBe(true);
    const request = await cleanUp(w, backups);
    expect(request.backups.map((entry) => entry.manifest.name)).toEqual([
      manifest(jellyfinTime).name,
    ]);
    const left = await readdir(backups);
    expect(left).toHaveLength(8);
    expect(left).toContain(own.name);
    expect(left).not.toContain(manifest(jellyfinTime).name);
    expect(await w.status()).toMatchObject({ left_over: 0, code: null });
    expect(w.imports.busy).toBe(false);
  });
  it('leaves a file whose contents are no longer what the app read', async () => {
    const w = await world();
    const backups = await nights(w, 8);
    const oldest = join(backups, manifest(jellyfinTime).name);
    // A sound archive with the same name, date and options. Only the fingerprint tells them apart.
    const replaced = archive(manifest(jellyfinTime).created_at, '[{}]');
    await writeFile(oldest, replaced);
    await cleanUp(w, backups);
    expect(await readFile(oldest)).toEqual(replaced);
    expect(await readdir(backups)).toHaveLength(8);
  });
  it.each([0, -1, NaN, 1.5])('removes nothing when told to keep %s', async (keep) => {
    const w = await world();
    const backups = ownedBackups(9);
    w.listed.push(...backups.map((entry) => entry.manifest));
    await w.tick();
    w.jellyfinState.save({ ...w.jellyfinState.saved(), owned_backups: backups });
    w.jellyfinWorld.keep = keep;
    await w.restart();
    await w.at(jellyfinTime);
    await w.settle();
    await w.tick();
    await w.finishJellyfin();
    expect((await w.requests()).cleanup).toEqual([]);
  });
});

const binding = { url: jellyfinUrl, server_id: jellyfinId, version: '12.2.0' };
/** Backups that an earlier start asked for and read, newest first. */
const ownedBackups = (count: number): OwnedJellyfinBackup[] =>
  Array.from({ length: count }, (_, index) => ({
    attempt_id: randomUUID(),
    binding,
    manifest: manifest(jellyfinTime - DAY - index * 60 * MINUTE),
    fingerprint: createHash('sha256').update(`synthetic-${index}`).digest('hex'),
  }));

describe('an observe-only start (decision J)', () => {
  /** Files that every other start would remove, because they are unknown and old enough. */
  async function leftovers(w: World) {
    const old = new Date(evening - 3 * DAY);
    const names: string[] = [];
    for (const id of [randomUUID(), randomUUID()]) {
      for (const suffix of ['db.enc', 'result', 'db.enc.pending']) names.push(`${id}.${suffix}`);
      for (const suffix of ['db.enc', 'result', 'progress', 'request'])
        names.push(`jellyfin-${id}.${suffix}`);
      names.push(`jellyfin-cleanup-${id}.result`);
    }
    for (const name of names) {
      await writeFile(join(w.shared, name), 'synthetic leftover');
      await utimes(join(w.shared, name), old, old);
    }
    const folders = [`read-${randomUUID()}-AbCdEf`, `read-jellyfin-${randomUUID()}-AbCdEf`];
    for (const name of folders) {
      await mkdir(join(w.shared, name));
      await writeFile(join(w.shared, name, 'library.db'), 'synthetic leftover');
    }
    return [...names, ...folders];
  }
  /** One night of a normal start, and nine backups of its own, two too many. */
  async function earlier(w: World) {
    const backups = ownedBackups(9);
    w.listed.push(...backups.map((entry) => entry.manifest));
    for (let index = 0; index < 2; index++) {
      vi.setSystemTime(Date.now() + 1000);
      expect((await w.emby.run()).ok).toBe(true);
      await w.finishEmby();
    }
    w.jellyfinState.save({ ...w.jellyfinState.saved(), owned_backups: backups });
    return backups;
  }

  it('asks for no backup, writes no clean-up request and removes no file, past both times and with a clean-up pending', async () => {
    const w = await world();
    const backups = await earlier(w);
    const pending: BackupCleanupRequest = {
      purpose: 'jellyfin_backup_cleanup',
      id: randomUUID(),
      requested_at: new Date(evening).toISOString(),
      binding,
      backups: backups
        .slice(7)
        .map(({ manifest, fingerprint }) => ({ manifest, fingerprint: fingerprint! })),
    };
    const saved = w.jellyfinState.saved();
    w.jellyfinState.save({
      ...saved,
      backup_cleanup: { ...saved.backup_cleanup, pending },
    });
    await writeEnvelope(
      join(w.shared, `${backupCleanupPrefix(pending.id)}.request`),
      pending,
      w.key,
    );
    w.embyWorld.observe_only = true;
    w.jellyfinWorld.observe_only = true;
    // The first stop belongs to a normal start, so the leftovers come after it.
    await w.stop();
    await leftovers(w);
    const before = await w.names();
    const untouched = async () => expect(await w.names()).toEqual(expect.arrayContaining(before));
    const look = async () => {
      await untouched();
      expect((await w.requests()).cleanup).toEqual([pending]);
      expect(w.made).not.toHaveBeenCalled();
    };

    await w.start();
    await look();
    expect(await w.jellyfin.run()).toEqual({
      ok: false,
      refusal: { code: 'observe_only', facts: {} },
    });
    // The clean-up that was pending is given up, and its request stays where it is.
    await w.at(evening + BACKUP_CLEANUP_DEADLINE + 7 * MINUTE);
    await look();
    expect(w.imports.busy).toBe(false);

    // 03:00. Reading goes on, so that the helper is tested: the newest backup that is there.
    await w.at(jellyfinTime);
    await look();
    expect((await w.requests()).jellyfin).toMatchObject([
      { expected_backup: { name: backups[0]!.manifest.name } },
    ]);
    await w.finishJellyfin();
    await look();
    expect(await w.jellyfin.ready()).toMatchObject({ ready: true });
    expect(await w.status()).toMatchObject({ cleans_up: false, attempt: null });

    // 05:00.
    await w.at(embyTime);
    expect((await w.requests()).emby).toHaveLength(1);
    await w.finishEmby();
    await look();
    expect(await w.emby.ready()).toMatchObject({ ready: true });
    await expect(w.emby.clear()).rejects.toMatchObject({ refusal: { code: 'observe_only' } });
    await expect(w.jellyfin.clear()).rejects.toMatchObject({ refusal: { code: 'observe_only' } });

    // A second night, and the end of the start.
    await w.at(jellyfinTime + DAY);
    await w.at(embyTime + DAY);
    await look();
    await w.stop();
    await untouched();
    expect(w.made).not.toHaveBeenCalled();
  });
  it('a normal start removes the same leftovers', async () => {
    const w = await world();
    await w.stop();
    const names = await leftovers(w);
    await w.start();
    expect((await w.emby.run()).ok).toBe(true);
    const left = await w.names();
    expect(names.filter((name) => left.includes(name))).toEqual([]);
  });
  it('removes only what it asked for itself', async () => {
    const w = await world({ observe_only: true });
    const [other] = await leftovers(w);
    expect((await w.emby.run()).ok).toBe(true);
    const failed = await w.finishEmby({ schema: 'unsupported-schema' });
    const left = await w.names();
    expect(left).not.toContain(`${failed.id}.db.enc`);
    expect(left).toContain(other);
  });
});

describe('both files together', () => {
  it('gives the check before a copy and the backup status in one answer each', async () => {
    const w = await world();
    expect(await filesReady(w.emby, w.jellyfin)).toEqual({
      history: { ready: false, reason: 'no_file', last_good_at: null },
      known_history: [],
      items: { ready: false, reason: 'no_file', last_good_at: null },
    });
    await w.at(jellyfinTime);
    await w.settle();
    await w.tick();
    const items = await w.finishJellyfin();
    await w.at(embyTime);
    const history = await w.finishEmby();
    expect(await filesReady(w.emby, w.jellyfin)).toEqual({
      history: {
        ready: true,
        id: history.id,
        fingerprint: history.backup_fingerprint,
        made_at: history.backup_created_at,
        import_began_at: history.requested_at,
      },
      known_history: [history.backup_fingerprint],
      items: {
        ready: true,
        id: items.id,
        fingerprint: items.backup_fingerprint,
        made_at: items.backup_created_at,
        import_began_at: items.requested_at,
      },
    });
    const own_copy = { at: { hour: 4, minute: 0 } } as unknown as Parameters<
      typeof backupStatus
    >[2];
    expect(await backupStatus(w.emby, w.jellyfin, own_copy)).toEqual({
      helper: true,
      folder: true,
      jellyfin: {
        at: { hour: 3, minute: 0 },
        next_run_at: '2026-10-19T03:00:00.000Z',
        running: false,
        last_good_at: items.backup_created_at,
        code: null,
        last_made_at: items.backup_created_at,
        last_read_at: items.finished_at,
        attempt: null,
        cleans_up: true,
        left_over: 0,
      },
      emby_history: {
        at: { hour: 5, minute: 0 },
        next_run_at: '2026-10-19T05:00:00.000Z',
        running: false,
        last_good_at: history.backup_created_at,
        code: null,
      },
      own_copy,
    });
    w.helper('old');
    await w.heartbeat();
    expect((await backupStatus(w.emby, w.jellyfin, own_copy)).helper).toBe(false);
  });
  it('N3: keeps the two files of running work through later nights, and lets them go after it', async () => {
    const w = await world();
    const night = async (index: number) => {
      await w.at(jellyfinTime + index * DAY);
      await w.settle();
      await w.tick();
      const items = await w.finishJellyfin();
      await w.at(embyTime + index * DAY);
      return { items, history: await w.finishEmby() };
    };
    const first = await night(0);
    const files = [`${first.history.id}.db.enc`, `jellyfin-${first.items.id}.db.enc`];
    w.embyWorld.in_use.add(first.history.id as FileId);
    w.jellyfinWorld.in_use.add(first.items.id as FileId);
    for (const index of [1, 2, 3]) await night(index);
    for (const name of files) expect((await stat(join(w.shared, name))).isFile()).toBe(true);
    w.embyWorld.in_use.clear();
    w.jellyfinWorld.in_use.clear();
    await night(4);
    const left = await w.names();
    for (const name of files) expect(left).not.toContain(name);
  });
  it('N4: a failed or partial import never takes the place of a good file', async () => {
    const w = await world();
    await w.at(jellyfinTime);
    await w.settle();
    await w.tick();
    const items = await w.finishJellyfin();
    await w.at(embyTime);
    const history = await w.finishEmby();
    await w.at(jellyfinTime + DAY);
    await w.settle();
    await w.tick();
    await w.finishJellyfin({ bytes: 1 });
    await w.at(embyTime + DAY);
    await w.finishEmby({ bytes: 1 });
    expect(await filesReady(w.emby, w.jellyfin)).toMatchObject({
      history: { ready: true, id: history.id },
      items: { ready: true, id: items.id },
    });
    expect(await w.status()).toMatchObject({ code: 'file_unreadable', left_over: 1 });
    expect((await w.emby.nightly()).emby_history.code).toBe('file_unreadable');
  });
});

describe('a list that does not name every backup of the app', () => {
  /** Nine backups that the app made and read, and one that may be its own. */
  async function earlier() {
    const w = await world();
    const owned = ownedBackups(9);
    const unclaimed = manifest(jellyfinTime - 3 * DAY);
    const elsewhere = { ...binding, server_id: 'b'.repeat(32) };
    w.listed.push(...owned.map((entry) => entry.manifest), unclaimed);
    w.jellyfinState.save({
      ...w.jellyfinState.saved(),
      owned_backups: [...owned, { ...ownedBackups(1)[0]!, binding: elsewhere }],
      unclaimed_backups: [
        { binding, name: unclaimed.name },
        { binding: elsewhere, name: 'jellyfin-backup-20261001030000.zip' },
      ],
    });
    await w.restart();
    return { w, owned, unclaimed };
  }
  const cleaned = async (w: World) =>
    (await w.requests()).cleanup.flatMap((request) =>
      request.backups.map((entry) => entry.manifest.name),
    );
  it('forgets none of them after an empty list', async () => {
    const { w, owned } = await earlier();
    w.jellyfinClient.jellyfinBackups.mockResolvedValueOnce([]);
    await w.at(jellyfinTime);
    expect(w.made).toHaveBeenCalledOnce();
    expect((await w.status()).left_over).toBe(2);
    await w.settle();
    await w.tick();
    await w.finishJellyfin();
    // Seven stay: the new one and six of the nine.
    expect((await cleaned(w)).sort()).toEqual(
      owned
        .slice(6)
        .map((entry) => entry.manifest.name)
        .sort(),
    );
    expect((await w.status()).left_over).toBe(2);
  });
  it('leaves an absent one out of the count and the sum, and counts it again when it returns', async () => {
    const { w, owned, unclaimed } = await earlier();
    const away = [...owned.slice(0, 3).map((entry) => entry.manifest), unclaimed];
    const all = [...w.listed];
    w.listed.splice(0, w.listed.length, ...all.filter((entry) => !away.includes(entry)));
    await w.at(jellyfinTime);
    expect((await w.status()).left_over).toBe(1);
    await w.settle();
    await w.tick();
    await w.finishJellyfin();
    // The new one and the six that are there make seven.
    expect(await cleaned(w)).toEqual([]);
    expect((await w.jellyfin.status()).backup_cleanup.owned_backups).toBe(8);
    // What belongs to another server is not judged by this list.
    const other = w.jellyfinState
      .saved()
      .owned_backups.filter((entry) => entry.binding.server_id !== jellyfinId);
    expect(other).toHaveLength(1);
    expect(other[0]).not.toHaveProperty('absent');

    w.listed.push(...away);
    await w.at(jellyfinTime + DAY);
    expect((await w.status()).left_over).toBe(2);
    await w.settle();
    await w.tick();
    await w.finishJellyfin();
    // Eleven now. The two newest and the five after them stay.
    expect((await cleaned(w)).sort()).toEqual(
      owned
        .slice(5)
        .map((entry) => entry.manifest.name)
        .sort(),
    );
  });
});

describe('a backup that could not be read when it was made', () => {
  /** The night's backup is made while the helper is away. */
  async function unread() {
    const w = await world({ helper: 'away' });
    await w.at(jellyfinTime);
    await w.settle();
    await w.tick();
    expect(await w.status()).toMatchObject({ attempt: null, code: null, left_over: 1 });
    expect(w.imports.busy).toBe(false);
    return w;
  }
  it.each([false, true])(
    'is read when the helper is back, without a second backup (restart=%s)',
    async (restart) => {
      const w = await unread();
      w.helper('current');
      if (restart) await w.restart();
      await w.at(jellyfinTime + MINUTE);
      await w.tick();
      expect((await w.requests()).jellyfin).toMatchObject([
        { expected_backup: { name: w.listed[0]!.name } },
      ]);
      expect(w.imports.busy).toBe(true);
      expect(await w.emby.run()).toMatchObject({ ok: false, refusal: { code: 'busy' } });
      const result = await w.finishJellyfin();
      expect(await w.jellyfin.ready()).toMatchObject({ ready: true, id: result.id });
      // It was the app's own, and now it can be cleaned up some day.
      expect(await w.status()).toMatchObject({ left_over: 0, running: false, code: null });
      expect(w.jellyfinState.saved().owned_backups).toMatchObject([
        { fingerprint: result.backup_fingerprint },
      ]);
      await w.at(jellyfinTime + 10 * MINUTE);
      expect((await w.requests()).jellyfin).toEqual([]);
      expect(w.made).toHaveBeenCalledOnce();
    },
  );
  it('waits for the lock, and keeps waiting when its start cannot be saved', async () => {
    const w = await unread();
    w.helper('current');
    expect(w.imports.acquire('emby:synthetic-other-import')).toBe(true);
    await w.at(jellyfinTime + MINUTE);
    await w.tick();
    expect((await w.requests()).jellyfin).toEqual([]);
    w.imports.release('emby:synthetic-other-import');
    w.jellyfinState.refuse = (state) => state.active !== undefined;
    await w.at(jellyfinTime + 2 * MINUTE);
    expect(w.imports.busy).toBe(false);
    expect((await w.requests()).jellyfin).toEqual([]);
    w.jellyfinState.refuse = null;
    await w.at(jellyfinTime + 3 * MINUTE);
    await w.tick();
    expect((await w.requests()).jellyfin).toHaveLength(1);
  });
  it('gives way to the backup of a later night', async () => {
    const w = await unread();
    await w.at(jellyfinTime + DAY);
    await w.settle();
    await w.tick();
    w.helper('current');
    await w.at(jellyfinTime + DAY + MINUTE);
    await w.tick();
    expect((await w.requests()).jellyfin).toMatchObject([
      { expected_backup: { name: w.listed[1]!.name } },
    ]);
    await w.finishJellyfin();
    await w.at(jellyfinTime + DAY + 5 * MINUTE);
    await w.tick();
    expect((await w.requests()).jellyfin).toEqual([]);
    expect(w.made).toHaveBeenCalledTimes(2);
  });
  it('is not read when it is too old to be of use', async () => {
    const w = await unread();
    // No new night in between: Jellyfin does not answer.
    w.jellyfinClient.systemInfo.mockRejectedValue(new MediaError('Unable to connect.'));
    await w.at(jellyfinTime + 2 * DAY + 2 * 60 * MINUTE);
    w.jellyfinClient.systemInfo.mockResolvedValue({ Id: jellyfinId, Version: '12.2.0' });
    w.helper('current');
    await w.tick();
    await w.tick();
    expect((await w.requests()).jellyfin).toEqual([]);
    expect(w.jellyfinState.saved()).not.toHaveProperty('unread_backup');
  });
  /** A look every 15 seconds, as often as the class asks a server at most. */
  async function through(w: World, from: number, to: number, look: () => Promise<void>) {
    for (let time = from; time < to; time += 15_000) {
      await w.at(time);
      await look();
    }
  }
  it.each([1, 6, 40])(
    'is kept, without the lock, while Jellyfin is away for %i minutes as the helper returns',
    async (minutes) => {
      const w = await unread();
      const back = jellyfinTime + 2 * MINUTE;
      w.jellyfinClient.systemInfo.mockRejectedValue(new MediaError('Unable to connect.'));
      w.helper('current');
      await through(w, back, back + minutes * MINUTE, async () => {
        expect(w.imports.busy).toBe(false);
        expect(await w.status()).toMatchObject({ code: 'media_offline', running: false });
        expect((await w.requests()).jellyfin).toEqual([]);
      });
      expect((await w.emby.run()).ok).toBe(true);
      await w.finishEmby();
      if (minutes === 6) await w.restart();
      w.jellyfinClient.systemInfo.mockResolvedValue({ Id: jellyfinId, Version: '12.2.0' });
      await w.at(back + minutes * MINUTE + 15_000);
      expect((await w.requests()).jellyfin).toMatchObject([
        { expected_backup: { name: w.listed[0]!.name } },
      ]);
      const result = await w.finishJellyfin();
      expect(await w.jellyfin.ready()).toMatchObject({ ready: true, id: result.id });
      expect(await w.status()).toMatchObject({ code: null, left_over: 0 });
      expect(w.imports.busy).toBe(false);
      expect(w.made).toHaveBeenCalledOnce();
    },
  );
  it('is kept, and not read, while another server answers at the saved address', async () => {
    const w = await unread();
    w.jellyfinClient.systemInfo.mockResolvedValue({ Id: 'b'.repeat(32) });
    w.helper('current');
    const from = jellyfinTime + MINUTE;
    await through(w, from, from + 40 * MINUTE, async () => {
      expect(w.imports.busy).toBe(false);
      expect((await w.requests()).jellyfin).toEqual([]);
      expect((await w.status()).code).toBe('wrong_server');
    });
    expect(w.jellyfinState.saved().unread_backup?.manifest.name).toBe(w.listed[0]!.name);
    w.jellyfinClient.systemInfo.mockResolvedValue({ Id: jellyfinId, Version: '12.2.0' });
    await w.at(from + 41 * MINUTE);
    expect((await w.requests()).jellyfin).toHaveLength(1);
    expect(w.made).toHaveBeenCalledOnce();
  });
  it('is kept when the app stops just before it asks for the import', async () => {
    const w = await unread();
    const { id, binding: from, manifest: backup } = w.jellyfinState.saved().unread_backup!;
    await w.stop();
    w.jellyfinState.save({
      ...w.jellyfinState.saved(),
      active: {
        purpose: 'jellyfin_catalog',
        id,
        requested_at: new Date().toISOString(),
        binding: from,
        expected_backup: {
          name: backup.name,
          created_at: backup.created_at,
          options: { database: true, metadata: false, trickplay: false, subtitles: false },
        },
      },
      active_publication_pending: true,
    });
    w.jellyfinClient.systemInfo.mockRejectedValue(new MediaError('Unable to connect.'));
    w.helper('current');
    await w.start();
    expect(w.imports.busy).toBe(false);
    await w.at(jellyfinTime + 40 * MINUTE);
    expect((await w.status()).code).toBe('media_offline');
    w.jellyfinClient.systemInfo.mockResolvedValue({ Id: jellyfinId, Version: '12.2.0' });
    await w.at(jellyfinTime + 41 * MINUTE);
    expect((await w.requests()).jellyfin).toMatchObject([{ id }]);
    await w.finishJellyfin();
    expect((await w.jellyfin.ready()).ready).toBe(true);
  });
  it('is not read when something as new was read already', async () => {
    const w = await world();
    await w.at(jellyfinTime);
    await w.settle();
    await w.tick();
    await w.finishJellyfin();
    const saved = w.jellyfinState.saved();
    w.jellyfinState.save({
      ...saved,
      unread_backup: { id: randomUUID(), binding, manifest: w.listed[0]! },
    });
    await w.restart();
    await w.at(jellyfinTime + MINUTE);
    expect((await w.requests()).jellyfin).toEqual([]);
    expect(w.jellyfinState.saved()).not.toHaveProperty('unread_backup');
  });
  it('is read when files of finished work have made room', async () => {
    const w = await world();
    for (let night = 0; night < 8; night++) {
      await w.at(jellyfinTime + night * DAY);
      await w.settle();
      await w.tick();
      w.jellyfinWorld.in_use.add((await w.finishJellyfin()).id as FileId);
      // The other test plays the clean-up. Here it only must not hold the lock.
      expect((await w.requests()).cleanup).toEqual([]);
    }
    w.jellyfinWorld.keep = 20;
    await w.at(jellyfinTime + 8 * DAY);
    await w.settle();
    await w.tick();
    expect((await w.requests()).jellyfin).toEqual([]);
    expect((await w.status()).left_over).toBe(1);
    w.jellyfinWorld.in_use.clear();
    await w.at(jellyfinTime + 8 * DAY + 5 * MINUTE);
    await w.tick();
    expect((await w.requests()).jellyfin).toHaveLength(1);
    expect(w.made).toHaveBeenCalledTimes(9);
  });
});

describe('an answer that takes long', () => {
  const flush = async () => {
    for (let turn = 0; turn < 50; turn++) await new Promise((resolve) => setImmediate(resolve));
  };
  /** Jellyfin behind the real client. `answer` is what it says to the request for a backup. */
  function slowJellyfin(answer: (listed: JellyfinBackupManifest[]) => Promise<Response>) {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(evening);
    const listed: JellyfinBackupManifest[] = [];
    const seen: string[] = [];
    const transport: FetchTransport = async (url, init) => {
      const asked = `${init.method} ${new URL(url).pathname}`;
      seen.push(asked);
      if (asked === 'POST /Backup/Create') return answer(listed);
      if (asked === 'GET /Backup') return json(listed.map(native));
      if (asked === 'GET /ScheduledTasks') return json([{ Key: 'RefreshLibrary', State: 'Idle' }]);
      return json({ Id: jellyfinId, Version: '12.2.0' });
    };
    const count = (asked: string) => seen.filter((value) => value === asked).length;
    return { transport, listed, count };
  }
  const json = (value: unknown) =>
    new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } });
  const native = (value: JellyfinBackupManifest) => ({
    ServerVersion: value.server_version,
    BackupEngineVersion: value.backup_engine_version,
    DateCreated: value.created_at,
    Path: `/synthetic/backups/${value.name}`,
    Options: { Database: true, Metadata: false, Trickplay: false, Subtitles: false },
  });
  it('for 60 seconds still makes the backup our own, and it is cleaned up later', async () => {
    const jellyfin = slowJellyfin(
      (listed) =>
        new Promise((resolve) => {
          const backup = manifest();
          // The list names the file a little before the answer comes.
          setTimeout(() => listed.push(backup), 40_000);
          setTimeout(() => resolve(json(native(backup))), 60_000);
        }),
    );
    const w = await world({ transport: jellyfin.transport });
    w.jellyfinWorld.keep = 1;
    const cleaned: string[] = [];
    for (let night = 0; night < 4; night++) {
      await w.at(jellyfinTime + night * DAY);
      for (let turn = 0; turn < 4; turn++) {
        await vi.advanceTimersByTimeAsync(15_000);
        await flush();
        await w.tick();
      }
      await flush();
      await w.tick();
      await w.finishJellyfin();
      cleaned.push(
        ...(await w.requests()).cleanup.flatMap((request) =>
          request.backups.map((entry) => entry.manifest.name),
        ),
      );
    }
    expect(jellyfin.count('POST /Backup/Create')).toBe(4);
    expect((await w.status()).left_over).toBe(0);
    expect(cleaned).toEqual([jellyfin.listed[0]!.name]);
  });
  it('for ever ends as unknown, and is not asked for again', async () => {
    const jellyfin = slowJellyfin(() => new Promise(() => {}));
    const w = await world({ transport: jellyfin.transport });
    await w.at(jellyfinTime);
    expect(jellyfin.count('GET /Backup')).toBe(1);
    await vi.advanceTimersByTimeAsync(JELLYFIN_BACKUP_ANSWER_MS - 1000);
    await flush();
    await w.tick();
    // Still waiting for the answer, with the lock.
    expect(jellyfin.count('GET /Backup')).toBe(1);
    expect(w.imports.busy).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    await flush();
    await w.tick();
    expect(jellyfin.count('GET /Backup')).toBe(2);
    await w.at(jellyfinTime + JELLYFIN_BACKUP_WAIT_MS);
    expect(await w.status()).toMatchObject({
      attempt: { uncertain: true },
      code: 'result_unknown',
    });
    expect(w.imports.busy).toBe(false);
    for (const night of [1, 2]) await w.at(jellyfinTime + night * DAY);
    expect(jellyfin.count('POST /Backup/Create')).toBe(1);
  });
});

describe('a night that starts badly', () => {
  it('asks no backup of another Jellyfin at the saved address', async () => {
    const w = await world();
    w.jellyfinClient.systemInfo.mockResolvedValue({ Id: 'b'.repeat(32), Version: '12.2.0' });
    expect(await w.jellyfin.run()).toEqual({
      ok: false,
      refusal: { code: 'wrong_server', facts: { server: 'jellyfin' } },
    });
    await w.at(jellyfinTime);
    await w.at(jellyfinTime + 2 * MINUTE);
    expect(w.made).not.toHaveBeenCalled();
    expect((await w.status()).code).toBe('wrong_server');
  });
  it('looks at Jellyfin again a minute later when it did not answer and nothing was sent', async () => {
    const w = await world();
    w.jellyfinClient.jellyfinBackups.mockRejectedValueOnce(new MediaError('Unable to connect.'));
    await w.at(jellyfinTime);
    expect((await w.status()).next_run_at).toBe('2026-10-18T03:01:00.000Z');
    await w.at(jellyfinTime + MINUTE - 1000);
    expect(w.jellyfinClient.jellyfinBackups).toHaveBeenCalledOnce();
    expect(w.made).not.toHaveBeenCalled();
    await w.at(jellyfinTime + MINUTE);
    expect(w.made).toHaveBeenCalledOnce();
    expect((await w.status()).next_run_at).toBe('2026-10-19T03:00:00.000Z');
  });
  it('looks at Emby again a minute later when it did not answer and nothing was sent', async () => {
    const w = await world();
    w.embyClient.users.mockRejectedValueOnce(new MediaError('Unable to connect.'));
    await w.at(embyTime);
    expect((await w.emby.nightly()).emby_history.next_run_at).toBe('2026-10-18T05:01:00.000Z');
    await w.at(embyTime + MINUTE - 1000);
    expect(w.embyClient.users).toHaveBeenCalledOnce();
    expect((await w.requests()).emby).toEqual([]);
    await w.at(embyTime + MINUTE);
    expect((await w.requests()).emby).toHaveLength(1);
    expect((await w.emby.nightly()).emby_history.next_run_at).toBe('2026-10-19T05:00:00.000Z');
  });
  it('gives the night up after its hour', async () => {
    const w = await world();
    w.embyClient.systemInfo.mockRejectedValue(new MediaError('Unable to connect.'));
    w.jellyfinClient.systemInfo.mockRejectedValue(new MediaError('Unable to connect.'));
    await w.at(jellyfinTime);
    await w.at(embyTime);
    await w.at(embyTime + 61 * MINUTE);
    w.jellyfinClient.systemInfo.mockClear();
    w.embyClient.systemInfo.mockClear();
    await w.at(embyTime + 65 * MINUTE);
    expect(w.jellyfinClient.systemInfo).not.toHaveBeenCalled();
    expect(w.embyClient.systemInfo).not.toHaveBeenCalled();
  });
  it('keeps nothing in memory when the request for a backup cannot be saved', async () => {
    const w = await world();
    w.jellyfinState.refuse = (state) => state.backup_creation !== undefined;
    await w.at(jellyfinTime);
    expect(w.made).not.toHaveBeenCalled();
    expect(w.imports.busy).toBe(false);
    expect(await w.status()).toMatchObject({ attempt: null, running: false });
    w.jellyfinState.refuse = null;
    await w.at(jellyfinTime + MINUTE);
    expect(w.made).toHaveBeenCalledOnce();
  });
  it('goes on although the very first look could not be saved', async () => {
    const w = await world();
    await w.stop();
    w.jellyfinState.refuse = () => true;
    await expect(w.start()).rejects.toThrow('could not be saved');
    w.jellyfinState.refuse = null;
    vi.setSystemTime(jellyfinTime);
    await vi.waitFor(() => expect(w.made).toHaveBeenCalledOnce(), { timeout: 5000 });
  });
  it('is a success when only the tidying up after a good Emby import fails', async () => {
    const w = await world();
    const ids: string[] = [];
    for (const night of [0, 1]) {
      await w.at(embyTime + night * DAY);
      ids.push((await w.finishEmby()).id);
    }
    await w.at(embyTime + 2 * DAY);
    // The oldest copy cannot be removed: a folder with something in it is in its place.
    const stuck = join(w.shared, `${ids[0]!}.db.enc`);
    await rm(stuck);
    await mkdir(stuck);
    await writeFile(join(stuck, 'synthetic'), 'synthetic');
    const history = await w.finishEmby();
    expect(existsSync(stuck)).toBe(true);
    expect(await w.emby.ready()).toMatchObject({ ready: true, id: history.id });
    expect((await w.emby.nightly()).emby_history).toMatchObject({ code: null, running: false });
    expect(await w.emby.status()).toMatchObject({ last_outcome: 'succeeded' });
  });
});

describe('a good run by hand just before the night', () => {
  /** Asks for a backup by hand, and lets its answer and its import end at the times given. */
  async function byHand(w: World, begun: number, ended: number) {
    const answer = deferred<JellyfinBackupManifest>();
    w.made.mockReturnValueOnce(answer.promise);
    vi.setSystemTime(begun);
    await w.heartbeat();
    expect((await w.jellyfin.run()).ok).toBe(true);
    const backup = manifest(begun);
    w.listed.push(backup);
    await w.at(ended - 1000);
    answer.resolve(backup);
    await w.settle();
    await w.tick();
    vi.setSystemTime(ended);
    await w.finishJellyfin();
    return backup;
  }
  async function restOfTheHour(w: World) {
    for (let minute = 0; minute < 65; minute += 5) {
      const time = jellyfinTime + minute * MINUTE;
      if (time >= Date.now()) await w.at(time);
      await w.settle();
    }
  }
  it.each([
    ['02:55 to 03:04', -5, 4],
    ['02:00 to 02:01', -60, -59],
  ])('is the run of that night (%s)', async (_name, begun, ended) => {
    const w = await world();
    await byHand(w, jellyfinTime + begun * MINUTE, jellyfinTime + ended * MINUTE);
    expect((await w.status()).next_run_at).toBe('2026-10-19T03:00:00.000Z');
    await w.restart();
    await restOfTheHour(w);
    expect(w.made).toHaveBeenCalledOnce();
    expect((await w.status()).next_run_at).toBe('2026-10-19T03:00:00.000Z');
    await w.at(jellyfinTime + DAY);
    expect(w.made).toHaveBeenCalledTimes(2);
  });
  it.each([
    ['two hours', -120],
    ['an hour', -60],
  ])('is not, when it ended %s before', async (_name, ended) => {
    const w = await world();
    await byHand(w, jellyfinTime + (ended - 5) * MINUTE, jellyfinTime + ended * MINUTE);
    expect((await w.status()).next_run_at).toBe('2026-10-18T03:00:00.000Z');
    await restOfTheHour(w);
    expect(w.made).toHaveBeenCalledTimes(2);
  });
  it('is also that when the helper was away and the backup was only made', async () => {
    const w = await world({ helper: 'away' });
    await w.at(jellyfinTime - 5 * MINUTE);
    expect((await w.jellyfin.run()).ok).toBe(true);
    await w.settle();
    await w.tick();
    await restOfTheHour(w);
    expect(w.made).toHaveBeenCalledOnce();
  });
  it('stays that when a second run by hand in the same hour fails', async () => {
    const w = await world();
    await byHand(w, jellyfinTime - 5 * MINUTE, jellyfinTime + 4 * MINUTE);
    await w.at(jellyfinTime + 10 * MINUTE);
    expect((await w.jellyfin.run()).ok).toBe(true);
    await w.settle();
    await w.tick();
    await w.finishJellyfin({ bytes: 1 });
    await restOfTheHour(w);
    expect(w.made).toHaveBeenCalledTimes(2);
  });
  it('is not, when another Jellyfin was linked after it', async () => {
    const w = await world();
    await byHand(w, jellyfinTime - 15 * MINUTE, jellyfinTime - 10 * MINUTE);
    const other = 'b'.repeat(32);
    w.jellyfinWorld.connection = {
      ...w.jellyfinWorld.connection!,
      url: 'http://other-jellyfin.test:8096/',
      server_id: other as ServerId<'jellyfin'>,
    };
    w.jellyfinClient.systemInfo.mockResolvedValue({ Id: other, Version: '12.2.0' });
    await w.at(jellyfinTime - 5 * MINUTE);
    expect((await w.status()).next_run_at).toBe('2026-10-18T03:00:00.000Z');
    await w.at(jellyfinTime);
    expect(w.made).toHaveBeenCalledTimes(2);
  });
  it('is not, when a wrong clock says that it ends in the future', async () => {
    const w = await world();
    const ahead = jellyfinTime + DAY;
    await byHand(w, ahead - 15 * MINUTE, ahead - 10 * MINUTE);
    // The clock is put right.
    await w.at(jellyfinTime - MINUTE);
    expect((await w.status()).next_run_at).toBe('2026-10-18T03:00:00.000Z');
    await w.at(jellyfinTime);
    expect(w.made).toHaveBeenCalledTimes(2);
  });
  it('is not, when its import failed', async () => {
    const w = await world();
    await w.at(jellyfinTime - 5 * MINUTE);
    expect((await w.jellyfin.run()).ok).toBe(true);
    await w.settle();
    await w.tick();
    await w.finishJellyfin({ bytes: 1 });
    await w.at(jellyfinTime);
    expect(w.made).toHaveBeenCalledTimes(2);
  });
  it('is not, when an older backup was only read or found shortly before', async () => {
    const kept = await world({ helper: 'away' });
    expect((await kept.jellyfin.run()).ok).toBe(true);
    await kept.settle();
    await kept.tick();
    kept.helper('current');
    await kept.at(jellyfinTime - 10 * MINUTE);
    await kept.finishJellyfin();
    await kept.at(jellyfinTime);
    expect(kept.made).toHaveBeenCalledTimes(2);

    vi.setSystemTime(evening);
    const lost = await world();
    lost.made.mockRejectedValueOnce(new MediaError('Jellyfin request timed out.'));
    expect((await lost.jellyfin.run()).ok).toBe(true);
    await lost.settle();
    await lost.at(evening + JELLYFIN_BACKUP_WAIT_MS);
    lost.listed.push(manifest(evening));
    await lost.at(jellyfinTime - 10 * MINUTE);
    await lost.finishJellyfin();
    await lost.at(jellyfinTime);
    expect(lost.made).toHaveBeenCalledTimes(2);
  });
});

describe('protections of the Jellyfin backups', () => {
  it('never cleans up a backup whose copy is still kept', async () => {
    const w = await world();
    w.jellyfinWorld.keep = 1;
    for (const night of [0, 1]) {
      await w.at(jellyfinTime + night * DAY);
      await w.settle();
      await w.tick();
      await w.finishJellyfin();
      expect((await w.requests()).cleanup).toEqual([]);
    }
  });
  it('never takes a backup from before the request for the one it asked for', async () => {
    const w = await world();
    w.listed.push(manifest(jellyfinTime - 30_000));
    await loseAnswer(w);
    await w.at(jellyfinTime + MINUTE);
    expect((await w.requests()).jellyfin).toEqual([]);
    expect(await w.status()).toMatchObject({
      attempt: { uncertain: false },
      last_made_at: null,
      left_over: 0,
    });
  });
  it('takes the lock back at a restart while a clean-up is under way', async () => {
    const w = await world();
    const [backup] = ownedBackups(1);
    const saved = w.jellyfinState.saved();
    w.jellyfinState.save({
      ...saved,
      backup_cleanup: {
        ...saved.backup_cleanup,
        pending: {
          purpose: 'jellyfin_backup_cleanup',
          id: randomUUID(),
          requested_at: new Date().toISOString(),
          binding,
          backups: [{ manifest: backup!.manifest, fingerprint: backup!.fingerprint! }],
        },
      },
    });
    await w.restart();
    expect(w.imports.busy).toBe(true);
    expect(await w.emby.run()).toMatchObject({ ok: false, refusal: { code: 'busy' } });
  });
  it('keeps a file that work begins to use while another one is removed', async () => {
    const w = await world();
    const files: string[] = [];
    for (const night of [0, 1, 2, 3]) {
      await w.at(jellyfinTime + night * DAY);
      await w.settle();
      await w.tick();
      const { id } = await w.finishJellyfin();
      files.push(id);
      w.jellyfinWorld.in_use.add(id as FileId);
    }
    const path = (id: string) => join(w.shared, `${destinationCatalogPrefix(id)}.db.enc`);
    const [oldest, next] = files as [string, string];
    // Work takes the oldest one at the moment the other is gone.
    Object.defineProperty(w.jellyfinWorld, 'in_use', {
      get: () => new Set(existsSync(path(next)) ? [] : [oldest]),
    });
    await w.tick();
    expect(existsSync(path(next))).toBe(false);
    expect(existsSync(path(oldest))).toBe(true);
  });
});
