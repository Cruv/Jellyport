import { useEffect, useRef, useState } from 'react';
import type {
  IdentityException,
  IdentityReviewRow,
  IdentityReviewSnapshot,
} from '../../server/identity-review-types';
import { Modal, UserCell } from './components';
import { JellyfinOwnerEditor } from './MigrationAccountEditor';
import { Pagination, usePagination } from './ui-layout';
import type { Api, MediaUser, Users } from './types';

const exceptions: Record<IdentityException['kind'], string> = {
  non_media: 'Approved Discord access without media',
  complimentary: 'Complimentary access',
  approved: 'Other approved exception',
};

export function PlanAccounts({
  api,
  source,
  users,
  refresh,
  initialJellyfin,
}: {
  initialJellyfin?: { id: string; name: string };
  api: Api;
  source: 'discord' | 'jellyfin';
  users: Users;
  refresh: () => void;
}) {
  const [query, setQuery] = useState(initialJellyfin?.name ?? '');
  const handoff = useRef(initialJellyfin);
  const [directory, setDirectory] = useState<IdentityReviewSnapshot>();
  const [failure, setFailure] = useState('');
  const [version, reload] = useState(0);
  const [account, edit] = useState<MediaUser>();
  const [selection, select] = useState<IdentityReviewRow>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [kind, choose] = useState<IdentityException['kind'] | ''>('non_media');
  useEffect(() => {
    const controller = new AbortController();
    setDirectory(undefined);
    setFailure('');
    void api<IdentityReviewSnapshot>('/api/identity-review/refresh', {
      method: 'POST',
      body: {},
      signal: controller.signal,
    })
      .then((value) => {
        if (!controller.signal.aborted) {
          if (!value.sources.discord.complete)
            throw Error('Could not load Discord members. Refresh the list.');
          setDirectory(value);
        }
      })
      .catch((reason) => {
        if (!controller.signal.aborted) setFailure(reason.message);
      });
    return () => controller.abort();
  }, [api, version]);
  useEffect(() => {
    const target = handoff.current;
    if (!directory || !target || source !== 'jellyfin') return;
    handoff.current = undefined;
    const current = users.jellyfin.find(
      (user) => user.Id === target.id && user.Name === target.name,
    );
    const row = directory.accounts.find(
      (item) => item.kind === 'jellyfin' && item.id === target.id && item.name === target.name,
    );
    if (
      !directory.sources.jellyfin.complete ||
      !current ||
      !row ||
      row.administrator ||
      row.owner_discord_id ||
      row.ownership_conflict
    ) {
      setFailure(`${target.name} is no longer available for linking. Refresh the list.`);
      return;
    }
    edit(current);
  }, [directory, source, users]);
  const saved = () => {
    edit(undefined);
    select(undefined);
    reload((n) => n + 1);
    refresh();
  };
  const members = directory?.rows.filter((row) => row.member) ?? [];
  const owners = new Map(
    members.flatMap((row) =>
      row.confirmed_accounts
        .filter((a) => a.kind === 'jellyfin')
        .map((a) => [a.id, row.member!.username] as const),
    ),
  );
  const list =
    source === 'discord'
      ? members.map((row) => ({ name: row.member!.username, row, account: undefined }))
      : users.jellyfin.map((account) => ({ name: account.Name, row: undefined, account }));
  const page = usePagination(
    list.filter((item) => item.name.toLowerCase().includes(query.trim().toLowerCase())),
    25,
    query,
    10,
  );
  async function saveException(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || !directory || !selection?.member) return;
    const note = String(new FormData(event.currentTarget).get('note') ?? '').trim();
    setSaving(true);
    setError('');
    try {
      await api('/api/identity-review/apply', {
        method: 'POST',
        body: {
          revision: directory.revision,
          selections: [
            {
              row_id: selection.id,
              discord_user_id: selection.member.id,
              accounts: [],
              stripe_customer_ids: [],
              exception: kind ? { kind, note } : null,
            },
          ],
        },
      });
      saved();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not save the exception.');
    } finally {
      setSaving(false);
    }
  }
  return (
    <>
      {account && (
        <JellyfinOwnerEditor
          account={account}
          api={api}
          close={() => edit(undefined)}
          saved={saved}
        />
      )}
      {selection && (
        <Modal
          title={'Access for @' + selection.member!.username}
          closeDisabled={saving}
          close={() => select(undefined)}
        >
          <form className="form-stack" onSubmit={saveException}>
            <label className="field">
              Gap review exception
              <select
                value={kind}
                onChange={(e) => choose(e.target.value as typeof kind)}
                disabled={saving}
              >
                {Object.entries(exceptions).map(([key, name]) => (
                  <option key={key} value={key}>
                    {name}
                  </option>
                ))}
                {selection.exception && <option value="">Remove exception</option>}
              </select>
            </label>
            {kind && (
              <label className="field">
                Private approval note
                <textarea
                  name="note"
                  maxLength={1000}
                  defaultValue={selection.exception?.note}
                  required
                  disabled={saving}
                />
              </label>
            )}
            {error && <p role="alert">{error}</p>}
            <button type="submit" className="btn btn-primary" disabled={saving}>
              Save exception
            </button>
          </form>
        </Modal>
      )}
      <div className="toolbar">
        <input
          type="search"
          aria-label={source === 'discord' ? 'Search Discord members' : 'Search Jellyfin accounts'}
          value={query}
          placeholder="Search by username…"
          onChange={(e) => setQuery(e.target.value)}
        />
        <button type="button" className="text-button" onClick={() => reload((n) => n + 1)}>
          Refresh list
        </button>
      </div>
      {failure ? (
        <p role="alert">{failure}</p>
      ) : !directory ? (
        <p role="status">Loading accounts…</p>
      ) : (
        <>
          <div className="table-wrap">
            <table className="responsive-table">
              <thead>
                <tr>
                  <th>Username</th>
                  <th>{source === 'discord' ? 'Access exception' : 'Discord owner'}</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {page.items.map(({ name, row, account }) => (
                  <tr key={account?.Id ?? row!.id}>
                    <td data-label="Username">
                      <UserCell name={row ? '@' + name : name} />
                    </td>
                    <td data-label={row ? 'Exception' : 'Discord owner'}>
                      {row
                        ? row.exception
                          ? exceptions[row.exception.kind] + ' · ' + row.exception.note
                          : '—'
                        : owners.has(account!.Id)
                          ? '@' + owners.get(account!.Id)
                          : 'Unassigned'}
                    </td>
                    <td data-label="Action">
                      {row ? (
                        <button
                          type="button"
                          className="text-button"
                          aria-label={'Access exception for ' + name}
                          onClick={() => {
                            select(row);
                            choose(row.exception?.kind ?? 'non_media');
                            setError('');
                          }}
                        >
                          Access exception
                        </button>
                      ) : account!.Policy?.IsAdministrator ||
                        users.template_user_id === account!.Id ? (
                        'Protected'
                      ) : (
                        !owners.has(account!.Id) && (
                          <button
                            type="button"
                            className="text-button"
                            aria-label={'Edit owner for ' + name}
                            onClick={() => edit(account)}
                          >
                            Edit owner
                          </button>
                        )
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Pagination
            label={source === 'discord' ? 'Discord members' : 'Jellyfin accounts'}
            page={page.page}
            total={page.total}
            pageSize={page.pageSize}
            onPageChange={page.setPage}
            onPageSizeChange={page.setPageSize}
          />
        </>
      )}
    </>
  );
}
