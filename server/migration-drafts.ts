import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Service } from './service.js';
import type { Store } from './store.js';

type Preview = Awaited<ReturnType<Service['preview']>>;
type Choices = Record<
  string,
  {
    owner_id?: string;
    username?: string;
    slot: number;
    target_id?: string;
    target_username?: string;
  }
>;
interface SaveDraft {
  preview_id: string;
  replace_selection?:boolean;
  revision: string | null;
  choices: Choices;
}

const uuid = { type: 'string', format: 'uuid' };
const text = { type: 'string', maxLength: 128, pattern: '^[^\\x00-\\x1f\\x7f]*$' };
const identifier = { ...text, minLength: 1 };
const saveSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['preview_id', 'revision', 'choices'],
  properties: {
    preview_id: uuid,
    replace_selection:{type:'boolean'},
    revision: { anyOf: [uuid, { type: 'null' }] },
    choices: {
      type: 'object',
      maxProperties: 100,
      propertyNames: identifier,
      additionalProperties: {
        type: 'object',
        additionalProperties: false,
        required: ['slot'],
        properties: {
          owner_id: { type: 'string', pattern: '^(?:[0-9]{5,22})?$' },
          username: text,
          slot: { type: 'integer', minimum: 1, maximum: 3 },
          target_id: identifier,
          target_username: text,
        },
      },
    },
  },
};

// Only the server's ready review can supply the original bindings. An operator's
// alternate target remains a draft choice, never a substitute for that review.
function bindings(preview: Preview) {
  return {
    source_server_id: preview.source_server_id,
    destination_server_id: preview.destination_server_id,
    migration_scope: preview.migration_scope,
    use_snapshots: Boolean(preview.source_snapshot_ids),
    ...(preview.follow_up_job_id ? { follow_up_job_id: preview.follow_up_job_id } : {}),
    users: preview.users.map((user) => ({
      source_user_id: user.source_user_id,
      source_username: user.source_username,
      target_user_id: user.target_user_id,
      username: user.username,
      mapping_revision: user.mapping_revision,
      ...(user.history_only ? { history_only: true } : {}),
      ...(user.owner_basis ? { owner_basis: user.owner_basis } : {}),
      ...(user.discord_user_id ? { discord_user_id: user.discord_user_id } : {}),
      ...(user.discord_username ? { discord_username: user.discord_username } : {}),
      ...(user.membership_slot ? { membership_slot: user.membership_slot } : {}),
      ...(user.suggested_owner
        ? {
            suggested_owner: {
              id: user.suggested_owner.id,
              username: user.suggested_owner.username,
              slot: user.suggested_owner.slot,
            },
          }
        : {}),
    })),
  };
}
interface Saved {
  owner: string;
  preview_hash: string;
  revision: string;
  selection: ReturnType<typeof bindings>;
  choices: Choices;
}

// Suggested owners are re-evaluated on resume. An operator can decline or
// replace them without losing the account selection or confirmed links.
const confirmed = ({ users, ...selection }: Saved['selection']) => ({
  ...selection,
  users: users.map(({ suggested_owner, ...account }) => account),
});

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const view = (value: Saved | undefined) => ({
  draft: value ? { revision: value.revision, ...value.selection, choices: value.choices } : null,
});
const conflict = (reply: FastifyReply) =>
  reply.code(409).send({ detail: 'This draft changed in another tab. Reload the saved draft.' });

function read(store: Store, owner: string) {
  const row = store.db.prepare('SELECT encrypted FROM migration_drafts WHERE owner=?').get(owner);
  if (!row) return undefined;
  const value = store.decrypt<Saved>(row.encrypted as Uint8Array);
  if (value.owner !== owner)
    throw new Error('The migration draft does not match the administrator.');
  return value;
}

/** Run inside the queue transaction so a restart cannot revive an accepted draft. */
export function removeAcceptedMigrationDraft(store: Store, principal: string, previewId: string) {
  const owner = digest(principal);
  if (read(store, owner)?.preview_hash === digest(previewId))
    store.db.prepare('DELETE FROM migration_drafts WHERE owner=?').run(owner);
}

/** Saved choices survive sign-out. They grant no authority to start a job. */
export function registerMigrationDrafts(
  app: FastifyInstance,
  store: Store,
  principal: (request: FastifyRequest) => string,
  preview: (request: FastifyRequest, id: string) => Preview | undefined,
) {
  const url = '/api/migrations/draft';
  const save = store.db.prepare(
    'INSERT OR REPLACE INTO migration_drafts (owner, encrypted) VALUES (?, ?)',
  );
  const drop = store.db.prepare('DELETE FROM migration_drafts WHERE owner=?');
  app.get(url, async (request) => view(read(store, digest(principal(request)))));
  app.put<{ Body: SaveDraft }>(url, { schema: { body: saveSchema } }, async (request, reply) => {
    const owner = digest(principal(request));
    const { preview_id, revision, choices } = request.body;
    const reviewed = preview(request, preview_id);
    if (!reviewed)
      return reply.code(404).send({ detail: 'Reopen the migration review to save your choices.' });
    const selection = bindings(reviewed);
    const ids = new Set(selection.users.map((user) => user.source_user_id));
    if (Object.keys(choices).some((key) => !ids.has(key)))
      return reply.code(422).send({ detail: 'Choose accounts from this migration review.' });
    const preview_hash = digest(preview_id);
    const result = store.transaction(() => {
      const prior = read(store, owner);
      if (prior) {
        const saved=prior.selection;
        // Replace a different selection atomically, only with its exact saved
        // revision. Never transfer the old choices or relax same-account pins.
        const replacement=request.body.replace_selection &&
          saved.source_server_id===selection.source_server_id &&
          saved.destination_server_id===selection.destination_server_id &&
          (saved.users.length!==selection.users.length ||
           saved.users.some((user,index)=>user.source_user_id!==selection.users[index]?.source_user_id));
        if (!replacement && !isDeepStrictEqual(confirmed(saved), confirmed(selection)))
          return 'different';
        // A retry after a lost response must not advance the revision.
        if (prior.preview_hash === preview_hash && isDeepStrictEqual(prior.choices, choices))
          return prior;
      }
      if ((prior?.revision ?? null) !== revision) return 'conflict';
      const next: Saved = { owner, preview_hash, revision: randomUUID(), selection, choices };
      save.run(owner, store.encrypt(next));
      return next;
    });
    if (result === 'different')
      return reply.code(409).send({
        detail:
          'This review differs from the saved accounts or scope. Resume or discard the saved draft first.',
      });
    if (result === 'conflict') return conflict(reply);
    return view(result);
  });

  app.delete<{ Body: { revision: string } }>(
    url,
    {
      schema: {
        body: {
          type: 'object',
          required: ['revision'],
          additionalProperties: false,
          properties: { revision: uuid },
        },
      },
    },
    async (request, reply) => {
      const owner = digest(principal(request));
      const removed = store.transaction(() => {
        const prior = read(store, owner);
        if (!prior) return true;
        if (prior.revision !== request.body.revision) return false;
        drop.run(owner);
        return true;
      });
      return removed ? view(undefined) : conflict(reply);
    },
  );

  return {
    remove(principal: string, previewId: string) {
      store.transaction(() => removeAcceptedMigrationDraft(store, principal, previewId));
    },
  };
}
