import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DestinationCatalogs, type JellyfinBackupState } from '../server/destination-catalogs.js';
import {
  DESTINATION_CATALOG_RECOVERY_DEADLINE,
  destinationCatalogPrefix,
  type DestinationCatalogRequest,
  type DestinationCatalogResult,
  type DestinationCatalogDiagnostic,
} from '../server/destination-catalog-files.js';
import {
  encryptDatabase,
  readEnvelope,
  snapshotKey,
  writeEnvelope,
} from '../server/snapshot-files.js';
import * as snapshotFiles from '../server/snapshot-files.js';
import { snapshotProcess } from '../server/snapshot-process.js';
import type { EmbyHistory, FileId } from '../server/contracts.js';
import type { ServerId, TimeOfDay } from '../server/http/answers.js';
import type { MediaAPI, MediaItem } from '../server/media.js';
import { ImportCoordinator } from '../server/daily-import-schedule.js';
import { memoryState, nightlyInputs, nightlyWorld } from './fixtures/nightly.js';

vi.mock('../server/snapshot-process.js', () => ({ snapshotProcess: vi.fn() }));
const worker = vi.mocked(snapshotProcess);
const serverId = 'a'.repeat(32);
const resources: Array<{ manager: DestinationCatalogs; directory: string }> = [];
const item: MediaItem = { Id: 'b'.repeat(32), Type: 'Movie', ProviderIds: { Tmdb: 'synthetic-1' } };
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
beforeEach(() => {
  worker.mockReset();
  worker.mockResolvedValue([item]);
  vi.stubEnv('JELLYPORT_JELLYFIN_CATALOG_MODE', undefined);
  vi.stubEnv('TZ', 'Etc/UTC');
});

