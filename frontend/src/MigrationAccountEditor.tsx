import { useEffect, useRef, useState } from 'react';
import type { IdentityReviewSnapshot } from '../../server/identity-review-types';
import type { MigrationPlanRow } from '../../server/migration-plan';
import { Modal } from './components';
import DiscordMemberPicker from './DiscordMemberPicker';
import WorkflowRequirements, { useWorkflowAction } from './WorkflowRequirements';
import type { Api, DiscordMember, MediaUser, UserMapping, Users } from './types';

interface EditorProps {
  api: Api;
  close: () => void;
  saved: () => void;
}

export default function MigrationAccountEditor({
  row,
  users,
  ...props
}: EditorProps & { row: MigrationPlanRow; users: Users }) {
  return (
    <AccountEditor
      {...props}
      account={{ Id: row.source_user_id, Name: row.source_username }}
      plan={{ row, users }}
    />
  );
}

export function JellyfinOwnerEditor(props: EditorProps & { account: MediaUser }) {
  return <AccountEditor {...props} />;
}

const slots = [1, 2, 3];

function suggestedOwner(row?: MigrationPlanRow): DiscordMember | null {
  const owner = row?.owner;
  if (!row || !owner?.username || !['confirmed', 'discord', 'numbered'].includes(row.basis))
    return null;
  return {
    id: owner.id,
    username: owner.username,
    display_name: null,
    nickname: null,
    membership_active: null,
  };
}

