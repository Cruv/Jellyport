import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import type {
  IdentityAccount,
  IdentityApproval,
  IdentityException,
  IdentityReviewApplyResult,
  IdentityReviewRow,
  IdentityReviewSnapshot,
} from '../../server/identity-review-types';
import { Callout, Loading } from './components';
import DiscordMemberPicker from './DiscordMemberPicker';
import { num, type Api, type DiscordMember, type Notify } from './types';

const exceptionNames: Record<IdentityException['kind'], string> = {
  non_media: 'Approved Discord access without media',
  complimentary: 'Approved family or complimentary arrangement',
  approved: 'Other approved exception',
};
const keyOf = (account: Pick<IdentityAccount, 'kind' | 'id'>) => `${account.kind}:${account.id}`;
const accountName = (account: IdentityAccount) =>
  `${account.kind === 'emby' ? 'Emby' : 'Jellyfin'} · ${account.name}`;
const memberValue = (row: IdentityReviewRow): DiscordMember | null =>
  row.member
    ? {
        id: row.member.id,
        username: row.member.username,
        display_name: row.member.display_name || null,
        nickname: row.member.nickname || null,
        membership_active: null,
      }
    : null;
function slotOf(account: IdentityAccount, ownerUsername?: string): number {
  if (account.slot) return account.slot;
  if (ownerUsername && account.name.toLocaleLowerCase() === ownerUsername.toLocaleLowerCase())
    return 1;
  const suffix = Number(account.name.match(/_(\d+)$/)?.[1]);
  return suffix >= 1 && suffix <= 3 ? suffix : 1;
}
function initialAccountSelections(row: IdentityReviewRow, member?: DiscordMember) {
  const entries: Record<string, { account: IdentityAccount; slot: number; selected: boolean }> = {};
  for (const account of row.confirmed_accounts)
    entries[keyOf(account)] = {
      account,
      slot: slotOf(account, member?.username || row.member?.username),
      selected: true,
    };
  for (const { account, reliable } of row.suggestions)
    if (!entries[keyOf(account)])
      entries[keyOf(account)] = {
        account,
        slot: slotOf(account, member?.username || row.member?.username),
        selected: reliable && !account.ownership_conflict,
      };
  return entries;
}
function resultMessage(result: IdentityReviewApplyResult) {
  if (result.roles.status === 'not_requested')
    return 'Review annotation saved; account access and Discord roles unchanged.';
  const base = `${num(result.approved)} ${result.approved === 1 ? 'identity' : 'identities'} approved.`;
  if (result.roles.status === 'updated') return `${base} Discord organization roles updated.`;
  if (result.roles.status === 'queued')
    return `${base} Discord organization roles are updating in the background.`;
  if (result.roles.status === 'not_configured')
    return `${base} Configure Discord organization roles to apply tags.`;
  return `${base} Discord role updates need attention. Check bot permissions and retry role synchronization.`;
}

/** Watching a durable job never repeats the approval or starts another role update. */
export function useIdentityRolePolling(
  api: Api,
  notify: Notify,
  active: boolean,
  result: IdentityReviewApplyResult | null,
  onResult: (result: IdentityReviewApplyResult) => void,
  refreshVersion = 0,
) {
  const currentResult = useRef(result);
  currentResult.current = result;
  const taskId = result?.roles.status === 'queued' ? result.roles.task_id : undefined;
  useEffect(() => {
    if (!active || !taskId) return;
    const abort = new AbortController();
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    let failures = 0;
    const current = () =>
      !stopped &&
      !abort.signal.aborted &&
      currentResult.current?.roles.status === 'queued' &&
      currentResult.current.roles.task_id === taskId;
    const progressUnavailable = (message: string) => {
      if (!current()) return;
      stopped = true;
      const previous = currentResult.current!;
      onResult({ ...previous, roles: { ...previous.roles, message } });
      abort.abort();
    };
    const deadline = setTimeout(
      () =>
        progressUnavailable(
          'Role updates continue on the server. Refresh the directory later to check their status.',
        ),
      5 * 60_000,
    );
    async function poll() {
      if (!current()) return;
      try {
        const roles = await api<IdentityReviewApplyResult['roles']>(
          `/api/identity-review/roles/${encodeURIComponent(taskId!)}`,
          { signal: abort.signal },
        );
        if (!current()) return;
        if (
          roles.task_id !== taskId ||
          !['queued', 'updated', 'pending', 'failed'].includes(roles.status)
        )
          throw new Error('Unexpected role progress.');
        failures = 0;
        const next = { ...currentResult.current!, roles };
        onResult(next);
        if (roles.status !== 'queued') {
          stopped = true;
          clearTimeout(deadline);
          notify(resultMessage(next), roles.status === 'failed' || roles.status === 'pending');
          return;
        }
      } catch {
        if (!current()) return;
        failures++;
        if (failures >= 3) {
          clearTimeout(deadline);
          progressUnavailable(
            'Role progress could not be refreshed. The saved job continues on the server; refresh later to check it.',
          );
          notify(
            'Discord role progress could not be refreshed. The saved job will continue in the background.',
            true,
          );
          return;
        }
      }
      if (current()) timer = setTimeout(() => void poll(), failures ? 1500 * 2 ** failures : 1500);
    }
    timer = setTimeout(() => void poll(), 1500);
    return () => {
      stopped = true;
      clearTimeout(timer);
      clearTimeout(deadline);
      abort.abort();
    };
  }, [api, notify, active, taskId, onResult, refreshVersion]);
}

