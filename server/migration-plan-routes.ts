import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { readLifecycle } from './household-lifecycle.js';
import { ServiceError } from './errors.js';
import type { MigrationSubmission } from './store.js';
import type { Service, MigrationDestination, ReviewedHouseholdAccount } from './service.js';
import type { MigrationOwnerSuggestion } from './migration-owners.js';
import {
  discoverMigrationPlan,
  saveMigrationDecisions,
  type MigrationPlan,
  type MigrationPlanRow,
} from './migration-plan.js';

interface PlanCommand {
  revision: string;
  action: 'bulk' | 'skip' | 'accept' | 'reset';
  source_user_id?: string;
  row_revision?: string;
  without_owner?: boolean;
  use_snapshots?: boolean;
}
interface Read {
  signal: AbortSignal;
  guard: () => void;
  fail: (error: unknown) => never;
  dispose: () => void;
}

const schema = {
  type: 'object',
  additionalProperties: false,
  required: ['revision', 'action'],
  properties: {
    revision: { type: 'string', minLength: 1, maxLength: 128 },
    action: { type: 'string', enum: ['bulk', 'skip', 'accept', 'reset'] },
    row_revision: { type: 'string', minLength: 1, maxLength: 128 },
    source_user_id: { type: 'string', minLength: 1, maxLength: 128 },
    without_owner: { type: 'boolean' },
    use_snapshots: { type: 'boolean' },
  },
};
const digest = (input: unknown) => createHash('sha256').update(JSON.stringify(input)).digest('hex');
function stale(): never {
  throw new ServiceError('The migration plan changed. Reload it to see the current accounts.');
}

// A decision is about the exact source, destination and owner shown. A fresh
// preview supplies protected-target evidence and current snapshot generations.
async function enqueue(
  service: Service,
  plan: MigrationPlan,
  rows: MigrationPlanRow[],
  command: PlanCommand,
  auth: Read,
  submission: MigrationSubmission,
) {
  const ids = rows.map((row) => row.source_user_id);
  const review = await service.preview(ids, {
    signal: auth.signal,
    individually_reviewed_owner: command.action === 'accept' ? rows[0]?.owner?.id : undefined,
    migration_scope: 'played_favorites',
    use_snapshots: command.use_snapshots ?? false,
  });
  auth.guard();
  if (
    review.source_server_id !== plan.source_server_id ||
    review.destination_server_id !== plan.destination_server_id ||
    review.users.length !== rows.length ||
    review.migration_scope !== 'played_favorites'
  )
    stale();
  const destinations: Record<string, MigrationDestination> = Object.create(null);
  const recipients: Record<string, string> = Object.create(null);
  const assignments: Record<
    string,
    Omit<ReviewedHouseholdAccount, 'discord_username'>
  > = Object.create(null);
  const suggestions: Record<string, MigrationOwnerSuggestion> = Object.create(null);
  for (const row of rows) {
    const id = row.source_user_id;
    if (command.without_owner && (row.owner_required || !row.owner)) stale();
    const user = review.users.find((user) => user.source_user_id === id);
    if (
      !user ||
      row.source_username !== user.source_username ||
      row.username !== user.username ||
      row.target_user_id !== user.target_user_id ||
      row.history_only !== !!user.history_only ||
      row.mapping_revision !== user.mapping_revision
    )
      stale();
    destinations[id] = {
      server_id: review.destination_server_id,
      target_user_id: row.target_user_id,
      username: row.username,
      source_username: row.source_username,
    };
    if (user.history_only) {
      if (row.owner || !review.history_only_targets?.[id]) stale();
      continue;
    }
    if (
      user.discord_user_id &&
      (command.without_owner ||
        user.discord_user_id !== row.owner?.id ||
        user.membership_slot !== row.owner.slot)
    )
      stale();
    if (!row.owner || command.without_owner) continue;
    recipients[id] = row.owner.id;
    if (user.discord_user_id) continue;
    if (row.basis === 'discord' || row.basis === 'numbered') {
      const exact = user.suggested_owner;
      if (
        exact?.id !== row.owner.id ||
        exact.username !== row.owner.username ||
        exact.joined_at !== row.owner.joined_at ||
        exact.slot !== row.owner.slot
      )
        stale();
      suggestions[id] = exact;
    } else if (command.action === 'bulk') stale();
    const source = review.owner_assignment_sources?.[id];
    if (
      !source ||
      source.server_id !== review.source_server_id ||
      source.source_username !== user.source_username
    )
      stale();
    assignments[id] = { ...source, discord_user_id: row.owner.id, slot: row.owner.slot };
  }
  return service.migrateUsers(
    ids,
    recipients,
    Object.fromEntries(rows.map((row) => [row.source_user_id, row.mapping_revision])),
    'played_favorites',
    review.source_snapshot_ids,
    undefined,
    review.history_only_targets,
    undefined,
    Object.keys(assignments).length ? assignments : undefined,
    auth.guard,
    undefined,
    undefined,
    destinations,
    submission,
    plan.source_server_id,
    undefined,
    true,
    suggestions,
  );
}

