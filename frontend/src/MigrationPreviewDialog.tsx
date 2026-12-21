import { useEffect, useRef, useState, type FormEvent } from 'react';
import DiscordMemberPicker from './DiscordMemberPicker';
import { Callout, Icon, Issues, Modal, SourceSnapshotNote, UserCell } from './components';
import { useSaveMigration, type Choices, type SavedMigration } from './migration-draft';
import {
  num,
  type Api,
  type DiscordMember,
  type MigrationAccountReview,
  type MediaUser,
  type Preview,
  type PreviewUser,
} from './types';

type TargetDraft = {
  id: string;
  value?: MigrationAccountReview;
  pending?: boolean;
  error?: string;
};

const lockedOwner = (user: PreviewUser) =>
  !!user.discord_user_id && !!(user.mapping_id || user.owner_basis);
function initialChoices(users: PreviewUser[], saved?: SavedMigration): Choices {
  return Object.fromEntries(
    users
      .filter((user) => !user.history_only)
      .map((user) => {
        const prior = saved?.choices[user.source_user_id];
        if (prior && !lockedOwner(user)) return [user.source_user_id, prior];
        return [
          user.source_user_id,
          {
            ...(prior?.target_id
              ? { target_id: prior.target_id, target_username: prior.target_username }
              : {}),
            owner_id: user.discord_user_id || user.suggested_owner?.id || '',
            username: user.discord_username || user.suggested_owner?.username || '',
            slot: user.membership_slot || user.suggested_owner?.slot || 1,
          },
        ];
      }),
  );
}

