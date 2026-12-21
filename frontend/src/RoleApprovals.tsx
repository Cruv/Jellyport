import { useEffect, useRef, useState } from 'react';
import type { Api, Notify } from './types';

type Action = 'welcome' | 'disable';
type Reviews = Record<
  Action,
  { revision: string; members: Array<{ username: string; excluded?: string[] }> }
>;

export function RoleApprovals({
  api,
  notify,
  refresh,
}: {
  api: Api;
  notify: Notify;
  refresh: () => void;
}) {
  const [rows, setRows] = useState<Reviews>();
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const path = '/api/discord/role-review';
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      if (pending.current) return;
      try {
        const value = await api<Reviews>(path, { signal: controller.signal });
        if (!controller.signal.aborted && !pending.current) setRows(value);
      } catch {
        if (!controller.signal.aborted) setRows(undefined);
      }
    }
    void load();
    const timer = setInterval(load, 15000);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [api]);
  async function approve(action: Action) {
    if (!rows || pending.current) return;
    pending.current = true;
    setBusy(true);
    try {
      setRows(
        await api<Reviews>(path, {
          method: 'POST',
          body: { action, revision: rows[action].revision },
        }),
      );
      refresh();
      notify('Approval recorded. See Events for each member.');
    } catch (error) {
      setRows(undefined);
      notify(error instanceof Error ? error.message : 'Refresh members before approving.', true);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return (
    <>
      {(['welcome', 'disable'] as const).map((action) => {
        const members = rows?.[action]?.members;
        if (!members?.length) return null;
        const reduction = action === 'disable' && members.some((member) => member.excluded?.length);
        return (
          <div className="form-stack" key={action}>
            <strong>
              {members.length} {members.length === 1 ? 'member' : 'members'}{' '}
              {action === 'welcome'
                ? members.length === 1
                  ? 'already qualifies'
                  : 'already qualify'
                : reduction
                  ? 'would lose access to some accounts'
                  : 'would lose access'}
            </strong>
            <p>
              {members
                .map(
                  (member) =>
                    '@' +
                    member.username +
                    (member.excluded?.length ? ' (' + member.excluded.join(', ') + ')' : ''),
                )
                .join(', ')}
            </p>
            <div>
              <button
                type="button"
                disabled={busy}
                className="btn btn-primary"
                onClick={() => void approve(action)}
              >
                {action === 'welcome'
                  ? 'Approve and welcome'
                  : reduction
                    ? 'Approve access changes'
                    : 'Approve household disables'}
              </button>
            </div>
          </div>
        );
      })}
    </>
  );
}