export function registerMigrationPlan(
  app: FastifyInstance,
  service: Service,
  principal: (request: FastifyRequest) => string,
  begin: (request: FastifyRequest, reply: FastifyReply, timeout?: number) => Read,
) {
  const path = '/api/migrations/plan';
  const accepting = new Set<string>();
  app.get(path, async (request, reply) => {
    const read = begin(request, reply, 90_000);
    try {
      const plan = await discoverMigrationPlan(service, read.signal);
      read.guard();
      return plan;
    } catch (error) {
      return read.fail(error);
    } finally {
      read.dispose();
    }
  });
  app.post<{ Body: PlanCommand }>(path, { schema: { body: schema } }, async (request, reply) => {
    const command = request.body;
    const bulk = command.action === 'bulk';
    if (bulk === !!command.source_user_id || (command.without_owner && command.action !== 'accept'))
      throw new ServiceError('Choose a single exception or the suggested matches.');
    const owner = principal(request);
    const operation = digest([
      'plan',
      owner,
      command.revision,
      command.action,
      command.source_user_id,
      command.row_revision,
      !!command.use_snapshots,
      !!command.without_owner,
    ]);
    if (accepting.has(operation))
      return reply.code(409).send({ detail: 'This migration is already being started.' });
    accepting.add(operation);
    const read = begin(request, reply, 15 * 60_000);
    const jobs: string[] = [];
    try {
      const receipts = service.store.db
        .prepare(
          'SELECT job_id,receipt_key FROM migration_submissions WHERE request_hash=? AND owner_scope=? ORDER BY rowid',
        )
        .all(operation, owner);
      if (receipts.length) {
        // Read accepted chunks before any provider call. Retention can remove
        // individual reports, so a gap must never imply the rest can be replayed.
        read.guard();
        const complete =
          receipts.length === Number(String(receipts[0]!.receipt_key).split(':').at(-1));
        return {
          jobs: receipts.map((row) => String(row.job_id)),
          message: complete
            ? 'Already started. Open the original jobs in Activity.'
            : 'Some reports are unavailable or accounts remain. Refresh the plan to see what is left.',
        };
      }
      let plan = await discoverMigrationPlan(service, read.signal);
      read.guard();
      if ((bulk || !command.row_revision) && plan.revision !== command.revision) stale();
      const selected = plan.rows.filter((row) =>
        bulk
          ? row.decision === 'pending' && row.confidence === 'high'
          : row.source_user_id === command.source_user_id,
      );
      if (!selected.length) stale();
      const one = selected[0]!;
      if (!bulk && command.row_revision && one.revision !== command.row_revision) stale();
      if (command.action === 'skip' || command.action === 'reset') {
        if (one.decision !== (command.action === 'skip' ? 'pending' : 'skipped')) stale();
        plan = saveMigrationDecisions(service, plan, [
          {
            source_user_id: one.source_user_id,
            revision: one.revision,
            decision: command.action === 'skip' ? 'skipped' : 'pending',
          },
        ]);
        return { plan, jobs };
      }
      if (selected.some((row) => row.decision !== 'pending' || row.confidence === 'blocked'))
        stale();
      // An ordinary wizard or bot request can claim one of these accounts
      // while a chunk is still obtaining its preview. Check the prior operation
      // inside the queue transaction, before recording our own lifecycle.
      const priorJobs = new Map(
        selected.map((row) => {
          const source = {
            server_id: plan.source_server_id,
            user_id: row.source_user_id,
            username: row.source_username,
          };
          const { last_job_id, state } = readLifecycle(service.store, source);
          if (state === 'migrating') stale();
          return [row.source_user_id, { source, last_job_id }];
        }),
      );
      for (let offset = 0; offset < selected.length; offset += 100) {
        const chunk = selected.slice(offset, offset + 100);
        const submission: MigrationSubmission = {
          key: `plan:${operation}:${offset}:${Math.ceil(selected.length / 100)}`,
          owner,
          requestHash: operation,
          onQueue: (id) => {
            read.guard();
            for (const row of chunk) {
              const prior = priorJobs.get(row.source_user_id)!;
              const live = readLifecycle(service.store, prior.source);
              if (live.state === 'migrating' || live.last_job_id !== prior.last_job_id) stale();
            }
            plan = saveMigrationDecisions(
              service,
              plan,
              chunk.map((row) => ({
                source_user_id: row.source_user_id,
                revision: row.revision,
                decision: 'accepted',
                job_id: id,
                ...(command.without_owner ? { without_owner: true } : {}),
              })),
            );
          },
        };
        try {
          const job = await enqueue(service, plan, chunk, command, read, submission);
          jobs.push(job.id);
        } catch (error) {
          if (!jobs.length) throw error;
          read.guard();
          const remaining = await discoverMigrationPlan(service, read.signal);
          read.guard();
          return {
            plan: remaining,
            jobs,
            message:
              'Some accounts changed or could not be queued. Earlier jobs are in Activity. Review the remaining accounts.',
          };
        }
      }
      read.guard();
      return reply.code(202).send({ plan, jobs });
    } catch (error) {
      return read.fail(error);
    } finally {
      read.dispose();
      accepting.delete(operation);
    }
  });
}