function useIdentityReview(api: Api, notify: Notify, active: boolean) {
  const [snapshot, setSnapshot] = useState<IdentityReviewSnapshot | null>(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [result, setResult] = useState<IdentityReviewApplyResult | null>(null);
  const [rolePollingVersion, setRolePollingVersion] = useState(0);
  const generation = useRef(0);
  const controller = useRef<AbortController | null>(null);
  const changing = useRef(false);
  const mounted = useRef(false);
  useIdentityRolePolling(api, notify, active, result, setResult, rolePollingVersion);
  const read = useCallback(
    async (fresh = false, manual = false) => {
      if (!active || changing.current) return;
      if (manual) setRolePollingVersion((value) => value + 1);
      controller.current?.abort();
      const abort = new AbortController();
      controller.current = abort;
      const current = ++generation.current;
      setBusy('load');
      setError('');
      try {
        const value = await api<IdentityReviewSnapshot>(
          fresh ? '/api/identity-review/refresh' : '/api/identity-review',
          { ...(fresh ? { method: 'POST', body: {} } : {}), signal: abort.signal },
        );
        if (!mounted.current || abort.signal.aborted || generation.current !== current) return;
        if (
          !Array.isArray(value.rows) ||
          !Array.isArray(value.accounts) ||
          !value.revision ||
          !value.summary ||
          !value.sources
        )
          throw new Error('Invalid directory response.');
        setSnapshot(value);
        if (manual) notify('Identity directory refreshed. No accounts or roles were changed.');
      } catch {
        if (!mounted.current || abort.signal.aborted || generation.current !== current) return;
        setSnapshot(null);
        const detail =
          'The identity directory could not be loaded. Check the connected sources and refresh.';
        setError(detail);
        if (manual) notify(detail, true);
      } finally {
        if (mounted.current && !abort.signal.aborted && generation.current === current) setBusy('');
      }
    },
    [active, api, notify],
  );
  useEffect(() => {
    mounted.current = active;
    if (active) void read();
    return () => {
      mounted.current = false;
      generation.current++;
      controller.current?.abort();
      changing.current = false;
    };
  }, [active, read]);
  const apply = async (selections: IdentityApproval[]) => {
    if (!active || changing.current || busy || !snapshot) return null;
    changing.current = true;
    controller.current?.abort();
    const abort = new AbortController();
    controller.current = abort;
    const current = ++generation.current;
    setBusy('apply');
    setError('');
    setResult(null);
    try {
      const value = await api<IdentityReviewApplyResult>('/api/identity-review/apply', {
        method: 'POST',
        body: { revision: snapshot.revision, selections },
        signal: abort.signal,
      });
      if (!mounted.current || abort.signal.aborted || generation.current !== current) return null;
      setResult(value);
      // A reviewed revision is single-use. Require a new directory after any successful apply.
      setSnapshot(null);
      notify(
        resultMessage(value),
        value.roles.status === 'failed' || value.roles.status === 'pending',
      );
      return value;
    } catch {
      if (!mounted.current || abort.signal.aborted || generation.current !== current) return null;
      // The server may have saved links before the response was interrupted. Never replay them.
      setSnapshot(null);
      const detail =
        'Approval could not be confirmed. Refresh the directory and review the saved links before retrying.';
      setError(detail);
      notify(detail, true);
      return null;
    } finally {
      if (generation.current === current) {
        changing.current = false;
        if (mounted.current && !abort.signal.aborted) setBusy('');
      }
    }
  };
  return { snapshot, busy, error, result, read, apply };
}

function ApprovalEditor({
  api,
  row,
  snapshot,
  initialMember,
  confirmedCustomerIds = [],
  busy,
  paused = false,
  submit,
  cancel,
}: {
  api: Api;
  row: IdentityReviewRow;
  snapshot: IdentityReviewSnapshot;
  initialMember?: DiscordMember;
  confirmedCustomerIds?: string[];
  busy: boolean;
  paused?: boolean;
  submit: (value: IdentityApproval) => void;
  cancel: () => void;
}) {
  const id = useId();
  const [member, setMember] = useState<DiscordMember | null>(initialMember || memberValue(row));
  const [customerIds, setCustomerIds] = useState(
    () =>
      new Set(
        row.customers
          .filter(
            (customer) => !customer.linked_discord_id && confirmedCustomerIds.includes(customer.id),
          )
          .map((customer) => customer.id),
      ),
  );
  function selectMember(value: DiscordMember | null) {
    if (value?.id !== member?.id) setCustomerIds(new Set([]));
    setMember(value);
  }
  const [accounts, setAccounts] = useState<
    Record<string, { account: IdentityAccount; slot: number; selected: boolean }>
  >(() => initialAccountSelections(row, initialMember));
  const [otherAccount, setOtherAccount] = useState('');
  const [search, setSearch] = useState('');
  const [exception, setException] = useState<'preserve' | 'none' | IdentityException['kind']>(
    'preserve',
  );
  const [note, setNote] = useState(row.exception?.note || '');
  const [validation, setValidation] = useState('');
  const available = snapshot.accounts.filter(
    (account) =>
      !accounts[keyOf(account)] &&
      !account.ownership_conflict &&
      (!account.owner_discord_id || account.owner_discord_id === member?.id) &&
      account.name.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()),
  );
  const selectedAccounts = Object.values(accounts).filter((item) => item.selected);
  const selectionIssue = !member
    ? ''
    : selectedAccounts.some(
          (item) =>
            item.account.ownership_conflict ||
            (item.account.owner_discord_id && item.account.owner_discord_id !== member?.id),
        )
      ? 'A selected account already has another confirmed owner. Its existing ownership will be preserved.'
      : selectedAccounts.some((item) => !snapshot.sources[item.account.kind].complete)
        ? 'A selected media server is unavailable. Restore its connection before approving that account.'
        : selectedAccounts.some(
              (item) => !Number.isInteger(item.slot) || item.slot < 1 || item.slot > 3,
            )
          ? 'Use account slots from 1 to 3.'
          : selectedAccounts.length > 6 ||
              new Set(selectedAccounts.map((item) => `${item.account.kind}:${item.slot}`)).size !==
                selectedAccounts.length
            ? 'Use a different slot for each account on the same media server, with up to three accounts per server.'
            : '';
  function approve(event: FormEvent) {
    event.preventDefault();
    if (busy || paused) return;
    const annotationOnly =
      !member && exception !== 'preserve' && (exception === 'none' || !!note.trim());
    if (!member && !annotationOnly) return;
    const selected = Object.values(accounts).filter((item) => item.selected);
    if (!annotationOnly && selected.some((item) => item.account.ownership_conflict)) {
      setValidation('Resolve conflicting ownership records before linking this account.');
      return;
    }
    if (
      !annotationOnly &&
      selected.some(
        (item) => item.account.owner_discord_id && item.account.owner_discord_id !== member?.id,
      )
    ) {
      setValidation(
        'A selected media account belongs to another Discord owner. Change the selection.',
      );
      return;
    }
    if (
      !annotationOnly &&
      selected.some((item) => !Number.isInteger(item.slot) || item.slot < 1 || item.slot > 3)
    ) {
      setValidation('Use account slots from 1 to 3.');
      return;
    }
    if (
      !annotationOnly &&
      (selected.length > 6 ||
        new Set(selected.map((item) => `${item.account.kind}:${item.slot}`)).size !==
          selected.length)
    ) {
      setValidation(
        'Use a different slot for each account on the same media server, with up to three accounts per server.',
      );
      return;
    }
    if (!['preserve', 'none'].includes(exception) && !note.trim()) {
      setValidation('Add a private note explaining this approved exception.');
      return;
    }
    setValidation('');
    // A media-only correction belongs to the explicitly selected owner's row.
    // Keep unrelated billing proposals in their original row until separately confirmed.
    const ownerRow =
      member && row.member && row.member.id !== member.id && !customerIds.size
        ? snapshot.rows.find((item) => item.member?.id === member.id)
        : null;
    submit({
      row_id: ownerRow?.id || row.id,
      discord_user_id: member?.id || '',
      stripe_customer_ids: annotationOnly ? [] : [...customerIds],
      accounts: annotationOnly
        ? []
        : selected.map(({ account, slot }) => ({ kind: account.kind, id: account.id, slot })),
      ...(exception === 'preserve'
        ? {}
        : { exception: exception === 'none' ? null : { kind: exception, note: note.trim() } }),
    });
  }
  return (
    <form className="form-stack" onSubmit={approve} aria-label="Review identity associations">
      <Callout title="Link existing accounts; Jellyfin is optional">
        Link existing accounts and update Discord roles. Leave Jellyfin unselected for Emby-only
        members. No accounts are created or migrated.
      </Callout>
      {selectionIssue && (
        <p className="error-block" role="alert">
          {selectionIssue}
        </p>
      )}
      {row.conflict && (
        <p className="error-block" role="alert">
          {row.conflict}
        </p>
      )}
      {row.customers.length > 0 && (
        <fieldset
          className="form-stack"
          disabled={busy || paused}
          style={{ margin: 0, padding: 0, border: 0 }}
        >
          <legend>Billing identity</legend>
          <p className="section-note">
            Account-name matches do not verify billing ownership. Confirm each new Stripe customer
            separately, or leave billing unchanged.
          </p>
          {row.customers.map((customer) => (
            <label className="check-card" key={customer.id}>
              <input
                className="checkbox"
                type="checkbox"
                aria-label={`Confirm Stripe customer ${customer.name || customer.email || customer.id}`}
                checked={customer.linked_discord_id === member?.id || customerIds.has(customer.id)}
                disabled={
                  !member || !!customer.linked_discord_id || !snapshot.sources.stripe.complete
                }
                onChange={(event) =>
                  setCustomerIds((current) => {
                    const next = new Set(current);
                    if (event.target.checked) next.add(customer.id);
                    else next.delete(customer.id);
                    return next;
                  })
                }
              />
              <span>
                <strong>{customer.name || customer.email || customer.id}</strong>
                <small>
                  {customer.statuses.join(', ') || 'Status unavailable'} ·{' '}
                  {customer.linked_discord_id
                    ? 'Already confirmed'
                    : 'Confirm this customer belongs to the selected Discord owner'}
                </small>
              </span>
            </label>
          ))}
          {!snapshot.sources.stripe.complete && (
            <p className="section-note">
              Billing is unavailable. Existing billing links are preserved; media ownership can
              still be reviewed independently.
            </p>
          )}
        </fieldset>
      )}
      <DiscordMemberPicker
        api={api}
        value={member}
        onChange={selectMember}
        suggestedQuery={row.member_candidates[0]?.username || ''}
        disabled={busy || paused}
        allowInactive
      />
      {!member && row.member_candidates.length > 0 && (
        <div className="button-row">
          {row.member_candidates.map((candidate) => (
            <button
              key={candidate.id}
              type="button"
              className="btn"
              disabled={busy || paused}
              onClick={() =>
                selectMember({
                  id: candidate.id,
                  username: candidate.username,
                  display_name: candidate.display_name || null,
                  nickname: candidate.nickname || null,
                  membership_active: null,
                })
              }
            >
              Use suggested @{candidate.username}
            </button>
          ))}
        </div>
      )}
      <fieldset
        disabled={busy || paused}
        className="form-stack"
        style={{ minWidth: 0, margin: 0, padding: 0, border: 0 }}
      >
        <legend>Existing media accounts</legend>
        <p className="section-note">
          Select only accounts this member owns. Discord-only members can leave these empty.
        </p>
        {Object.values(accounts).map(({ account, selected, slot }) => {
          const confirmed = row.confirmed_accounts.some((item) => keyOf(item) === keyOf(account));
          const suggestion = row.suggestions.find((item) => keyOf(item.account) === keyOf(account));
          return (
            <div className="summary-card form-stack" key={keyOf(account)}>
              <label className="check-label">
                <input
                  className="checkbox"
                  type="checkbox"
                  checked={selected}
                  disabled={confirmed || account.ownership_conflict}
                  onChange={(event) =>
                    setAccounts((current) => ({
                      ...current,
                      [keyOf(account)]: {
                        ...current[keyOf(account)],
                        selected: event.target.checked,
                      },
                    }))
                  }
                />
                {accountName(account)}
                {confirmed ? ' · Already confirmed' : ''}
              </label>
              <p className="section-note">
                {account.disabled ? 'Disabled account. ' : ''}
                {account.family ? 'Family account. ' : ''}
                {account.administrator ? 'Administrator. ' : ''}
                {suggestion?.reason}
              </p>
              {selected && (
                <details className="help-disclosure">
                  <summary>Account slot {slot}</summary>
                  <div className="field">
                    <label htmlFor={`${id}-${keyOf(account)}`}>
                      Account slot for {accountName(account)}
                    </label>
                    <input
                      id={`${id}-${keyOf(account)}`}
                      type="number"
                      min={1}
                      max={3}
                      value={slot}
                      disabled={confirmed}
                      onChange={(event) =>
                        setAccounts((current) => ({
                          ...current,
                          [keyOf(account)]: {
                            ...current[keyOf(account)],
                            slot: Number(event.target.value),
                          },
                        }))
                      }
                    />
                  </div>
                </details>
              )}
            </div>
          );
        })}
        {Object.keys(accounts).length === 0 && (
          <p className="section-note">
            No existing media accounts suggested. You can approve the identity without one.
          </p>
        )}
        <details className="help-disclosure">
          <summary>Choose another existing media account</summary>
          <div className="form-stack">
            <div className="field">
              <label htmlFor={`${id}-search`}>Find media accounts</label>
              <input
                id={`${id}-search`}
                type="search"
                value={search}
                onChange={(event) => {
                  setSearch(event.target.value);
                  setOtherAccount('');
                }}
              />
            </div>
            <div className="field">
              <label htmlFor={`${id}-account`}>Available account</label>
              <select
                id={`${id}-account`}
                value={otherAccount}
                onChange={(event) => setOtherAccount(event.target.value)}
              >
                <option value="">Select an existing account</option>
                {available.map((account) => (
                  <option key={keyOf(account)} value={keyOf(account)}>
                    {accountName(account)}
                    {account.disabled ? ' · Disabled' : ''}
                  </option>
                ))}
              </select>
            </div>
            <button
              type="button"
              className="btn"
              disabled={!otherAccount}
              onClick={() => {
                const account = available.find((item) => keyOf(item) === otherAccount);
                if (account)
                  setAccounts((current) => ({
                    ...current,
                    [keyOf(account)]: {
                      account,
                      slot: slotOf(account, member?.username),
                      selected: true,
                    },
                  }));
                setOtherAccount('');
              }}
            >
              Add account to review
            </button>
          </div>
        </details>
      </fieldset>
      <details className="help-disclosure">
        <summary>Record an approved access exception</summary>
        <div className="form-stack">
          <p className="section-note">
            This private review note acknowledges an outlier. It does not grant access, mark
            accounts Family, or exempt a membership from automatic account management.
          </p>
          {row.exception && (
            <p className="section-note">
              Saved: {exceptionNames[row.exception.kind]} · {row.exception.note}
            </p>
          )}
          <div className="field">
            <label htmlFor={`${id}-exception`}>Gap review exception</label>
            <select
              id={`${id}-exception`}
              value={exception}
              onChange={(event) => setException(event.target.value as typeof exception)}
            >
              <option value="preserve">Keep existing review annotation</option>
              <option value="none">Clear review annotation</option>
              {Object.entries(exceptionNames).map(([kind, label]) => (
                <option key={kind} value={kind}>
                  {label}
                </option>
              ))}
            </select>
          </div>
          {!['preserve', 'none'].includes(exception) && (
            <div className="field">
              <label htmlFor={`${id}-note`}>Private approval note</label>
              <textarea
                id={`${id}-note`}
                maxLength={1000}
                value={note}
                onChange={(event) => setNote(event.target.value)}
              />
            </div>
          )}
        </div>
      </details>
      {validation && (
        <p className="error-block" role="alert">
          {validation}
        </p>
      )}
      <div
        className="button-row"
        style={{
          position: 'sticky',
          bottom: -18,
          background: 'var(--surface)',
          zIndex: 2,
          borderTop: '1px solid var(--line)',
          paddingBlock: 12,
        }}
      >
        <button
          className="btn btn-primary"
          type="submit"
          disabled={
            busy ||
            paused ||
            !!selectionIssue ||
            (!member && (exception === 'preserve' || (exception !== 'none' && !note.trim())))
          }
          aria-busy={busy}
        >
          {busy
            ? 'Approving…'
            : member
              ? 'Approve identity & update roles'
              : 'Save review annotation'}
        </button>
        <button className="btn btn-quiet" type="button" disabled={busy} onClick={cancel}>
          Cancel review
        </button>
      </div>
    </form>
  );
}