describe('Jellyfin daily backup import schedule', () => {
  // An observe-only start asks Jellyfin for no backup, so its night only reads the newest one. That
  // makes these the old import-only scenarios. A night that makes a backup is in
  // `jellyfin-backup-schedule.test.ts`.
  const nightly = (imports?: ImportCoordinator, at: TimeOfDay = { hour: 3, minute: 0 }) =>
    fixture({ imports, at, observe_only: true });
  it('starts a daily import through the actual background timer', async () => {
    vi.setSystemTime(new Date('2026-10-09T02:59:00Z'));
    const f = await fixture({
      at: { hour: 3, minute: 0 },
      observe_only: true,
      keepTimer: true,
    });
    await f.heartbeat();
    expect(f.factory).not.toHaveBeenCalled();
    vi.setSystemTime(new Date('2026-10-09T02:59:59Z'));
    await f.heartbeat();
    vi.setSystemTime(new Date('2026-10-09T03:00:01Z'));
    await vi.waitFor(
      async () => {
        expect((await readdir(f.shared)).filter((name) => name.endsWith('.request'))).toHaveLength(
          1,
        );
      },
      { timeout: 5000, interval: 20 },
    );
    expect(f.factory).toHaveBeenCalledOnce();
    expect((await f.manager.status()).last_outcome).toBe('running');
  });
  it('reports preparation interrupted across restart when no helper request had been saved', async () => {
    const f = await fixture();
    const good = await f.complete();
    f.state.save({ ...f.state.saved(), last_outcome: 'running', last_finished_at: null });
    await f.restart();
    expect(await f.manager.status()).toMatchObject({
      running: false,
      last_outcome: 'interrupted',
      record: { id: good.id, backup_created_at: good.backup_created_at },
    });
    expect(f.factory).toHaveBeenCalledOnce();
  });
  it('takes the time and the zone from its arguments on every look', async () => {
    vi.setSystemTime(new Date('2026-10-09T02:00:00Z'));
    vi.stubEnv('TZ', 'America/New_York');
    const f = await nightly(undefined, { hour: 4, minute: 15 });
    expect((await f.manager.status()).next_run_at).toBe('2026-10-09T08:15:00.000Z');
    f.world.at = { hour: 5, minute: 0 };
    expect((await f.manager.nightly()).jellyfin).toMatchObject({
      at: { hour: 5, minute: 0 },
      next_run_at: '2026-10-09T09:00:00.000Z',
    });
    vi.stubEnv('TZ', 'Etc/UTC');
    expect((await f.manager.status()).next_run_at).toBe('2026-10-09T05:00:00.000Z');
    f.world.connection = null;
    expect((await f.manager.status()).next_run_at).toBeNull();
    expect(f.factory).not.toHaveBeenCalled();
  });
  it('runs the real encrypted request workflow once and recovers its active owner across restart', async () => {
    vi.setSystemTime(new Date('2026-10-09T02:00:00Z'));
    const imports = new ImportCoordinator();
    const f = await nightly(imports);
    vi.setSystemTime(new Date('2026-10-09T03:20:00Z'));
    await f.heartbeat();
    await f.tick();
    const names = (await readdir(f.shared)).filter((name) => name.endsWith('.request'));
    expect(names).toHaveLength(1);
    const request = await readEnvelope<DestinationCatalogRequest>(join(f.shared, names[0]!), f.key);
    expect(await f.manager.status()).toMatchObject({
      running: true,
      last_outcome: 'running',
      last_finished_at: null,
    });
    await f.restart();
    expect(f.factory).toHaveBeenCalledOnce();
    expect(imports.busy).toBe(true);
    await f.finish(request);
    expect(await f.manager.status()).toMatchObject({
      running: false,
      last_outcome: 'succeeded',
      record: { id: request.id },
    });
    expect(imports.busy).toBe(false);
    await f.tick();
    expect(f.factory).toHaveBeenCalledOnce();
  });
  it('records unavailable-helper failure once without automatically retrying that daily occurrence', async () => {
    vi.setSystemTime(new Date('2026-10-09T02:00:00Z'));
    const imports = new ImportCoordinator();
    const f = await nightly(imports);
    vi.setSystemTime(new Date('2026-10-09T03:20:00Z'));
    await f.tick();
    expect(await f.manager.status()).toMatchObject({
      running: false,
      last_outcome: 'failed',
      last_attempt_at: '2026-10-09T03:20:00.000Z',
      last_finished_at: '2026-10-09T03:20:00.000Z',
      next_run_at: '2026-10-10T03:00:00.000Z',
    });
    expect(imports.busy).toBe(false);
    await f.heartbeat();
    await f.restart();
    await f.tick();
    expect(f.factory).not.toHaveBeenCalled();
    expect((await f.manager.status()).last_outcome).toBe('failed');
  });
  it('keeps the daily claim monotonic when an edit targets yesterday across midnight', async () => {
    vi.setSystemTime(new Date('2026-10-08T23:00:00Z'));
    const f = await nightly(undefined, { hour: 0, minute: 5 });
    vi.setSystemTime(new Date('2026-10-09T00:06:00Z'));
    await f.heartbeat();
    await f.tick();
    const name = (await readdir(f.shared)).find((name) => name.endsWith('.request'))!;
    await f.finish(await readEnvelope<DestinationCatalogRequest>(join(f.shared, name), f.key));
    expect(f.factory).toHaveBeenCalledOnce();

    // At 00:10, 23:30 refers to yesterday within catch-up, not another allowed run.
    vi.setSystemTime(new Date('2026-10-09T00:10:00Z'));
    f.world.at = { hour: 23, minute: 30 };
    await f.heartbeat();
    await f.tick();
    expect(f.factory).toHaveBeenCalledOnce();
    expect((await f.manager.status()).next_run_at).toBe('2026-10-10T23:30:00.000Z');

    f.world.at = { hour: 0, minute: 15 };
    vi.setSystemTime(new Date('2026-10-09T00:15:00Z'));
    await f.heartbeat();
    await f.tick();
    expect(f.factory).toHaveBeenCalledOnce();
    await f.restart();
    expect(f.factory).toHaveBeenCalledOnce();
    vi.setSystemTime(new Date('2026-10-10T00:15:00Z'));
    await f.heartbeat();
    await f.tick();
    expect(f.factory).toHaveBeenCalledTimes(2);
  });
  it('defers while another import owns the helper without claiming or queueing the occurrence', async () => {
    vi.setSystemTime(new Date('2026-10-09T02:00:00Z'));
    const imports = new ImportCoordinator();
    const f = await nightly(imports);
    imports.restore('emby:synthetic-running');
    vi.setSystemTime(new Date('2026-10-09T03:20:00Z'));
    await f.heartbeat();
    await f.tick();
    expect((await f.manager.status()).next_run_at).toBe('2026-10-09T03:00:00.000Z');
    expect(f.factory).not.toHaveBeenCalled();
    await expect(f.manager.refresh()).rejects.toThrow('already running');
    imports.release('emby:synthetic-running');
    await f.tick();
    expect(f.factory).toHaveBeenCalledOnce();
  });
  it('does not replay a missed run after a manual import', async () => {
    vi.setSystemTime(new Date('2026-10-09T02:00:00Z'));
    const f = await nightly();
    vi.setSystemTime(new Date('2026-10-09T04:00:00Z'));
    await f.heartbeat();
    await f.tick();
    expect(f.factory).not.toHaveBeenCalled();
    const imported = await f.complete();
    expect((await f.manager.status()).last_finished_at).toBe(imported.finished_at);
    expect((await f.manager.status()).next_run_at).toBe('2026-10-10T03:00:00.000Z');
  });
  it('lets a manual import spanning the schedule satisfy the occurrence without a duplicate import', async () => {
    vi.setSystemTime(new Date('2026-10-09T02:00:00Z'));
    const f = await nightly();
    vi.setSystemTime(new Date('2026-10-09T02:59:00Z'));
    const request = await f.request();
    vi.setSystemTime(new Date('2026-10-09T03:01:00Z'));
    await f.heartbeat();
    await f.finish(request);
    await f.tick();
    expect(f.factory).toHaveBeenCalledOnce();
    expect((await f.manager.status()).next_run_at).toBe('2026-10-10T03:00:00.000Z');
  });
  it('contains lookup failures and interrupted results while preserving the last valid catalog', async () => {
    const imports = new ImportCoordinator();
    const f = await fixture({ imports });
    const good = await f.complete();
    f.client.systemInfo.mockRejectedValueOnce(new Error('synthetic-private-diagnostic'));
    await expect(f.manager.refresh()).rejects.toThrow();
    expect(await f.manager.status()).toMatchObject({
      last_outcome: 'failed',
      record: { id: good.id },
    });
    expect(JSON.stringify(await f.manager.status())).not.toContain('synthetic-private-diagnostic');
    expect(imports.busy).toBe(false);
    await f.finish(await f.request(), {
      ok: false,
      error: 'Jellyfin backup import was interrupted.',
    });
    expect(await f.manager.status()).toMatchObject({
      last_outcome: 'interrupted',
      record: { id: good.id, backup_created_at: good.backup_created_at },
    });
    expect(imports.busy).toBe(false);
  });
  it.each([false, true])(
    'reports conditional failure retention with a previous Jellyfin catalog: %s',
    async (retained) => {
      const f = await fixture();
      const good = retained ? await f.complete() : undefined;
      await f.finish(await f.request(), { ok: false, error: 'Synthetic backup import failed.' });
      expect(await f.manager.status()).toMatchObject({
        running: false,
        last_outcome: 'failed',
        usable: retained,
        record: good ? { id: good.id, backup_created_at: good.backup_created_at } : null,
        error_code: 'backup_invalid',
        last_error: expect.stringContaining('completed database backup'),
      });
      await f.restart();
      expect((await f.manager.status()).record?.id).toBe(good?.id);
      expect(await f.manager.ready()).toMatchObject(
        good ? { ready: true, id: good.id } : { ready: false, reason: 'file_unreadable' },
      );
    },
  );
});
describe('safe Jellyfin import diagnostics', () => {
  const observation = (at: string): DestinationCatalogDiagnostic => ({
    stage: 'reading_items',
    started_at: at,
    updated_at: at,
    source_rows: 10,
    provider_rows: 0,
    items: 9,
    keys: 0,
    bytes: 0,
  });
  it('prunes old orphan observations while keeping recent and active attempts', async () => {
    const f = await fixture();
    const active = await f.request();
    const stale = join(f.shared, `${destinationCatalogPrefix(randomUUID())}.progress`);
    const recent = join(f.shared, `${destinationCatalogPrefix(randomUUID())}.progress`);
    const owned = join(f.shared, `${destinationCatalogPrefix(active.id)}.progress`);
    for (const path of [stale, recent, owned]) await writeFile(path, 'synthetic observation');
    const old = new Date(Date.now() - 61_000);
    await utimes(stale, old, old);
    await utimes(owned, old, old);
    await f.tick();
    await expect(stat(stale)).rejects.toThrow();
    expect((await stat(recent)).isFile()).toBe(true);
    expect((await stat(owned)).isFile()).toBe(true);
    expect((await f.manager.status()).running).toBe(true);
  });
  it('accepts only authenticated progress bound to the active attempt and retains it across restart', async () => {
    const f = await fixture();
    const request = await f.request();
    const diagnostic = observation(request.requested_at);
    const path = join(f.shared, `${destinationCatalogPrefix(request.id)}.progress`);
    await writeEnvelope(path, { ...request, diagnostic }, f.key);
    await f.tick();
    expect((await f.manager.status()).diagnostic).toEqual(diagnostic);
    for (const progress of [
      { ...request, id: randomUUID(), diagnostic },
      {
        ...request,
        requested_at: new Date(Date.parse(request.requested_at) - 1).toISOString(),
        diagnostic,
      },
      { ...request, binding: { ...request.binding, server_id: 'f'.repeat(32) }, diagnostic },
      { ...request, diagnostic: { ...diagnostic, private_path: '/synthetic-private/path' } },
      { ...request, diagnostic: { ...diagnostic, items: 2_000_001 } },
      {
        ...request,
        diagnostic: { ...diagnostic, updated_at: new Date(Date.now() + 120_000).toISOString() },
      },
    ]) {
      await writeEnvelope(path, progress, f.key);
      await f.tick();
      expect(await f.manager.status()).toMatchObject({
        running: true,
        last_outcome: 'running',
        diagnostic,
      });
    }
    await writeFile(path, Buffer.from('unauthenticated synthetic observation'));
    await f.tick();
    expect((await f.manager.status()).diagnostic).toEqual(diagnostic);
    await f.restart();
    expect((await f.manager.status()).diagnostic).toEqual(diagnostic);
    expect((await f.manager.status()).last_outcome).toBe('running');
  });
  it.each([false, true])(
    'preserves the safe expired-backup cause and diagnostic without adopting or leaking failed output (retained=%s)',
    async (retained) => {
      const f = await fixture();
      const good = retained ? await f.complete() : undefined;
      const request = await f.request();
      const diagnostic = {
        ...observation(request.requested_at),
        stage: 'validating_backup' as const,
        items: 0,
        source_rows: 0,
      };
      const failed = await f.finish(request, {
        ok: false,
        error_code: 'backup_expired',
        diagnostic,
        error: '/synthetic-private/path synthetic-secret-token',
      });
      const status = await f.manager.status();
      expect(status).toMatchObject({
        running: false,
        last_outcome: 'failed',
        error_code: 'backup_expired',
        diagnostic,
      });
      expect(status.last_error).toContain('48 hours');
      expect(JSON.stringify(status)).not.toMatch(/synthetic-private|synthetic-secret/);
      expect(status.record?.id).toBe(good?.id);
      for (const suffix of ['progress', 'result', 'db.enc'])
        await expect(
          stat(join(f.shared, `${destinationCatalogPrefix(failed.id)}.${suffix}`)),
        ).rejects.toThrow();
      await f.restart();
      expect(await f.manager.status()).toMatchObject({
        error_code: 'backup_expired',
        diagnostic,
        last_outcome: 'failed',
      });
      expect((await f.manager.status()).record?.id).toBe(good?.id);
    },
  );
  it('retains the import lease after five minutes and throughout legal helper delay before accepting success', async () => {
    vi.setSystemTime(new Date('2026-10-18T12:00:00Z'));
    const imports = new ImportCoordinator();
    const f = await fixture({ imports });
    const request = await f.request();
    const requested = Date.parse(request.requested_at);
    const helperStarted = new Date(requested + 5 * 60_000 - 1).toISOString();
    for (const elapsed of [6 * 60_000 + 1, 36 * 60_000 - 1]) {
      vi.setSystemTime(new Date(requested + elapsed));
      await f.heartbeat();
      const diagnostic = {
        ...observation(helperStarted),
        updated_at: new Date().toISOString(),
      };
      await writeEnvelope(
        join(f.shared, `${destinationCatalogPrefix(request.id)}.progress`),
        { ...request, diagnostic },
        f.key,
      );
      await f.tick();
      expect(await f.manager.status()).toMatchObject({
        running: true,
        last_outcome: 'running',
        error_code: null,
        record: null,
        diagnostic,
      });
      expect(imports.busy).toBe(true);
      expect(imports.acquire('synthetic-overlapping-import')).toBe(false);
      await expect(f.manager.refresh()).rejects.toThrow('already running');
    }
    await f.finish(request, { started_at: helperStarted });
    expect(await f.manager.status()).toMatchObject({
      running: false,
      last_outcome: 'succeeded',
      error_code: null,
      record: { id: request.id },
    });
    expect(imports.busy).toBe(false);
    expect(f.factory).toHaveBeenCalledOnce();
  });
  it('does not let fresh progress extend the absolute recovery deadline or replace the last saved catalog', async () => {
    vi.setSystemTime(new Date('2026-10-18T12:00:00Z'));
    const imports = new ImportCoordinator();
    const f = await fixture({ imports });
    const good = await f.complete();
    const request = await f.request();
    expect(DESTINATION_CATALOG_RECOVERY_DEADLINE).toBe(36 * 60_000);
    vi.setSystemTime(new Date(Date.now() + DESTINATION_CATALOG_RECOVERY_DEADLINE + 1));
    await f.heartbeat();
    const diagnostic = {
      ...observation(request.requested_at),
      updated_at: new Date().toISOString(),
    };
    await writeEnvelope(
      join(f.shared, `${destinationCatalogPrefix(request.id)}.progress`),
      { ...request, diagnostic },
      f.key,
    );
    await f.tick();
    expect(await f.manager.status()).toMatchObject({
      running: false,
      last_outcome: 'failed',
      error_code: 'timeout',
      record: { id: good.id },
      diagnostic,
    });
    expect(imports.busy).toBe(false);
    expect((await f.manager.status()).last_attempt_at).toBe(request.requested_at);
    await expect(
      stat(join(f.shared, `${destinationCatalogPrefix(request.id)}.progress`)),
    ).rejects.toThrow();
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const resource of resources.splice(0)) {
    await resource.manager.stop();
    await rm(resource.directory, { recursive: true, force: true });
  }
  vi.unstubAllEnvs();
  vi.useRealTimers();
});
/** Twelve hours from now, so that no test meets the nightly run by chance. */
const farFromNow = (): TimeOfDay => ({ hour: (new Date().getUTCHours() + 12) % 24, minute: 0 });
async function fixture(
  options: {
    imports?: ImportCoordinator;
    at?: TimeOfDay;
    observe_only?: boolean;
    keepTimer?: boolean;
  } = {},
) {
  const { imports } = options;
  const directory = await mkdtemp(join(tmpdir(), 'jellyport-synthetic-destination-catalogs-'));
  const shared = join(directory, 'shared');
  vi.stubEnv('JELLYPORT_SNAPSHOT_DIR', shared);
  const state = memoryState<JellyfinBackupState>();
  const world = nightlyWorld<'jellyfin'>(
    { url: 'http://jellyfin.test:8096/', key: 'synthetic-private-key', server_id: serverId },
    { at: options.at ?? farFromNow(), observe_only: options.observe_only },
  );
  const client = {
    systemInfo: vi.fn<MediaAPI['systemInfo']>(async () => ({ Id: serverId, Version: '12.2.0' })),
    close: vi.fn(async () => {}),
  };
  const factory = vi.fn(() => client as unknown as MediaAPI);
  let manager = new DestinationCatalogs(nightlyInputs(world, state), {
    clientFactory: factory,
    imports,
  });
  const resource = { manager, directory };
  resources.push(resource);
  await manager.start();
  if (!options.keepTimer)
    clearInterval((manager as unknown as { timer: ReturnType<typeof setInterval> }).timer);
  const key = await snapshotKey(shared);
  async function heartbeat(updatedAt = new Date(Date.now()).toISOString()) {
    await writeEnvelope(
      join(shared, 'helper.status'),
      { version: 1, jellyfin_catalog_enabled: true, updated_at: updatedAt },
      key,
    );
  }
  async function tick() {
    await (manager as unknown as { tick(): Promise<void> }).tick();
  }
  async function request() {
    await heartbeat();
    await manager.refresh();
    const name = (await readdir(shared)).find((name) => name.endsWith('.request'))!;
    return readEnvelope<DestinationCatalogRequest>(join(shared, name), key);
  }
  async function finish(
    requested: DestinationCatalogRequest,
    override: Partial<DestinationCatalogResult> = {},
    file: 'valid' | 'missing' | 'truncate' | 'symlink' = 'valid',
  ) {
    const plaintext = `synthetic-neutral-catalog-${requested.id}`;
    const raw = join(directory, `${requested.id}.raw`),
      encrypted = join(shared, `${destinationCatalogPrefix(requested.id)}.db.enc`);
    await writeFile(raw, plaintext);
    if (file !== 'missing') await encryptDatabase(raw, encrypted, key, requested.id);
    if (file === 'truncate') await writeFile(encrypted, Buffer.alloc(3));
    if (file === 'symlink') {
      await rm(encrypted);
      await symlink(raw, encrypted);
    }
    const completed: DestinationCatalogResult = {
      ...requested,
      ok: true,
      started_at: new Date(Date.now()).toISOString(),
      finished_at: new Date(Date.now()).toISOString(),
      bytes: Buffer.byteLength(plaintext),
      items: 1,
      keys: 1,
      backup_created_at: new Date(Date.now() - 3600000).toISOString(),
      backup_fingerprint: createHash('sha256').update(requested.id).digest('hex'),
      server_version: '12.2.0.0',
      backup_engine_version: '0.2.0',
      projection_format: 1,
      ...override,
    };
    await writeEnvelope(
      join(shared, `${destinationCatalogPrefix(requested.id)}.result`),
      completed,
      key,
    );
    await rm(join(shared, `${destinationCatalogPrefix(requested.id)}.request`), { force: true });
    await tick();
    return completed;
  }
  async function complete(override: Partial<DestinationCatalogResult> = {}) {
    return finish(await request(), override);
  }
  const pin = (id: string) => world.in_use.add(id as FileId);
  async function restart() {
    await manager.stop();
    manager = new DestinationCatalogs(nightlyInputs(world, state), {
      clientFactory: factory,
      imports,
    });
    resource.manager = manager;
    await manager.start();
    clearInterval((manager as unknown as { timer: ReturnType<typeof setInterval> }).timer);
  }
  return {
    directory,
    shared,
    state,
    world,
    key,
    client,
    factory,
    get manager() {
      return manager;
    },
    heartbeat,
    tick,
    request,
    finish,
    complete,
    pin,
    restart,
  };
}
async function read(
  f: Awaited<ReturnType<typeof fixture>>,
  id: string,
  source: MediaItem[] = [item],
  signal?: AbortSignal,
) {
  return f.manager.candidates(id, source, [], signal);
}

describe('saved destination catalog manager', () => {
  it('has no file before the first helper heartbeat, whatever the mode variable says', async () => {
    for (const mode of [undefined, '', 'backup']) {
      vi.stubEnv('JELLYPORT_JELLYFIN_CATALOG_MODE', mode);
      const f = await fixture();
      expect(await f.manager.status()).toMatchObject({
        configured: true,
        available: false,
        usable: false,
        record: null,
      });
      expect(await f.manager.ready()).toEqual({
        ready: false,
        reason: 'helper_missing',
        last_good_at: null,
      });
      await f.heartbeat('invalid');
      expect((await f.manager.status()).available).toBe(false);
      await f.heartbeat();
      expect(await f.manager.ready()).toMatchObject({ ready: false, reason: 'no_file' });
    }
  });
  it('rejects invalid explicit modes at construction without exposing their content', async () => {
    const f = await fixture();
    vi.stubEnv('JELLYPORT_JELLYFIN_CATALOG_MODE', 'live');
    expect(
      () => new DestinationCatalogs(nightlyInputs(f.world, f.state), { clientFactory: f.factory }),
    ).toThrow('must be backup or unset');
  });
  it('adopts a complete bound encrypted record and preserves it through restart or helper downtime', async () => {
    const f = await fixture();
    const record = await f.complete();
    await f.restart();
    await rm(join(f.shared, 'helper.status'));
    expect(await f.manager.status()).toMatchObject({
      configured: true,
      available: false,
      usable: true,
      record: { id: record.id, backup_created_at: record.backup_created_at },
    });
    expect(await f.manager.ready()).toEqual({
      ready: true,
      id: record.id,
      fingerprint: record.backup_fingerprint,
      made_at: record.backup_created_at,
      import_began_at: record.requested_at,
    });
    expect(await f.manager.metadata(record.id)).toMatchObject({
      id: record.id,
      server_version: '12.2.0.0',
      observed_server_version: '12.2.0',
    });
    f.world.connection = {
      ...f.world.connection!,
      server_id: 'f'.repeat(32) as ServerId<'jellyfin'>,
    };
    await expect(f.manager.metadata(record.id)).rejects.toThrow('pinned Jellyfin catalog');
    expect(await f.manager.ready()).toMatchObject({ ready: false, reason: 'wrong_server' });
    expect(worker).not.toHaveBeenCalled();
  });
  it('retains a usable catalog and flags replaced servers or missing files', async () => {
    const f = await fixture();
    const record = await f.complete();
    f.factory.mockClear();
    expect(await f.manager.status()).toMatchObject({ usable: true });
    const linked = f.world.connection!;
    f.world.connection = { ...linked, server_id: 'f'.repeat(32) as ServerId<'jellyfin'> };
    expect(await f.manager.status()).toMatchObject({ usable: false });
    // Jellyfin writes the same ID in either case.
    f.world.connection = { ...linked, server_id: serverId.toUpperCase() as ServerId<'jellyfin'> };
    expect(await f.manager.status()).toMatchObject({ usable: true });
    f.world.connection = { ...linked, url: 'http://elsewhere.test:8096' };
    expect(await f.manager.ready()).toMatchObject({ ready: false, reason: 'no_file' });
    f.world.connection = linked;
    await rm(join(f.shared, `${destinationCatalogPrefix(record.id)}.db.enc`));
    expect(await f.manager.status()).toMatchObject({ usable: false, record: { id: record.id } });
    expect(f.factory).not.toHaveBeenCalled();
  });
  it('adopts and reads a legacy-shaped catalog without any release metadata', async () => {
    const f = await fixture();
    f.client.systemInfo.mockResolvedValue({ Id: serverId });
    const request = await f.request();
    expect(request.binding).not.toHaveProperty('version');
    const record = await f.finish(request, {
      server_version: undefined,
      backup_engine_version: undefined,
    });
    await f.restart();
    const status = await f.manager.status();
    expect(status).toMatchObject({ usable: true, record: { id: record.id } });
    expect(status.record).not.toHaveProperty('server_version');
    expect(status.record).not.toHaveProperty('backup_engine_version');
    expect(status.record).not.toHaveProperty('observed_server_version');
    expect(await f.manager.ready()).toMatchObject({ ready: true, id: record.id });
    expect(await read(f, record.id)).toEqual([item]);
  });
  it.each(['missing', 'truncate', 'symlink'] as const)(
    'rejects %s encrypted output before adoption and cleans unused files',
    async (file) => {
      const f = await fixture();
      const good = await f.complete();
      const rejected = await f.finish(await f.request(), {}, file);
      expect((await f.manager.status()).record?.id).toBe(good.id);
      expect((await f.manager.status()).last_error).toContain('could not be validated');
      for (const suffix of ['result', 'db.enc'])
        await expect(
          stat(join(f.shared, `${destinationCatalogPrefix(rejected.id)}.${suffix}`)),
        ).rejects.toMatchObject({ code: 'ENOENT' });
    },
  );
  it('deduplicates unchanged imports without renewing the original age and removes duplicate output', async () => {
    const f = await fixture();
    const first = await f.complete();
    const duplicate = await f.complete({
      backup_fingerprint: first.backup_fingerprint,
      backup_created_at: new Date(Date.parse(first.backup_created_at!) + 1000).toISOString(),
    });
    expect(await f.manager.status()).toMatchObject({
      last_error: null,
      record: { id: first.id, backup_created_at: first.backup_created_at },
    });
    await expect(
      stat(join(f.shared, `${destinationCatalogPrefix(duplicate.id)}.db.enc`)),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('adopts a new projection format for the same backup without refreshing its age', async () => {
    const f = await fixture();
    const legacy = await f.complete({ projection_format: 1 });
    const upgraded = await f.complete({
      projection_format: 2,
      backup_fingerprint: legacy.backup_fingerprint,
      backup_created_at: legacy.backup_created_at,
    });
    expect((await f.manager.status()).record?.id).toBe(upgraded.id);
    expect(await f.manager.metadata(upgraded.id)).toMatchObject({
      projection_format: 2,
      backup_created_at: legacy.backup_created_at,
    });
    await f.restart();
    expect(await f.manager.ready()).toMatchObject({ ready: true, id: upgraded.id });
  });
  it('keeps the newer projection when an outdated helper returns an older format', async () => {
    const f = await fixture();
    const current = await f.complete({ projection_format: 2 });
    await f.complete({
      projection_format: 1,
      backup_created_at: new Date(Date.parse(current.backup_created_at!) + 1000).toISOString(),
    });
    expect((await f.manager.status()).record?.id).toBe(current.id);
    expect((await f.manager.status()).last_error).toContain('older Jellyfin catalog format');
  });
  it('rejects a changed projection format on an already pinned generation', async () => {
    const f = await fixture();
    const record = await f.complete({ projection_format: 1 });
    await writeEnvelope(
      join(f.shared, `${destinationCatalogPrefix(record.id)}.result`),
      { ...record, projection_format: 2 },
      f.key,
    );
    await expect(read(f, record.id)).rejects.toThrow('changed or incompatible');
    expect(worker).not.toHaveBeenCalled();
  });
  it('preserves only validated worker membership and strips forged source membership', async () => {
    const f = await fixture();
    const record = await f.complete({ projection_format: 2 });
    const membership = ['a'.repeat(32)];
    const JellyportLibraryConfigHash = 'b'.repeat(64);
    worker.mockResolvedValueOnce([
      {
        ...item,
        JellyportLibraryIds: membership,
        JellyportLibraryConfigHash,
        UserData: { Played: true },
        Secret: 'private',
      },
    ]);
    await expect(
      read(f, record.id, [{ ...item, JellyportLibraryIds: ['forged'] }]),
    ).resolves.toEqual([{ ...item, JellyportLibraryIds: membership, JellyportLibraryConfigHash }]);
    expect((worker.mock.calls[0]![0] as { source: MediaItem[] }).source).toEqual([item]);
  });
  it.each([
    null,
    'not-an-array',
    ['invalid'],
    ['a'.repeat(32), 'a'.repeat(32)],
    Array(1001).fill('a'.repeat(32)),
  ])(
    'rejects malformed worker membership before returning candidates (%j)',
    async (JellyportLibraryIds) => {
      const f = await fixture();
      const record = await f.complete({ projection_format: 2 });
      worker.mockResolvedValueOnce([
        { ...item, JellyportLibraryIds, JellyportLibraryConfigHash: 'b'.repeat(64) },
      ]);
      await expect(read(f, record.id)).rejects.toThrow('library membership is invalid');
    },
  );
  it.each([undefined, null, '', 'invalid', 'b'.repeat(65)])(
    'rejects incomplete or forged configuration provenance (%j)',
    async (JellyportLibraryConfigHash) => {
      const f = await fixture();
      const record = await f.complete({ projection_format: 2 });
      worker.mockResolvedValueOnce([
        { ...item, JellyportLibraryIds: ['a'.repeat(32)], JellyportLibraryConfigHash },
      ]);
      await expect(read(f, record.id)).rejects.toThrow('invalid');
    },
  );
  it('rejects rollback, expired and future captures while preserving the last good record', async () => {
    const f = await fixture();
    const first = await f.complete();
    await f.complete({
      backup_created_at: new Date(Date.parse(first.backup_created_at!) - 1000).toISOString(),
    });
    expect((await f.manager.status()).last_error).toContain('older');
    for (const age of [-49 * 3600000, 120000]) {
      await f.complete({ backup_created_at: new Date(Date.now() + age).toISOString() });
      expect((await f.manager.status()).record?.id).toBe(first.id);
      expect((await f.manager.status()).error_code).toBe(
        age < 0 ? 'backup_expired' : 'backup_future',
      );
      expect((await f.manager.status()).last_error).toContain('backup');
    }
  });
  it('retains pinned generations and refuses clearing while a job needs one', async () => {
    const f = await fixture();
    const first = await f.complete();
    f.pin(first.id);
    await f.complete();
    await f.complete();
    expect(await f.manager.metadata(first.id)).toMatchObject({
      id: first.id,
    });
    await expect(f.manager.clear()).rejects.toThrow('using this catalog');
    f.world.in_use.clear();
    await f.tick();
    await expect(f.manager.metadata(first.id)).rejects.toThrow('expired, changed or incompatible');
  });
  it('expires from backup creation time rather than import time', async () => {
    const f = await fixture();
    const record = await f.complete({
      backup_created_at: new Date(Date.now() - 47 * 3600000).toISOString(),
    });
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 2 * 3600000);
    expect((await f.manager.status()).usable).toBe(false);
    expect(await f.manager.ready()).toMatchObject({ ready: false, reason: 'file_too_old' });
    await expect(read(f, record.id)).rejects.toThrow('expired');
  });
  it('shares one in-flight decryption and strips all personal fields before worker IPC', async () => {
    const f = await fixture();
    const record = await f.complete();
    const gate = deferred<void>(),
      entered = deferred<void>();
    const original = snapshotFiles.decryptDatabase;
    const decrypt = vi
      .spyOn(snapshotFiles, 'decryptDatabase')
      .mockImplementation(async (...args) => {
        entered.resolve();
        await gate.promise;
        return original(...args);
      });
    const source = [
      { ...item, UserData: { Played: true }, Password: 'synthetic-private-password' },
    ];
    const first = read(f, record.id, source),
      second = read(f, record.id, source);
    await entered.promise;
    gate.resolve();
    await expect(Promise.all([first, second])).resolves.toEqual([[item], [item]]);
    expect(decrypt).toHaveBeenCalledOnce();
    expect(worker).toHaveBeenCalledTimes(2);
    for (const [request] of worker.mock.calls)
      expect((request as { source: MediaItem[] }).source).toEqual([item]);
    expect(
      (await readdir(f.shared)).filter((name) => name.startsWith('read-jellyfin-')),
    ).toHaveLength(1);
  });
  it('cancels one waiter promptly without aborting another shared-decryption reader', async () => {
    const f = await fixture();
    const record = await f.complete();
    const gate = deferred<void>(),
      entered = deferred<void>(),
      controller = new AbortController();
    const original = snapshotFiles.decryptDatabase;
    vi.spyOn(snapshotFiles, 'decryptDatabase').mockImplementation(async (...args) => {
      entered.resolve();
      await gate.promise;
      return original(...args);
    });
    const first = read(f, record.id, [item], controller.signal),
      second = read(f, record.id);
    const rejected = expect(first).rejects.toThrow('canceled');
    await entered.promise;
    controller.abort();
    await rejected;
    expect(worker).not.toHaveBeenCalled();
    gate.resolve();
    await expect(second).resolves.toEqual([item]);
    expect(worker).toHaveBeenCalledOnce();
  });
  it('evicts an unused old decrypted generation while retaining an in-use or pinned one', async () => {
    const f = await fixture();
    const first = await f.complete();
    await read(f, first.id);
    f.pin(first.id);
    await f.complete();
    await f.tick();
    expect(
      (await readdir(f.shared)).filter((name) => name.startsWith(`read-jellyfin-${first.id}-`)),
    ).toHaveLength(1);
    f.world.in_use.clear();
    await f.tick();
    expect(
      (await readdir(f.shared)).filter((name) => name.startsWith(`read-jellyfin-${first.id}-`)),
    ).toHaveLength(0);
  });
  it('evicts an idle latest plaintext cache and keeps its encrypted generation', async () => {
    const f = await fixture();
    const record = await f.complete();
    await read(f, record.id);
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 61000);
    await f.tick();
    expect(
      (await readdir(f.shared)).filter((name) => name.startsWith('read-jellyfin-')),
    ).toHaveLength(0);
    await expect(
      stat(join(f.shared, `${destinationCatalogPrefix(record.id)}.db.enc`)),
    ).resolves.toBeDefined();
  });
  it('rejects same-ID replacement or corrupt authentication before worker reads', async () => {
    const f = await fixture();
    const record = await f.complete();
    const path = join(f.shared, `${destinationCatalogPrefix(record.id)}.result`);
    await writeEnvelope(path, { ...record, backup_fingerprint: 'f'.repeat(64) }, f.key);
    await expect(read(f, record.id)).rejects.toThrow('changed or incompatible');
    await writeEnvelope(path, record, f.key);
    const encrypted = join(f.shared, `${destinationCatalogPrefix(record.id)}.db.enc`),
      bytes = await readFile(encrypted);
    bytes[bytes.length - 1] ^= 1;
    await writeFile(encrypted, bytes);
    await expect(read(f, record.id)).rejects.toThrow('authentication failed');
    expect(worker).not.toHaveBeenCalled();
    expect(
      (await readdir(f.shared)).filter((name) => name.startsWith('read-jellyfin-')),
    ).toHaveLength(0);
  });
  it('clears data and blocks an earlier refresh from publishing after clear', async () => {
    const f = await fixture();
    await f.complete();
    const gate = deferred<{ Id: string; Version: string }>(),
      entered = deferred<void>();
    f.client.systemInfo.mockImplementationOnce(async () => {
      entered.resolve();
      return gate.promise;
    });
    const refresh = f.manager.refresh();
    const rejected = expect(refresh).rejects.toThrow('connection or import changed');
    await entered.promise;
    await f.manager.clear();
    gate.resolve({ Id: serverId, Version: '12.2.0' });
    await rejected;
    expect(await f.manager.status()).toMatchObject({
      configured: true,
      usable: false,
      record: null,
    });
    expect(await f.manager.ready()).toMatchObject({ ready: false, reason: 'no_file' });
    expect((await readdir(f.shared)).some((name) => name.endsWith('.request'))).toBe(false);
  });
  it('gives the titles for one history with the file and the server they are from', async () => {
    const f = await fixture();
    const record = await f.complete();
    const history = {
      file: randomUUID() as FileId,
      made_at: new Date().toISOString(),
      from: { server_id: 'fixture-emby', account_id: 'fixture-account' },
      entries: [{ ...item, UserData: { Played: true, IsFavorite: true } }],
    } as unknown as EmbyHistory;
    const folders = [{ source: '/synthetic/a', target: '/synthetic/b' }];
    // Even a reader that returned marks could not put them into the shared list.
    worker.mockResolvedValueOnce([{ ...item, UserData: { Played: true, IsFavorite: true } }]);
    expect(await f.manager.items(record.id as FileId, history, folders)).toEqual({
      ok: true,
      value: {
        file: record.id,
        made_at: record.backup_created_at,
        server_id: serverId,
        items: [item],
      },
    });
    const asked = worker.mock.calls[0]![0] as { source: MediaItem[] };
    expect(asked).toMatchObject({ operation: 'destination_read', mappings: folders });
    expect(asked.source).toEqual([item]);
    worker.mockRejectedValueOnce(new Error('synthetic-private-diagnostic'));
    expect(await f.manager.items(record.id as FileId, history, folders)).toEqual({
      ok: false,
      refusal: { code: 'items_not_ready', facts: { reason: 'file_unreadable', made_at: null } },
    });
    expect(await f.manager.items(randomUUID() as FileId, history, folders)).toMatchObject({
      ok: false,
      refusal: { code: 'items_not_ready', facts: { reason: 'no_file' } },
    });
  });
  it('names the server of the file, not the linked one', async () => {
    const f = await fixture();
    f.world.connection = {
      ...f.world.connection!,
      server_id: serverId.toUpperCase() as ServerId<'jellyfin'>,
    };
    const record = await f.complete();
    worker.mockResolvedValueOnce([]);
    const history = {
      file: randomUUID() as FileId,
      made_at: new Date().toISOString(),
      from: { server_id: 'fixture-emby', account_id: 'fixture-account' },
      entries: [],
    } as unknown as EmbyHistory;
    expect(await f.manager.items(record.id as FileId, history, [])).toMatchObject({
      ok: true,
      value: { server_id: serverId },
    });
  });
});
