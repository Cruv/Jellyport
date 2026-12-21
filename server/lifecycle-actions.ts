import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Service } from './service.js';
import { catchUp, catchUpProof } from './catch-up.js';
import { cutover } from './cutover.js';
import { ServiceError } from './errors.js';
import {
  lifecycleRevision,
  lifecycleRoster,
  readLifecycle,
  saveLifecycle,
  type AccountLifecycle,
} from './household-lifecycle.js';

interface Command {
  action: 'enable' | 'pause' | 'sync' | 'cutover' | 'undo' | 'cancel';
  users: Array<{ id: string; revision: string }>;
}
interface Workflow {
  guard: () => void;
  dispose: () => void;
  fail: (error: unknown) => never;
}
const body = {
  type: 'object',
  additionalProperties: false,
  required: ['action', 'users'],
  properties: {
    action: { type: 'string', enum: ['enable', 'pause', 'sync', 'cutover', 'undo', 'cancel'] },
    users: {
      type: 'array',
      minItems: 1,
      maxItems: 100,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'revision'],
        properties: {
          id: { type: 'string', minLength: 1, maxLength: 128 },
          revision: { type: 'string', pattern: '^[a-f0-9]{64}$' },
        },
      },
    },
  },
};
const stale = () => new ServiceError('This account changed. Refresh the migration roster.');
const safe = (error: unknown) =>
  error instanceof ServiceError
    ? error.message
    : 'Could not verify the media accounts. Refresh the roster and try again.';

// A sync can finish before the access write and its private notification. Keep
// these in the existing live poll without sending any account or job identities.
const cutovers = new WeakMap<Service, { active: Set<string>; revision: number }>();
export function cutoverProgress(service: Service) {
  const current = cutovers.get(service);
  return current ? { pending: current.active.size > 0, revision: current.revision } : undefined;
}
export function finalizingCutover(service: Service, job?: string) {
  return !!job && !!cutovers.get(service)?.active.has(job);
}

// Only the job admitted with this explicit cutover can authorize disabling.
// A completed sync from an older attempt is never sufficient.
export async function finishCutover(service: Service, job: string, running: () => boolean) {
  const { store } = service;
  const row = store.db
    .prepare(
      'SELECT a.encrypted FROM household_cutovers c JOIN household_accounts a USING(account) WHERE c.job_id=?',
    )
    .get(job);
  if (!row) return;
  const record = store.decrypt<AccountLifecycle>(row.encrypted as Uint8Array);
  if (record.pendingCutover?.job_id !== job || record.state === 'migrating' || !running()) return;
  const state = cutovers.get(service) ?? { active: new Set<string>(), revision: 0 };
  cutovers.set(service, state);
  if (state.active.has(job)) return;
  state.active.add(job);
  const guard = () => {
    if (!running() || store.serverIdentity('emby')?.id !== record.source.server_id) throw stale();
  };
  try {
    guard();
    if (
      record.last_job_id !== job ||
      record.verified_job_id !== job ||
      record.last_outcome !== 'completed'
    )
      throw new ServiceError(
        'Final sync did not finish. Emby access stayed on. Review the sync report.',
      );
    await cutover(service, record, true, guard);
  } catch (error) {
    const current = readLifecycle(store, record.source);
    // If a write started, its durable journal takes over. Recovery reads only.
    if (current.pendingCutover?.job_id !== job || !running()) return;
    current.use_snapshots = current.pendingCutover.use_snapshots;
    delete current.pendingCutover;
    current.cutover_error = safe(error);
    saveLifecycle(store, current);
  } finally {
    state.active.delete(job);
    state.revision++;
  }
}

export async function reconcileLifecycle(service: Service, running: () => boolean) {
  const pending = service.store.db
    .prepare('SELECT job_id FROM household_cutovers ORDER BY rowid LIMIT 16')
    .all();
  for (const { job_id } of pending) {
    if (!running()) return;
    if (!service.jobTasks.has(String(job_id)))
      await finishCutover(service, String(job_id), running);
  }
}

export function registerLifecycle(
  app: FastifyInstance,
  service: Service,
  begin: (request: FastifyRequest, reply: FastifyReply, timeout: number) => Workflow,
) {
  app.post<{ Body: Command }>(
    '/api/migrations/lifecycle',
    { schema: { body } },
    async (request, reply) => {
      const read = begin(request, reply, 90_000);
      try {
        const { store } = service;
        const server = store.serverIdentity('emby')?.id;
        const { action, users } = request.body;
        if (!server || new Set(users.map((u) => u.id)).size !== users.length) throw stale();
        const roster = lifecycleRoster(store, server);
        const results: Array<{ id: string; job_id?: string; message?: string; error?: string }> =
          [];
        for (const { id, revision } of users) {
          const initial = roster.get(id);
          const guard = () => {
            read.guard();
            if (store.serverIdentity('emby')?.id !== server) throw stale();
          };
          guard();
          try {
            if (!initial || lifecycleRevision(initial) !== revision) throw stale();
            const record = readLifecycle(store, initial.source);
            if (lifecycleRevision(record) !== revision || record.pendingCutover) throw stale();
            if (
              action === 'cancel' ||
              action === 'undo' ||
              (action === 'cutover' && record.cutover?.phase === 'disabling')
            ) {
              const phase = record.cutover?.phase;
              if (action === 'cancel' && phase !== 'disabling' && phase !== 'enabling')
                throw stale();
              if (action === 'undo' && phase !== 'disabled' && phase !== 'enabling') throw stale();
              results.push({
                id,
                ...(await cutover(
                  service,
                  record,
                  action === 'cutover' || (action === 'cancel' && phase === 'enabling'),
                  guard,
                )),
              });
            } else {
              if (
                record.state !== 'migrated' ||
                (record.cutover && record.cutover.phase !== 'enabled')
              )
                throw stale();
              if (action === 'enable' || action === 'pause') {
                const enabled = action === 'enable';
                record.catch_up_owner = enabled ? catchUpProof(service, record) : undefined;
                record.catch_up = enabled;
                delete record.catch_up_blocked;
                saveLifecycle(store, record);
                results.push({
                  id,
                  message: enabled ? 'Daily sync enabled.' : 'Daily sync paused.',
                });
              } else {
                results.push(...(await catchUp(service, [record], guard, action === 'cutover')));
              }
            }
          } catch (error) {
            guard();
            results.push({ id, error: safe(error) });
          }
        }
        read.guard();
        return { results };
      } catch (error) {
        return read.fail(error);
      } finally {
        read.dispose();
      }
    },
  );
}