export function IdentityReviewResult({ result }: { result: IdentityReviewApplyResult | null }) {
  if (!result) return null;
  return (
    <Callout
      title="Identity review saved"
      warning={result.roles.status === 'failed' || result.roles.status === 'pending'}
    >
      <p>{resultMessage(result)}</p>
      {result.roles.message && <p className="section-note">{result.roles.message}</p>}
      {result.warnings.length > 0 && (
        <ul>
          {result.warnings.map((warning, index) => (
            <li key={index}>{warning}</li>
          ))}
        </ul>
      )}
    </Callout>
  );
}

/** Inline final step of the Stripe identity dialog; uses the same reviewed apply as bulk work. */
export function StripeIdentityAccountReview({
  api,
  notify,
  active = true,
  customerId,
  member,
  onApplied,
  onCancel,
  onBusyChange,
}: {
  api: Api;
  notify: Notify;
  demo: boolean;
  active?: boolean;
  customerId: string;
  member: DiscordMember;
  onApplied: (result: IdentityReviewApplyResult) => void;
  onCancel: () => void;
  onBusyChange?: (busy: boolean) => void;
}) {
  const review = useIdentityReview(api, notify, active);
  useEffect(() => {
    onBusyChange?.(!!review.busy);
    return () => onBusyChange?.(false);
  }, [review.busy, onBusyChange]);
  const row = review.snapshot?.rows.find((item) =>
    item.customers.some((customer) => customer.id === customerId),
  );
  return (
    <div className="form-stack" aria-label="Confirm media ownership">
      {review.error && (
        <p className="error-block" role="alert">
          {review.error}
        </p>
      )}
      <IdentityReviewResult result={review.result} />
      {review.busy === 'load' && <Loading>Loading existing media accounts…</Loading>}
      {review.snapshot && !row && (
        <p className="error-block" role="alert">
          This Stripe customer is no longer in the current review. Close the dialog and refresh
          Stripe.
        </p>
      )}
      {review.snapshot && row && (
        <ApprovalEditor
          api={api}
          key={`${review.snapshot.revision}:${row.id}`}
          row={row}
          snapshot={review.snapshot}
          initialMember={member}
          confirmedCustomerIds={[customerId]}
          busy={!!review.busy}
          submit={(selection) =>
            void review.apply([selection]).then((saved) => {
              if (saved) onApplied(saved);
            })
          }
          cancel={onCancel}
        />
      )}
      {!review.snapshot && !review.busy && (
        <button type="button" className="btn" onClick={() => void review.read(true, true)}>
          Refresh account review
        </button>
      )}
    </div>
  );
}