export default function MigrationPreviewDialog({
  review,
  api,
  close,
  startMigration,
  refreshPreview,
  busy,
  templateUserId,
}: {
  review: {
    preview: Preview;
    previewId: string;
    draft?: SavedMigration;
    replaceDraftRevision?: string;
  };
  api: Api;
  close: () => void;
  startMigration: (event: FormEvent<HTMLFormElement>) => void;
  refreshPreview: () => void;
  busy: Set<string>;
  templateUserId?: string;
}) {
  const users = review.preview.users;
  const pending = busy.has('migration');
  const protectedOnly = users.every((user) => user.history_only);

  const [choices, setChoices] = useState(() => initialChoices(users, review.draft));
  const editable = users.filter((user) => !user.history_only && !lockedOwner(user));
  const [chosen, setChosen] = useState(
    () =>
      new Set(
        editable
          .filter((user) => !choices[user.source_user_id].owner_id)
          .map((user) => user.source_user_id),
      ),
  );
  const [targets, setTargets] = useState<Record<string, TargetDraft>>({});
  const targetRequests = useRef(new Map<string, AbortController>());
  const targetVersions = useRef(new Map<string, number>());
  const [targetUsers, setTargetUsers] = useState<MediaUser[]>([]);
  const [directoryTemplateId, setDirectoryTemplateId] = useState(templateUserId);
  const [directoryError, setDirectoryError] = useState('');
  const [directoryLoading, setDirectoryLoading] = useState(false);
  const [directoryVersion, reloadDirectory] = useState(0);
  const draft = useSaveMigration(
    api,
    review.previewId,
    review.draft,
    choices,
    !!review.preview.source_server_id,
    review.replaceDraftRevision,
  );
  const conflicts = new Set<string>();
  const seen = new Map<string, string>();
  for (const [source, choice] of Object.entries(choices)) {
    if (!choice.owner_id) continue;
    const key = choice.owner_id + '/' + choice.slot;
    const prior = seen.get(key);
    if (prior) {
      conflicts.add(prior);
      conflicts.add(source);
    }
    seen.set(key, source);
  }
  const blocked =
    pending ||
    draft.saving ||
    !!draft.issue ||
    !!conflicts.size ||
    Object.entries(choices).some(
      ([source, choice]) =>
        choice.target_id && targets[source]?.value?.target_user_id !== choice.target_id,
    );
  const single = chosen.size === 1 ? editable.find((u) => chosen.has(u.source_user_id)) : undefined;
  function assign(member: DiscordMember | null) {
    setChoices((current) => {
      const next = { ...current };
      const occupied = new Set(
        Object.entries(current)
          .filter(([id, row]) => !chosen.has(id) && member && row.owner_id === member.id)
          .map(([, row]) => row.slot),
      );
      for (const slot of member?.occupied_slots ?? []) occupied.add(slot);
      for (const user of editable) {
        const source = user.source_user_id;
        if (!chosen.has(source)) continue;
        const slot = [1, 2, 3].find((number) => !occupied.has(number)) || 1;
        if (member) occupied.add(slot);
        next[source] = {
          ...next[source],
          owner_id: member?.id || '',
          username: member?.username || '',
          slot,
        };
      }
      return next;
    });
    setChosen(new Set());
  }
  useEffect(() => {
    for (const user of users) {
      const choice = review.draft?.choices[user.source_user_id];
      if (choice?.target_id && !user.history_only && !user.mapping_id)
        chooseTarget(user, choice.target_id, choice.target_username);
    }
    return () => {
      for (const request of targetRequests.current.values()) request.abort();
    };
  }, [review.previewId]);
  useEffect(() => {
    if (protectedOnly) return;
    const controller = new AbortController();
    setDirectoryLoading(true);
    setDirectoryError('');
    void api<{ jellyfin: MediaUser[]; template_user_id?: string }>('/api/users', {
      signal: controller.signal,
    })
      .then((value) => {
        if (!controller.signal.aborted) {
          setTargetUsers(value.jellyfin || []);
          setDirectoryTemplateId(value.template_user_id || templateUserId);
        }
      })
      .catch((reason: unknown) => {
        if (!controller.signal.aborted)
          setDirectoryError(
            reason instanceof Error ? reason.message : 'Jellyfin accounts could not be loaded.',
          );
      })
      .finally(() => {
        if (!controller.signal.aborted) setDirectoryLoading(false);
      });
    return () => controller.abort();
  }, [api, protectedOnly, directoryVersion, templateUserId]);

  function chooseTarget(user: PreviewUser, id: string, expectedName?: string) {
    const source = user.source_user_id;
    targetRequests.current.get(source)?.abort();
    const version = (targetVersions.current.get(source) || 0) + 1;
    targetVersions.current.set(source, version);
    if (!id) {
      setTargets((current) => {
        const next = { ...current };
        delete next[source];
        return next;
      });
      return;
    }
    const controller = new AbortController();
    targetRequests.current.set(source, controller);
    setTargets((current) => ({ ...current, [source]: { id, pending: true } }));
    void api<MigrationAccountReview>(
      `/api/migrations/preview/${encodeURIComponent(review.previewId)}/account`,
      {
        method: 'POST',
        body: { source_user_id: source, target_user_id: id },
        signal: controller.signal,
      },
    )
      .then((value) => {
        if (controller.signal.aborted || targetVersions.current.get(source) !== version) return;
        if (
          value.source_user_id !== source ||
          value.target_user_id !== id ||
          !value.review_token ||
          (expectedName && expectedName !== value.target_username)
        )
          throw new Error(
            'The destination account review was incomplete. Choose the account again.',
          );
        setTargets((current) => ({ ...current, [source]: { id, value } }));
      })
      .catch((reason: unknown) => {
        if (!controller.signal.aborted && targetVersions.current.get(source) === version)
          setTargets((current) => ({
            ...current,
            [source]: {
              id,
              error:
                reason instanceof Error ? reason.message : 'The destination could not be reviewed.',
            },
          }));
      })
      .finally(() => {
        if (targetRequests.current.get(source) === controller)
          targetRequests.current.delete(source);
      });
  }

  return (
    <Modal
      title="Review your migration"
      description={
        users.length +
        ' ' +
        (users.length === 1 ? 'account' : 'accounts') +
        ' selected · ' +
        (review.preview.migration_scope === 'played_favorites'
          ? 'played status and favorites'
          : 'played status only')
      }
      wide
      close={pending || draft.saving ? () => {} : close}
      closeDisabled={pending || draft.saving}
      footer={
        <>
          {draft.saving && <span role="status">Saving draft…</span>}
          <button type="button" className="btn" disabled={pending || draft.saving} onClick={close}>
            Cancel
          </button>
          <button
            className="btn btn-primary"
            type="submit"
            form="migration-preview-form"
            disabled={blocked}
          >
            <Icon name="migrate" />
            {pending ? 'Starting migration…' : 'Start migration'}
          </button>
        </>
      }
    >
      <form
        id="migration-preview-form"
        className="form-stack"
        onKeyDown={(event) => {
          if (event.key === 'Enter' && event.target instanceof HTMLInputElement)
            event.preventDefault();
        }}
        onSubmit={(event) => {
          if (blocked) {
            event.preventDefault();
            return;
          }
          startMigration(event);
        }}
      >
        {draft.issue && (
          <p role="alert" className="error-block">
            {draft.issue}{' '}
            <button className="text-button" type="button" onClick={draft.retry}>
              Retry save
            </button>
          </p>
        )}
        {review.preview.source_snapshot_ids && (
          <Callout title="Saved Emby data selected.">
            History includes activity through the backup date.
          </Callout>
        )}
        {editable.length > 0 && (
          <div className="form-stack">
            <div className="migration-account-list">
              {editable.map((user) => {
                const id = user.source_user_id;
                const choice = choices[id];
                return (
                  <label key={id} className="migration-account-choice">
                    <input
                      type="checkbox"
                      className="checkbox"
                      aria-label={'Assign ' + user.username}
                      checked={chosen.has(id)}
                      disabled={pending}
                      onChange={(event) => {
                        const next = new Set(chosen);
                        if (event.target.checked) next.add(id);
                        else next.delete(id);
                        setChosen(next);
                      }}
                    />
                    <span>
                      <strong>{user.source_username || user.username}</strong>
                      <small>
                        {choice.owner_id
                          ? (choice.username ? '@' + choice.username : 'Linked Discord member') +
                            (user.suggested_owner?.id === choice.owner_id ? ' · Suggested' : '')
                          : 'No Discord owner'}
                      </small>
                    </span>
                  </label>
                );
              })}
            </div>
            {chosen.size > 0 && (
              <>
                <DiscordMemberPicker
                  api={api}
                  value={null}
                  onChange={assign}
                  label="Discord owner"
                  suggestedQuery={single?.owner_search || ''}
                  autoSearch={!!single?.owner_search}
                  allowInactive
                  showMembershipStatus={false}
                  disabled={pending}
                />
                <p className="subtle text-small">
                  Choose a member for the {chosen.size} selected{' '}
                  {chosen.size === 1 ? 'account' : 'accounts'}, or leave them unlinked.{' '}
                  {editable.some(
                    (user) =>
                      chosen.has(user.source_user_id) && choices[user.source_user_id].owner_id,
                  ) && (
                    <button
                      className="text-button"
                      type="button"
                      disabled={pending}
                      onClick={() => assign(null)}
                    >
                      Remove selected links
                    </button>
                  )}
                </p>
              </>
            )}
            {editable.some((user) => choices[user.source_user_id].owner_id) && (
              <button
                className="text-button"
                type="button"
                disabled={pending}
                onClick={() =>
                  setChoices((current) =>
                    Object.fromEntries(
                      Object.entries(current).map(([id, row]) => [
                        id,
                        editable.some((user) => user.source_user_id === id)
                          ? { ...row, owner_id: '', username: '', slot: 1 }
                          : row,
                      ]),
                    ),
                  )
                }
              >
                Skip optional links
              </button>
            )}
          </div>
        )}
        {directoryError && (
          <p role="alert">
            {directoryError}{' '}
            <button
              type="button"
              className="text-button"
              onClick={() => reloadDirectory((v) => v + 1)}
            >
              Retry destinations
            </button>
          </p>
        )}
        {!protectedOnly && (
          <p className="subtle text-small">
            Starting approves the owners shown below. New passwords go to eligible Discord members.
            Extra accounts require an available place on their plan.
          </p>
        )}
        {users.map((user) => {
          const source = user.source_user_id;
          const title = user.source_username || user.username;
          const choice = choices[source];
          const target = targets[source];
          const existing = !!(user.target_exists || target?.value);
          const owner = choice?.owner_id;
          const locked = lockedOwner(user);
          return (
            <section key={source} className="preview-user migration-review-account">
              <div className="preview-user-header">
                <UserCell name={title} />
                <span className="status">
                  {user.history_only
                    ? 'Watch history only'
                    : existing
                      ? 'Merge into existing account'
                      : 'Create new account'}
                </span>
              </div>
              {user.history_only ? (
                <p className="subtle text-small">
                  <strong>Protected account · watch history only</strong>
                  <br />
                  <span>Jellyfin account ID: {user.target_user_id}</span>
                </p>
              ) : (
                <>
                  <input type="hidden" name={source} value={owner || ''} />
                  {owner && (
                    <>
                      <p>
                        {locked ? 'Confirmed owner · ' : ''}
                        <strong>
                          {choice.username ? '@' + choice.username : 'Linked Discord member'}
                        </strong>
                        {locked ? ' · Account ' + choice.slot : ''}
                      </p>
                      {!locked && (
                        <label className="field">
                          Account for {title}
                          <select
                            name={'slot-' + source}
                            aria-label={'Membership account slot for ' + user.username}
                            disabled={pending}
                            value={choice.slot}
                            aria-invalid={conflicts.has(source)}
                            onChange={(event) =>
                              setChoices({
                                ...choices,
                                [source]: { ...choice, slot: Number(event.target.value) },
                              })
                            }
                          >
                            {[1, 2, 3].map((n) => (
                              <option key={n} value={n}>
                                Account {n}
                              </option>
                            ))}
                          </select>
                        </label>
                      )}
                      {conflicts.has(source) && (
                        <p className="error-block" role="alert">
                          Account {choice.slot} is already assigned. Choose another number or remove
                          a link.
                        </p>
                      )}
                    </>
                  )}
                  {!user.mapping_id && (
                    <label className="field">
                      Jellyfin destination for {title}
                      <select
                        disabled={pending || directoryLoading}
                        value={choice.target_id || ''}
                        onChange={(event) => {
                          const id = event.target.value;
                          setChoices({
                            ...choices,
                            [source]: {
                              ...choice,
                              target_id: id || undefined,
                              target_username: targetUsers.find((row) => row.Id === id)?.Name,
                            },
                          });
                          chooseTarget(user, id);
                        }}
                      >
                        <option value="">
                          {user.target_exists
                            ? user.username
                            : 'Create new account: ' + user.username}
                        </option>
                        {targetUsers
                          .filter(
                            (candidate) =>
                              candidate.Id !== user.target_user_id &&
                              candidate.Id !== directoryTemplateId &&
                              candidate.Policy?.IsAdministrator === false &&
                              candidate.Policy?.IsDisabled === false,
                          )
                          .map((candidate) => (
                            <option key={candidate.Id} value={candidate.Id}>
                              {candidate.Name}
                            </option>
                          ))}
                      </select>
                    </label>
                  )}
                  {target?.pending && <p role="status">Checking the selected Jellyfin account…</p>}
                  {target?.error && (
                    <p role="alert" className="error-block">
                      {target.error}{' '}
                      <button
                        type="button"
                        className="text-button"
                        onClick={() => chooseTarget(user, target.id, choice.target_username)}
                      >
                        Retry
                      </button>
                    </p>
                  )}
                  {target?.value && (
                    <input
                      type="hidden"
                      name={'account-review-' + source}
                      value={target.value.review_token}
                    />
                  )}
                  {existing && (
                    <p className="subtle text-small">
                      The existing Jellyfin password and account permissions will be preserved.
                    </p>
                  )}
                </>
              )}
              <details>
                <summary>
                  History & matching details for {user.source_username || user.username}
                </summary>
                {user.source_snapshot && <SourceSnapshotNote snapshot={user.source_snapshot} />}
                {user.mapping_id && (
                  <p className="subtle text-small">
                    Mapped Emby account: {user.source_username} → Jellyfin: {user.username}
                  </p>
                )}
                {user.warnings?.map((warning, index) => (
                  <p className="subtle text-small" key={index}>
                    {warning}
                  </p>
                ))}
                {user.stats ? (
                  <>
                    <div className="preview-stats">
                      <div className="preview-stat">
                        <strong>{num(user.stats.source_played)}</strong>
                        <span>Played in Emby</span>
                      </div>
                      {review.preview.migration_scope === 'played_favorites' &&
                        user.stats.source_favorites !== undefined && (
                          <div className="preview-stat">
                            <strong>{num(user.stats.source_favorites)}</strong>
                            <span>Favorites in Emby</span>
                          </div>
                        )}
                      <div className="preview-stat">
                        <strong>{num(user.stats.matched)}</strong>
                        <span>Matched to Jellyfin</span>
                      </div>
                    </div>
                    <Issues
                      label="Unmatched items"
                      items={user.unmatched}
                      count={user.stats.unmatched}
                    />
                    <Issues
                      label="Ambiguous items"
                      items={user.ambiguous}
                      count={user.stats.ambiguous}
                      ambiguous
                    />
                  </>
                ) : (
                  <Callout title="History details deferred">
                    This lightweight review checks accounts without scanning their history. Matching
                    and{' '}
                    {review.preview.migration_scope === 'played_favorites'
                      ? 'played flags and favorites'
                      : 'played flags'}{' '}
                    are read after approval. Counts and item issues will appear in the migration
                    results.
                  </Callout>
                )}
              </details>
            </section>
          );
        })}
        <p className="subtle text-small">
          {review.preview.migration_scope === 'played_favorites'
            ? 'Matched Emby favorites are added even when they have not been watched.'
            : 'Existing Jellyfin personal state stays unchanged.'}
        </p>
        <button
          type="button"
          className="text-button"
          onClick={refreshPreview}
          disabled={pending || draft.saving}
        >
          Refresh accounts
        </button>
      </form>
    </Modal>
  );
}
