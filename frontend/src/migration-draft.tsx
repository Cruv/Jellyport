import { useEffect, useRef, useState } from 'react';
import type { Api, Preview } from './types';

export interface Choice {
  owner_id?: string;
  username?: string;
  slot: number;
  target_id?: string;
  target_username?: string;
}
export type Choices = Record<string, Choice>;
export interface SavedMigration {
  revision: string;
  migration_scope: 'played_favorites' | 'watched_only';
  use_snapshots: boolean;
  follow_up_job_id?: string;
  source_server_id: string;
  destination_server_id: string;
  users: Array<{
    source_user_id: string;
    source_username: string;
    target_user_id: string | null;
    username: string;
    mapping_revision: string | null;
    discord_user_id?: string;
    discord_username?: string;
    owner_basis?: string;
    membership_slot?: number;
    history_only?: boolean;
    suggested_owner?: { id: string; username: string; slot: number };
  }>;
  choices: Choices;
}
const path = '/api/migrations/draft';

export function sameAccounts(draft: SavedMigration, preview: Preview) {
  return (
    draft.source_server_id === preview.source_server_id &&
    draft.follow_up_job_id === preview.follow_up_job_id &&
    draft.destination_server_id === preview.destination_server_id &&
    draft.migration_scope === preview.migration_scope &&
    draft.use_snapshots === !!preview.source_snapshot_ids &&
    draft.users.length === preview.users.length &&
    draft.users.every((original, i) => {
      const current = preview.users[i];
      return (
        current.source_user_id === original.source_user_id &&
        current.source_username === original.source_username &&
        current.target_user_id === original.target_user_id &&
        current.username === original.username &&
        (current.discord_user_id || undefined) === original.discord_user_id &&
        (current.discord_username || undefined) === original.discord_username &&
        current.owner_basis === original.owner_basis &&
        current.membership_slot === original.membership_slot &&
        !!current.history_only === !!original.history_only &&
        current.mapping_revision === original.mapping_revision
      );
    })
  );
}

export function restoredChoices(draft: SavedMigration, preview: Preview) {
  const choices = { ...draft.choices };
  let reset = false;
  for (const [index, user] of draft.users.entries()) {
    const prior = user.suggested_owner;
    const current = preview.users[index].suggested_owner;
    const choice = choices[user.source_user_id];
    if (
      prior &&
      choice?.owner_id === prior.id &&
      (current?.id !== prior.id ||
        current.username !== prior.username ||
        current.slot !== prior.slot)
    ) {
      choices[user.source_user_id] = { ...choice, owner_id: '', username: '', slot: 1 };
      reset = true;
    }
  }
  return { choices, reset };
}

export function SavedMigrationBanner({
  api,
  resume,
  busy,
}: {
  api: Api;
  resume: (draft: SavedMigration) => void;
  busy: boolean;
}) {
  const [saved, setSaved] = useState<SavedMigration | null>(null);
  const [error, setError] = useState('');
  const [attempt, retry] = useState(0);
  const [discarding, setDiscarding] = useState(false);
  useEffect(() => {
    const abort = new AbortController();
    void api<{ draft: SavedMigration | null }>(path, { signal: abort.signal })
      .then((value) => {
        if (!abort.signal.aborted) {
          setSaved(value?.draft ?? null);
          setError('');
        }
      })
      .catch(() => {
        if (!abort.signal.aborted) setError('Could not load your saved migration.');
      });
    return () => abort.abort();
  }, [api, attempt]);
  if (error)
    return (
      <p role="alert">
        {error}{' '}
        <button className="text-button" onClick={() => retry((n) => n + 1)}>
          Reload draft
        </button>
      </p>
    );
  if (!saved) return null;
  return (
    <div className="setup-server preview-progress mb-17">
      <span>
        <strong>Saved migration</strong> ·{' '}
        {saved.users
          .slice(0, 3)
          .map((u) => u.source_username)
          .join(', ')}
        {saved.users.length > 3 ? ' and ' + (saved.users.length - 3) + ' more' : ''}
      </span>
      <div className="button-row">
        <button className="btn" disabled={busy || discarding} onClick={() => resume(saved)}>
          Resume migration
        </button>
        <button
          className="text-button"
          disabled={busy || discarding}
          onClick={async () => {
            setDiscarding(true);
            try {
              await api(path, { method: 'DELETE', body: { revision: saved.revision } });
              setSaved(null);
            } catch {
              setError('Could not discard the current draft.');
            } finally {
              setDiscarding(false);
            }
          }}
        >
          Discard draft
        </button>
      </div>
    </div>
  );
}

// Keep one save in flight. An older response may advance the revision, never overwrite newer edits.
export function useSaveMigration(
  api: Api,
  previewId: string,
  initial: SavedMigration | undefined,
  choices: Choices,
  enabled: boolean,
  replaceRevision?:string,
) {
  const revision = useRef(initial?.revision ?? replaceRevision ?? null);
  const payload = JSON.stringify(choices);
  const [saved, setSaved] = useState<string>();
  const [issue, setIssue] = useState('');
  const [attempt, retry] = useState(0);
  const saving = useRef(false);
  const [version, advance] = useState(0);
  useEffect(() => {
    if (!enabled || issue || saving.current || saved === payload) return;
    saving.current = true;
    void api<{ draft: SavedMigration }>(path, {
      method: 'PUT',
      body: { preview_id: previewId, revision: revision.current,...(replaceRevision && revision.current===replaceRevision?{replace_selection:true}:{}),choices: JSON.parse(payload) },
      keepalive: payload.length < 15000,
      signal: AbortSignal.timeout(15000),
    })
      .then(({ draft }) => {
        revision.current = draft.revision;
        setSaved(payload);
      })
      .catch((error: unknown) =>
        setIssue(error instanceof Error ? error.message : 'Could not save the migration.'),
      )
      .finally(() => {
        saving.current = false;
        advance((v) => v + 1);
      });
  }, [enabled, api, previewId, payload, saved, version, issue, attempt]);
  return {
    saving: enabled && !issue && saved !== payload,
    issue,
    retry: () => {
      setIssue('');
      retry((i) => i + 1);
    },
  };
}