function AccountEditor({
  account,
  plan,
  api,
  close,
  saved,
}: EditorProps & {
  account: MediaUser;
  plan?: { row: MigrationPlanRow; users: Users };
}) {
  const readiness = useWorkflowAction('account_mappings');
  const row = plan?.row;
  const [targetId, setTargetId] = useState(row?.target_user_id ?? '');
  const [name, setName] = useState(row?.username ?? account.Name);
  const [member, setMember] = useState(() => suggestedOwner(row));
  const [slot, setSlot] = useState(row?.owner?.slot ?? 1);
  const [mapping, setMapping] = useState<UserMapping | null>(null);
  const [removing, setRemoving] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    const request = new AbortController();
    if (row?.mapping_revision) {
      void api<{ mappings: UserMapping[] }>('/api/user-mappings', { signal: request.signal })
        .then(({ mappings }) => {
          if (request.signal.aborted) return;
          const saved = mappings.find(
            (item) => item.source_user_id === account.Id && item.revision === row.mapping_revision,
          );
          if (!saved) throw new Error('This link changed. Reopen the updated plan.');
          setMapping(saved);
          if (saved.discord_user_id && !row.owner?.username) {
            setMember({
              id: saved.discord_user_id,
              username: saved.discord_username || 'Saved member',
              display_name: null,
              nickname: null,
              membership_active: null,
            });
            setSlot(saved.membership_slot ?? 1);
          }
        })
        .catch((reason: unknown) => {
          if (!request.signal.aborted)
            setError(
              reason instanceof Error
                ? reason.message
                : 'Reopen the plan to load the current link.',
            );
        });
    }
    return () => {
      mounted.current = false;
      request.abort();
    };
  }, [api, account.Id, row?.mapping_revision, row?.owner?.username]);

  const destinations =
    plan?.users.jellyfin.filter(
      (user) =>
        typeof user.Policy?.IsAdministrator === 'boolean' && user.Policy.IsDisabled === false,
    ) ?? [];
  const destination = destinations.find((user) => user.Id === targetId);
  const protectedAccount = (user: MediaUser) =>
    user.Id === plan?.users.template_user_id || user.Policy?.IsAdministrator === true;
  const historyOnly = !!destination && protectedAccount(destination);
  const waiting = !!row?.mapping_revision && !mapping;
  const available = (position: number) =>
    !member?.occupied_slots?.includes(position) ||
    (row?.owner?.id === member?.id && row?.owner?.slot === position);
  const canSaveOwner =
    !!member &&
    available(slot) &&
    (!row || (!targetId && !row.mapping_revision && row.username === name && !row.owner_required));
  const canSaveMapping =
    !!row &&
    readiness.ready &&
    !waiting &&
    (targetId ? !!destination : !!name.trim()) &&
    (historyOnly || !member || available(slot));

  async function saveOwner(owner: DiscordMember) {
    const kind = plan ? 'emby' : 'jellyfin';
    const snapshot = await api<IdentityReviewSnapshot>('/api/identity-review/refresh', {
      method: 'POST',
      body: {},
    });
    if (!mounted.current) return;
    const current = snapshot.accounts.find(
      (a) => a.kind === kind && a.id === account.Id && a.name === account.Name,
    );
    const person = snapshot.rows.find(
      (r) => r.member?.id === owner.id && r.member.username === owner.username,
    );
    if (
      !snapshot.sources.discord.complete ||
      !snapshot.sources[kind].complete ||
      !person ||
      !current ||
      current.administrator ||
      current.ownership_conflict ||
      current.owner_discord_id
    ) {
      throw new Error(
        `Could not verify ${account.Name} as available for @${owner.username}. Refresh the plan.`,
      );
    }
    await api('/api/identity-review/apply', {
      method: 'POST',
      body: {
        revision: snapshot.revision,
        selections: [
          {
            row_id: person.id,
            discord_user_id: owner.id,
            stripe_customer_ids: [],
            accounts: [{ kind, id: account.Id, slot }],
          },
        ],
      },
    });
  }

  async function save(action: 'remove' | 'mapping' | 'owner') {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      if (action === 'remove' && mapping) {
        await api(
          `/api/user-mappings/${encodeURIComponent(mapping.id)}?expected_revision=${encodeURIComponent(mapping.revision)}`,
          { method: 'DELETE' },
        );
      } else if (action === 'owner' && canSaveOwner) {
        await saveOwner(member);
      } else if (action === 'mapping' && canSaveMapping) {
        const legacyName = mapping && !mapping.discord_user_id ? mapping.discord_username : null;
        await api('/api/user-mappings', {
          method: 'POST',
          body: {
            ...(mapping ? { id: mapping.id, expected_revision: mapping.revision } : {}),
            source_user_id: account.Id,
            expected_source_username: account.Name,
            target_user_id: targetId || null,
            target_username: destination?.Name ?? name.trim(),
            discord_user_id: historyOnly ? null : (member?.id ?? null),
            discord_username: historyOnly ? null : (member?.username ?? legacyName),
            ...(!historyOnly && member ? { membership_slot: slot } : {}),
          },
        });
      } else return;
      if (mounted.current) saved();
    } catch (reason) {
      if (mounted.current)
        setError(reason instanceof Error ? reason.message : 'The link could not be saved.');
    } finally {
      pending.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  return (
    <Modal
      title={`${plan ? 'Edit' : 'Link'} ${account.Name}`}
      closeDisabled={busy}
      close={() => {
        if (!pending.current) close();
      }}
      footer={
        removing ? (
          <>
            <button className="btn" disabled={busy} onClick={() => setRemoving(false)}>
              Cancel
            </button>
            <button className="btn btn-danger" disabled={busy} onClick={() => void save('remove')}>
              Remove link
            </button>
          </>
        ) : (
          <>
            {mapping && (
              <button className="btn btn-quiet" disabled={busy} onClick={() => setRemoving(true)}>
                Remove link
              </button>
            )}
            <button className="btn" disabled={busy} onClick={close}>
              Cancel
            </button>
            {(!plan || canSaveOwner) && (
              <button
                className={plan ? 'btn' : 'btn btn-primary'}
                disabled={busy || !canSaveOwner}
                onClick={() => void save('owner')}
              >
                {plan ? 'Link Emby only' : 'Save owner'}
              </button>
            )}
            {plan && (
              <button
                className="btn btn-primary"
                disabled={busy || !canSaveMapping}
                onClick={() => void save('mapping')}
              >
                Save changes
              </button>
            )}
          </>
        )
      }
    >
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {removing ? (
        <p>
          Remove the saved link from {account.Name} to {mapping?.target_username}? Both accounts
          will remain.
        </p>
      ) : (
        <div className="form-stack">
          {plan && (
            <>
              {!readiness.ready && <WorkflowRequirements action="account_mappings" compact />}
              <div className="field">
                <label htmlFor="mapping-target">Jellyfin destination</label>
                <select
                  id="mapping-target"
                  value={targetId}
                  disabled={busy || waiting}
                  onChange={(event) => setTargetId(event.target.value)}
                >
                  <option value="">Create during migration</option>
                  {targetId && !destination && (
                    <option value={targetId} disabled>
                      {row?.username} (unavailable)
                    </option>
                  )}
                  {destinations.map((user) => (
                    <option key={user.Id} value={user.Id}>
                      {user.Name}
                      {protectedAccount(user) ? ' · watch history only' : ''}
                    </option>
                  ))}
                </select>
              </div>
              {!targetId && (
                <div className="field">
                  <label htmlFor="mapping-name">New Jellyfin username</label>
                  <input
                    id="mapping-name"
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                    maxLength={64}
                    disabled={busy || waiting}
                    autoComplete="off"
                  />
                </div>
              )}
            </>
          )}
          {historyOnly ? (
            <p>Only watch history can be added to this administrator or template account.</p>
          ) : (
            <>
              <DiscordMemberPicker
                api={api}
                value={member}
                onChange={(next) => {
                  setMember(next);
                  setSlot(
                    next?.id === row?.owner?.id && row?.owner
                      ? row.owner.slot
                      : (slots.find((position) => !next?.occupied_slots?.includes(position)) ?? 1),
                  );
                }}
                allowInactive
                showMembershipStatus={false}
                disabled={busy || waiting}
                suggestedQuery={account.Name.replace(/_[23]$/, '')}
              />
              {member && (
                <div className="field">
                  <label htmlFor="mapping-slot">Household account</label>
                  <select
                    id="mapping-slot"
                    disabled={busy || waiting}
                    value={slot}
                    onChange={(event) => setSlot(Number(event.target.value))}
                  >
                    {slots.map((position) => (
                      <option key={position} value={position} disabled={!available(position)}>
                        {position}
                        {available(position) ? '' : ' · occupied'}
                      </option>
                    ))}
                  </select>
                  {!available(slot) && (
                    <small>
                      All accounts for @{member.username} are occupied. Choose another member.
                    </small>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      )}
    </Modal>
  );
}
