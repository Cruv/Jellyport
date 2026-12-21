import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { lifecycleRoster, publicLifecycle, readLifecycle } from '../server/household-lifecycle.js';
import { type Job, type JobRequest } from '../server/service.js';
import { Store } from '../server/store.js';

let dir: string;
let store: Store;
const source = { user_id: 'source-id', username: 'Household', server_id: 'source-server' };
const destination = {
  server_id: 'target-server',
  target_user_id: 'account',
  username: 'target',
  source_username: source.username,
};
const request: JobRequest = {
  migration_source: source,
  migration_destination: destination,
  source_user_id: source.user_id,
  username: destination.username,
  migration_scope: 'played_favorites',
  source_snapshot_id: 'generation',
};
const at = '2026-11-02T00:00:00.000Z';
const verified: Job['results'][number] = {
  username: destination.username,
  source_username: source.username,
  source_user_id: source.user_id,
  target_user_id: destination.target_user_id,
  status: 'completed',
  matched: 3,
  unmatched: 1,
  ambiguous: 0,
  migration_outcome: { version: 1, execution: 'verified', unresolved_source_history: 0 },
};
function queue(id: string) {
  const job: Job = {
    id,
    kind: 'migrate',
    created_at: at,
    updated_at: at,
    progress: { processed: 0, total: 1 },
    status: 'queued',
    migration_scope: 'played_favorites',
    results: [],
  };
  store.saveQueuedJob(job, [request], store.settings(), undefined, undefined, 'exact');
  return job;
}
function finish(job: Job, results: Job['results'], status = 'completed') {
  store.saveJob({ ...job, results, status, finished_at: at });
  store.db.prepare('DELETE FROM job_queue WHERE job_id=?').run(job.id);
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'household-lifecycle-'));
  store = new Store(dir);
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

it('keeps verified progress through later failure, report cleanup and restart, with exact server identity', () => {
  expect(readLifecycle(store, source).state).toBe('discovered');
  const job = queue('initial');
  expect(readLifecycle(store, source).state).toBe('migrating');
  finish(job, [verified], 'canceled');
  const synced = readLifecycle(store, source);
  expect(synced).toMatchObject({
    state: 'migrated',
    last_synced_at: at,
    target_id: destination.target_user_id,
    target_server_id: destination.server_id,
    scope: 'played_favorites',
    coverage: 0.75,
    use_snapshots: true,
  });
  finish(queue('retry'), [{ ...verified, status: 'failed' }], 'failed');
  store.db.exec('DELETE FROM jobs');
  store.close();
  store = new Store(dir);
  expect(readLifecycle(store, source)).toMatchObject({
    state: 'migrated',
    last_synced_at: at,
    coverage: 0.75,
    last_outcome: 'failed',
  });
  expect(lifecycleRoster(store, 'replacement').size).toBe(0);
  expect(publicLifecycle(synced, 'renamed').last_synced_at).toBeNull();
  expect(publicLifecycle(synced, source.username)).toEqual({
    revision: expect.stringMatching(/^[0-9a-f]{64}$/),
    catch_up: false,
    state: 'migrated',
    last_synced_at: at,
    coverage: 0.75,
    last_outcome: 'completed',
  });
});

it('keeps overlapping operations active until both end and never promotes unverified results or an account replacement', () => {
  const one = queue('one'),
    two = queue('two');
  finish(one, [{ ...verified, target_user_id: 'different' }]);
  expect(readLifecycle(store, source)).toMatchObject({ state: 'migrating', last_synced_at: null });
  finish(two, [{ ...verified, migration_outcome: undefined }]);
  expect(readLifecycle(store, source)).toMatchObject({ state: 'discovered', last_synced_at: null });
});
it('normalizes interrupted work on startup without inventing a completed pair', () => {
  const job = queue('interrupted');
  store.saveJob({ ...job, status: 'running' });
  store.close();
  store = new Store(dir);
  expect(readLifecycle(store, source)).toMatchObject({
    state: 'discovered',
    last_outcome: 'interrupted',
    last_synced_at: null,
  });
});
it('rolls back household work with an unsuccessful queue transaction', () => {
  store.db.exec(
    "CREATE TRIGGER reject_queue BEFORE INSERT ON job_queue BEGIN SELECT RAISE(ABORT,'fixture'); END",
  );
  expect(() => queue('broken')).toThrow('fixture');
  expect(lifecycleRoster(store, source.server_id).size).toBe(0);
});

it.each(['canceled', 'interrupted', 'failed', 'partial', 'cancel_requested', 'error', 'snapshot'])(
  'keeps a verified row but withdraws cutover authority after %s',
  async (reason) => {
    const { saveLifecycle } = await import('../server/household-lifecycle.js');
    const job = queue('final');
    const live = readLifecycle(store, source);
    saveLifecycle(store, {
      ...live,
      target_id: destination.target_user_id,
      target_username: destination.username,
      target_server_id: destination.server_id,
      scope: 'played_favorites',
      pendingCutover: { proof: 'test', requested_at: at, job_id: job.id, use_snapshots: false },
    });
    if (reason !== 'snapshot') {
      const row = store.db
        .prepare('SELECT encrypted FROM household_migrations WHERE job_id=?')
        .get(job.id)!;
      const op = store.decrypt<{ use_snapshots: boolean }>(row.encrypted as Uint8Array);
      op.use_snapshots = false;
      store.db
        .prepare('UPDATE household_migrations SET encrypted=? WHERE job_id=?')
        .run(store.encrypt(op), job.id);
    }
    if (reason === 'cancel_requested') job.cancel_requested = true;
    if (reason === 'error') job.error = 'stopped after verification';
    finish(
      job,
      [verified],
      ['cancel_requested', 'error', 'snapshot'].includes(reason) ? 'completed' : reason,
    );
    const stored = readLifecycle(store, source);
    expect(stored.last_synced_at).toBe(at);
    expect(stored.pendingCutover).toBeUndefined();
    expect(stored.cutover_error).toMatch(/final live sync/);
  },
);

it('keeps pending cutover by server and stable ID when the source name changes', async () => {
  const { saveLifecycle, queueLifecycle } = await import('../server/household-lifecycle.js');
  const before = {
    ...readLifecycle(store, source),
    pendingCutover: { proof: 'test', requested_at: at, job_id: 'old', use_snapshots: false },
  };
  saveLifecycle(store, before);
  expect(() =>
    queueLifecycle(store, { id: 'other' } as Job, [
      { ...request, migration_source: { ...source, username: 'renamed' } },
    ]),
  ).toThrow(/active Emby cutover/);
  expect(readLifecycle(store, source)).toEqual(before);
});
