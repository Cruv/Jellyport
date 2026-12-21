import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Callout, Icon, Modal } from './components';
import DiscordMemberPicker from './DiscordMemberPicker';
import type { StripePriceReview } from '../../server/stripe-routes';
import { Pagination, usePagination } from './ui-layout';
import { date, num, type Api, type DiscordMember, type MembershipTier, type Notify } from './types';

// Only this fixed permission diagnostic may replace the generic sync failure.
// Never render arbitrary persisted provider errors or credential-bearing text.
const invoicePermissionMessage =
  'Stripe denied access to invoices. Enable Invoices Read on the saved restricted key, then run Test & sync Stripe and check membership again.';

export interface StripeIntegrationStatus {
  configured: boolean;
  mode: 'live' | 'test' | null;
  review_only: boolean;
  automation_enabled?: boolean;
  automation_enabled_at?: string | null;
  automation_error?: string | null;
  automation_review_count?: number;
  revision: string;
  running: boolean;
  sync_enabled: boolean;
  last_sync: string | null;
  last_error: string | null;
  subscription_count: number;
  linked_customer_count: number;
  price_tiers: { price_id: string; tier_id: string }[];
  hints: { id: string; username: string; tier: string; observed_at: string }[];
  verification?: {
    owners_checked: number;
    owners_waiting: number;
    failed_owners?: number;
    oversized_owners: number;
    invoice_reads: number;
    verification_ms: number;
    action_ms: number;
  } | null;
  role_cleanup?: {
    enabled: boolean;
    role_ids: string[];
    last_run: string | null;
    running: boolean;
    removed_roles: number;
    failed_members: number;
    readded_members: number;
    last_error: string | null;
    reports: {
      discord_user_id: string;
      status: 'removed' | 'failed' | 'readded' | 'skipped';
      removed_role_ids: string[];
      attempted_at: string;
      message: string;
    }[];
  };
}
interface CleanupRoleOptions {
  roles: { id: string; name: string; manageable: boolean }[];
  can_manage_roles: boolean;
}
export interface StripeSubscriptionReview {
  subscription_id: string;
  customer_id: string;
  customer_name: string | null;
  customer_email: string | null;
  status: string;
  collection_method: 'charge_automatically' | 'send_invoice';
  pause_collection: boolean;
  cancel_at_period_end: boolean;
  current_period_end: string | null;
  prices: { id: string; product_id: string | null; name: string | null }[];
  proposed_discord_id: string | null;
  identity_source: string | null;
  linked_discord_id: string | null;
  linked_discord_username: string | null;
  tier_id: string | null;
}

export default function StripeIntegrationPanel({
  api,
  notify,
  demo,
  tiers,
  active = true,
}: {
  api: Api;
  notify: Notify;
  demo: boolean;
  tiers: MembershipTier[];
  active?: boolean;
}) {
  const [showCleanup, setShowCleanup] = useState(false);
  const [status, setStatus] = useState<StripeIntegrationStatus | null>(null);
  const [subscriptions, setSubscriptions] = useState<StripeSubscriptionReview[]>([]);
  const [matches, setMatches] = useState<StripeMatches>();
  const [matchError, setMatchError] = useState('');
  const customerRead = useRef<AbortController | null>(null);
  const [syncEnabled, setSyncEnabled] = useState(false);
  const [automationEnabled, setAutomationEnabled] = useState(false);
  const [roleCleanupEnabled, setRoleCleanupEnabled] = useState(false);
  const [cleanupRoleIds, setCleanupRoleIds] = useState<string[]>([]);
  const [cleanupRoles, setCleanupRoles] = useState<CleanupRoleOptions | null>(null);
  const [cleanupRolesBusy, setCleanupRolesBusy] = useState(false);
  const [cleanupRolesError, setCleanupRolesError] = useState(false);
  const [cleanupRolesRefresh, setCleanupRolesRefresh] = useState(0);
  const [cleanupRoleQuery, setCleanupRoleQuery] = useState('');
  const [priceTiers, setPriceTiers] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [review, setReview] = useState<StripeSubscriptionReview>();
  const [reviewRevision, setReviewRevision] = useState('');
  const [disconnectRevision, setDisconnectRevision] = useState<string | null>(null);
  const [priceReview, setPriceReview] = useState<StripePriceReview | null>(null);
  const pendingPriceSave = useRef<{ body: Record<string, unknown>; message: string } | null>(null);
  const [member, setMember] = useState<DiscordMember | null>(null);
  const key = useRef<HTMLInputElement | null>(null);
  const initialized = useRef(false);
  const cleanupRolesNotify = useRef(false);
  const configDirty = useRef(false);
  const draftRevision = useRef('');
  const mounted = useRef(false);
  const controller = useRef<AbortController | null>(null);
  const changing = useRef(false);
  const version = useRef(0);
  const acceptStatus = useCallback((value: StripeIntegrationStatus) => {
    setStatus({ ...value });
    setMatches(undefined);
    setMatchError('');
    if (!initialized.current || !configDirty.current) {
      initialized.current = true;
      draftRevision.current = value.revision;
      setSyncEnabled(value.sync_enabled);
      setAutomationEnabled(value.automation_enabled === true);
      setRoleCleanupEnabled(value.role_cleanup?.enabled === true);
      setCleanupRoleIds([...new Set(value.role_cleanup?.role_ids || [])]);
      setPriceTiers(
        Object.fromEntries(value.price_tiers.map((item) => [item.price_id, item.tier_id])),
      );
    }
  }, []);

  const read = useCallback(
    async (manual = false) => {
      if (changing.current) return;
      customerRead.current?.abort();
      setMatches(undefined);
      controller.current?.abort();
      const abort = new AbortController();
      controller.current = abort;
      const current = ++version.current;
      setBusy('load');
      setError('');
      try {
        const value = await api<StripeIntegrationStatus>('/api/stripe/status', {
          signal: abort.signal,
        });
        if (!mounted.current || abort.signal.aborted || current !== version.current) return;
        acceptStatus(value);
        if (manual) notify('Stripe status refreshed.');
      } catch {
        if (!mounted.current || abort.signal.aborted || current !== version.current) return;
        setMatches(undefined);
        const detail = 'Stripe data could not be loaded. Refresh to retry.';
        setError(detail);
        if (manual) notify(detail, true);
      } finally {
        if (mounted.current && !abort.signal.aborted && current === version.current) setBusy('');
      }
    },
    [api, notify, acceptStatus],
  );

  useEffect(() => {
    if (!active) {
      setStatus(null);
      setSubscriptions([]);
      setMatches(undefined);
      setReview(undefined);
      setDisconnectRevision(null);
      return;
    }
    mounted.current = true;
    setPriceReview(null);
    setReview(undefined);
    setMember(null);
    void read();
    const field = key.current;
    return () => {
      mounted.current = false;
      version.current++;
      controller.current?.abort();
      changing.current = false;
      pendingPriceSave.current = null;
      if (field) field.value = '';
      if (key.current) key.current.value = '';
    };
  }, [active, read]);

  useEffect(() => {
    if (
      !active ||
      !status?.configured ||
      status.running ||
      status.last_error ||
      !status.last_sync ||
      status.role_cleanup?.running
    )
      return;
    const controller = new AbortController();
    customerRead.current = controller;
    const { signal } = controller;
    void Promise.all([
      api<{ revision: string; subscriptions: StripeSubscriptionReview[] }>(
        '/api/stripe/subscriptions',
        { signal },
      ),
      api<StripeMatches>('/api/stripe/matches', { signal }),
    ])
      .then(([list, links]) => {
        if (signal.aborted) return;
        if (list.revision !== status.revision || links.status_revision !== status.revision) {
          setMatchError('Billing data changed. Refresh status to reload the current customers.');
          return;
        }
        if (
          !Array.isArray(list.subscriptions) ||
          !Array.isArray(links.matches) ||
          !Array.isArray(links.manual) ||
          !links.revision
        )
          throw Error();
        setSubscriptions(list.subscriptions);
        setMatches(links);
      })
      .catch(() => {
        if (!signal.aborted)
          setMatchError('Could not load Discord matches. Refresh status to retry.');
      });
    return () => controller.abort();
  }, [api, active, status]);

  useEffect(() => {
    if (!active || demo || !showCleanup || !status?.configured) return;
    const abort = new AbortController();
    const manual = cleanupRolesNotify.current;
    cleanupRolesNotify.current = false;
    setCleanupRoles(null);
    setCleanupRolesError(false);
    setCleanupRolesBusy(true);
    void api<CleanupRoleOptions>('/api/stripe/cleanup-roles', { signal: abort.signal })
      .then((value) => {
        if (abort.signal.aborted) return;
        setCleanupRoles(value);
        if (manual) notify('Discord roles refreshed.');
      })
      .catch(() => {
        if (abort.signal.aborted) return;
        setCleanupRolesError(true);
        if (manual)
          notify('Discord roles could not be loaded. Check the bot connection and retry.', true);
      })
      .finally(() => {
        if (!abort.signal.aborted) setCleanupRolesBusy(false);
      });
    return () => abort.abort();
  }, [
    api,
    notify,
    active,
    demo,
    showCleanup,
    status?.configured,
    status?.revision,
    cleanupRolesRefresh,
  ]);

  useEffect(() => {
    if (!active || demo || !(status?.running || status?.role_cleanup?.running) || busy) return;
    const timer = setTimeout(() => void read(), 2500);
    return () => clearTimeout(timer);
  }, [active, demo, status?.running, status?.role_cleanup?.running, busy, read]);

  async function mutate(
    kind: string,
    path: string,
    body: Record<string, unknown>,
    message: string,
    method: 'POST' | 'DELETE' = 'POST',
  ) {
    if (!active || demo || changing.current || busy || !status) return;
    changing.current = true;
    controller.current?.abort();
    const abort = new AbortController();
    controller.current = abort;
    const current = ++version.current;
    setBusy(kind);
    setError('');
    let reviewingPrice = !!body.price_review_token;
    try {
      if (kind === 'save' && !body.price_review_token) {
        const rows = body.price_tiers as StripeIntegrationStatus['price_tiers'];
        const approved = new Map(
          status.price_tiers.map(({ price_id, tier_id }) => [price_id, tier_id]),
        );
        const changed =
          rows.length !== approved.size ||
          rows.some(({ price_id, tier_id }) => approved.get(price_id) !== tier_id);
        if (changed && status.mode === 'live' && !!status.linked_customer_count) {
          reviewingPrice = true;
          const plan = await api<StripePriceReview>('/api/stripe/config/price-review', {
            method: 'POST',
            body: { expected_revision: body.expected_revision, price_tiers: rows },
            signal: abort.signal,
          });
          if (!mounted.current || abort.signal.aborted || current !== version.current) return;
          if (plan.affected.length) {
            pendingPriceSave.current = { body, message };
            setPriceReview(plan);
            return;
          }
        }
      }
      const value = await api<StripeIntegrationStatus>(path, {
        method,
        body,
        signal: abort.signal,
      });
      if (!mounted.current || abort.signal.aborted || current !== version.current) return;
      if (kind === 'save' || kind === 'disconnect') configDirty.current = false;
      acceptStatus(value);
      if ((kind === 'save' && body.api_key) || kind === 'disconnect') {
        setSubscriptions([]);
      }
      if (kind === 'disconnect') {
        setShowCleanup(false);
        if (key.current) key.current.value = '';
        setDisconnectRevision(null);
        setReview(undefined);
        setMember(null);
        setCleanupRoles(null);
        setCleanupRolesError(false);
        setCleanupRolesBusy(false);
      }
      if (kind === 'link' || kind === 'unlink') {
        setReview(undefined);
        setMember(null);
      }
      notify(message);
    } catch (reason: unknown) {
      if (!mounted.current || abort.signal.aborted || current !== version.current) return;
      if (['matches', 'link', 'unlink'].includes(kind)) {
        setMatches(undefined);
        setMatchError('');
      }
      const detail =
        kind === 'save'
          ? reviewingPrice && reason instanceof Error
            ? reason.message
            : 'Stripe settings could not be saved. Refresh to check the saved configuration, then re-enter the key if needed.'
          : kind === 'link' || kind === 'unlink' || kind === 'matches'
            ? 'Could not confirm the link change. Refresh status to see the saved links.'
            : 'The Stripe action could not be completed. Refresh the latest data before retrying.';
      setError(detail);
      notify(detail, true);
    } finally {
      if (current === version.current) {
        changing.current = false;
        if (mounted.current && !abort.signal.aborted) setBusy('');
      }
    }
  }

  function save(event: FormEvent, cleanup = false) {
    event.preventDefault();
    if (!status || busy || changing.current) return;
    const apiKey = key.current?.value.trim();
    if (key.current) key.current.value = '';
    if (!status.configured && !apiKey) {
      setError('Enter a restricted Stripe key before saving.');
      return;
    }
    if (apiKey && !/^rk_(live|test)_\S+$/.test(apiKey)) {
      setError('Use a restricted Stripe key beginning with rk_live_ or rk_test_.');
      return;
    }
    if (
      roleCleanupEnabled &&
      (!syncEnabled ||
        status.mode !== 'live' ||
        !status.last_sync ||
        cleanupRoleIds.length === 0 ||
        (cleanup &&
          (!cleanupRoles?.can_manage_roles ||
            cleanupRoleIds.some(
              (id) => !cleanupRoles.roles.some((role) => role.id === id && role.manageable),
            ))))
    ) {
      const detail =
        'Role cleanup needs a synced live Stripe key, periodic billing refresh, and at least one removable subscriber role. Open Subscriber role cleanup.';
      setError(detail);
      notify(detail, true);
      return;
    }
    void mutate(
      'save',
      '/api/stripe/config',
      {
        ...(apiKey ? { api_key: apiKey } : {}),
        sync_enabled: syncEnabled,
        automation_enabled: automationEnabled,
        role_cleanup_enabled: roleCleanupEnabled,
        role_cleanup_role_ids: cleanupRoleIds,
        expected_revision: draftRevision.current,
        price_tiers: Object.entries(priceTiers)
          .filter(([, tier]) => tier)
          .map(([price_id, tier_id]) => ({ price_id, tier_id })),
      },
      cleanup
        ? 'Subscriber role cleanup settings saved.'
        : automationEnabled
          ? 'Stripe membership automation settings saved. Existing subscribers remain protected by the activation baseline.'
          : 'Stripe settings saved.',
    );
  }

  const prices = useMemo(() => {
    const values = new Map<string, string>();
    for (const row of subscriptions)
      for (const price of row.prices)
        if (!values.has(price.id)) values.set(price.id, price.name || 'Price ' + (values.size + 1));
    for (const id of Object.keys(priceTiers))
      if (!values.has(id)) values.set(id, 'Price ' + (values.size + 1));
    return [...values];
  }, [subscriptions, priceTiers]);
  const byCustomer = new Map(subscriptions.map((row) => [row.customer_id, row]));
  const linked = Array.from(byCustomer.values()).filter((row) => row.linked_discord_id);
  const names = new Map(linked.map((row) => [row.linked_discord_id, row.linked_discord_username]));
  const reviewName = review ? customerName(review) : '';
  const staleReview =
    !!review && (!matches || reviewRevision !== status?.revision || status?.running);
  const closeReview = () => {
    if (changing.current) return;
    setReview(undefined);
    setMember(null);
    if (matches) setError('');
  };
  function editLink(row: StripeSubscriptionReview) {
    if (!matches || busy || demo || changing.current) return;
    setReview(row);
    setReviewRevision(matches.status_revision);
    setMember(null);
    setError('');
  }
  const cleanupPagination = usePagination(status?.role_cleanup?.reports || [], 5);
  const selectedCleanupRoles = cleanupRoleIds.map((id, index) => ({
    id,
    name:
      cleanupRoles?.roles.find((role) => role.id === id)?.name || `Unavailable role ${index + 1}`,
    manageable: cleanupRoles?.roles.some((role) => role.id === id && role.manageable) || false,
  }));
  const availableCleanupRoles = cleanupRoles
    ? [
        ...cleanupRoles.roles,
        ...selectedCleanupRoles.filter(
          (selected) => !cleanupRoles.roles.some((role) => role.id === selected.id),
        ),
      ]
    : [];
  const cleanupRolePagination = usePagination(
    availableCleanupRoles.filter((role) =>
      role.name.toLowerCase().includes(cleanupRoleQuery.trim().toLowerCase()),
    ),
    10,
    cleanupRoleQuery,
  );
  const tierLabel = (id: string | null) =>
    tiers.find((tier) => tier.id === id)?.name ?? 'Unassigned';
  function closePriceReview() {
    pendingPriceSave.current = null;
    setPriceReview(null);
  }

  return (
    <div className="settings-group" aria-label="Stripe billing integration">
      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Stripe subscriptions</h2>
            <p>
              {demo
                ? 'Simulated subscriptions'
                : status
                  ? status.configured
                    ? `${status.mode === 'test' ? 'Test' : 'Live'} restricted key saved`
                    : 'Not connected'
                  : 'Connect billing to Discord identities.'}
            </p>
          </div>
          <button
            className="btn btn-small btn-quiet"
            type="button"
            disabled={!!busy}
            onClick={() => void read(true)}
          >
            <Icon name="refresh" /> Refresh status
          </button>
        </div>
        <div className="panel-body form-stack">
          {error && !review && (
            <p className="error-block" role="alert">
              {error}
            </p>
          )}
          {status && configDirty.current && draftRevision.current !== status.revision && (
            <button
              type="button"
              className="btn btn-quiet"
              disabled={!!busy}
              onClick={() => {
                configDirty.current = false;
                if (key.current) key.current.value = '';
                acceptStatus(status);
                setError('');
              }}
            >
              Reset draft to saved Stripe settings
            </button>
          )}
          {!status && !error && <p role="status">Loading Stripe connection…</p>}
          {status && (
            <>
              <div className="job-meta">
                <span>
                  {status.automation_enabled
                    ? 'Verified billing management'
                    : status.role_cleanup?.enabled
                      ? 'Verified subscriber role cleanup'
                      : 'Billing review only'}
                </span>
                <span>{num(status.subscription_count)} subscriptions</span>
                <span>{num(status.linked_customer_count)} customers linked</span>
                <span>
                  Last successful sync: {status.last_sync ? date(status.last_sync) : 'Not run yet'}
                </span>
              </div>
              {!!status.verification?.owners_waiting && (
                <p className="subtle">
                  {num(status.verification.owners_waiting)} households remain for the next billing
                  pass.
                </p>
              )}
              {!!status.verification?.oversized_owners && (
                <p role="alert">
                  {num(status.verification.oversized_owners)} households exceed the invoice limit.
                  Review their subscriptions in Stripe.
                </p>
              )}
              {!!status.verification?.failed_owners && (
                <p role="alert">
                  Invoice reads failed for {num(status.verification.failed_owners)} households.
                  Retry the sync.
                </p>
              )}
              {status.running && (
                <p role="status">
                  <span className="spinner" /> Reading Stripe subscriptions…
                </p>
              )}
              {status.last_error && (
                <p className="error-block" role="alert">
                  {status.last_error === invoicePermissionMessage
                    ? invoicePermissionMessage
                    : 'The last Stripe sync could not finish. Check the restricted key permissions and retry.'}
                </p>
              )}
              {status.automation_error && (
                <p className="error-block" role="alert">
                  {status.automation_error}
                </p>
              )}
              {!!status.automation_review_count && (
                <p className="section-note">
                  {num(status.automation_review_count)} billing actions require review under
                  Memberships → Events.
                </p>
              )}
              <button
                className="btn btn-primary"
                type="button"
                disabled={demo || !!busy || !status.configured || status.running}
                onClick={() =>
                  void mutate(
                    'sync',
                    '/api/stripe/sync',
                    {},
                    status.role_cleanup?.enabled
                      ? 'Stripe sync started. Expired subscriber roles will be checked under your saved cleanup policy.'
                      : status.automation_enabled
                        ? 'Stripe sync started. Verified billing actions follow your saved automation policy.'
                        : 'Stripe sync started. No media accounts will be changed.',
                  )
                }
              >
                {busy === 'sync' ? 'Starting sync…' : 'Test & sync Stripe'}
              </button>
            </>
          )}
        </div>
      </section>
      {matchError && (
        <p className="error-block" role="alert">
          {matchError}
        </p>
      )}
      {status?.configured &&
        status.last_sync &&
        !status.running &&
        !status.last_error &&
        !error &&
        !matches &&
        !matchError && <p role="status">Matching customers to Discord…</p>}
      {status && matches && (
        <CustomerLinks
          links={matches}
          byCustomer={byCustomer}
          linked={linked}
          disabled={demo || !!busy || status.running}
          edit={editLink}
          confirm={() =>
            void mutate(
              'matches',
              '/api/stripe/matches',
              { revision: matches.revision },
              'Discord matches confirmed.',
            )
          }
        />
      )}
      <details
        className="help-disclosure"
        open={!status?.configured}
        onToggle={(event) => {
          if (!event.currentTarget.open && key.current) key.current.value = '';
        }}
      >
        <summary>Stripe connection</summary>
        <div className="panel-body form-stack">
          <details className="help-disclosure">
            <summary>Exact Stripe key permissions</summary>
            <div className="support-note">
              <p>
                Create a restricted key in Stripe → Developers → API keys. Choose Read for
                Customers, Products, Prices, Subscriptions, Checkout Sessions, and Invoices. Leave
                every other permission at None. To grant invoice access, update the saved key in
                Stripe and run Test &amp; sync Stripe.
              </p>
            </div>
          </details>
          <form
            className="form-stack"
            onSubmit={save}
            aria-label="Stripe connection"
            autoComplete="off"
          >
            <div className="field">
              <label htmlFor="stripe-restricted-key">
                Restricted Stripe API key{' '}
                {status?.configured && <span className="optional mint">saved</span>}
              </label>
              <input
                ref={key}
                id="stripe-restricted-key"
                type="password"
                autoComplete="new-password"
                spellCheck={false}
                onChange={() => {
                  configDirty.current = true;
                }}
                placeholder={status?.configured ? 'Saved · leave blank to keep' : 'rk_live_…'}
                disabled={demo || !!busy || status?.running || !status}
              />
              <small>
                Stored encrypted on the Jellyport server. The field is cleared after submission or
                navigation.
              </small>
              {status?.configured && (
                <small>
                  Replacing the key clears cached billing data and approved customer links; sync and
                  review them again.
                </small>
              )}
            </div>
            <div className="toggle-row">
              <div>
                <label htmlFor="stripe-sync-enabled" className="switch-label">
                  Refresh billing every 15 minutes
                </label>
                <p className="muted text-tiny mt-4">
                  Refreshes the subscription and invoice evidence for access decisions.
                </p>
              </div>
              <label className="toggle">
                <input
                  id="stripe-sync-enabled"
                  type="checkbox"
                  checked={syncEnabled}
                  onChange={(event) => {
                    configDirty.current = true;
                    setSyncEnabled(event.target.checked);
                    if (!event.target.checked) setRoleCleanupEnabled(false);
                  }}
                  disabled={demo || !!busy || status?.running || !status}
                />
                <span className="toggle-track" aria-hidden="true" />
              </label>
            </div>
            <div className="toggle-row">
              <div>
                <label htmlFor="stripe-automation-enabled" className="switch-label">
                  Use verified Stripe billing for membership automation
                </label>
                <p className="muted text-tiny mt-4">
                  Select Stripe under Automation and map your prices first. Enabling captures the
                  existing subscriber baseline.
                </p>
              </div>
              <label className="toggle">
                <input
                  id="stripe-automation-enabled"
                  type="checkbox"
                  checked={automationEnabled}
                  onChange={(event) => {
                    configDirty.current = true;
                    setAutomationEnabled(event.target.checked);
                  }}
                  disabled={
                    demo ||
                    !!busy ||
                    status?.running ||
                    !status ||
                    !status.configured ||
                    status.mode !== 'live' ||
                    !status.last_sync
                  }
                />
                <span className="toggle-track" aria-hidden="true" />
              </label>
            </div>
            {prices.length > 0 && (
              <details className="help-disclosure">
                <summary>Map Stripe prices to membership tiers</summary>
                <div className="form-stack">
                  {prices.map(([id, name]) => (
                    <div className="field" key={id}>
                      <label htmlFor={`stripe-price-${id}`}>{name}</label>
                      <select
                        id={`stripe-price-${id}`}
                        value={priceTiers[id] || ''}
                        disabled={demo || !!busy || status?.running}
                        onChange={(event) => {
                          configDirty.current = true;
                          setPriceTiers((current) => ({ ...current, [id]: event.target.value }));
                        }}
                      >
                        <option value="">Not assigned</option>
                        {tiers.map((tier) => (
                          <option key={tier.id} value={tier.id}>
                            {tier.name} · {tier.account_limit}{' '}
                            {tier.account_limit === 1 ? 'account' : 'accounts'}
                          </option>
                        ))}
                      </select>
                    </div>
                  ))}
                </div>
              </details>
            )}
            <div className="button-row">
              <button
                className="btn btn-primary"
                type="submit"
                disabled={demo || !!busy || status?.running || !status}
              >
                {busy === 'save' ? 'Saving…' : 'Save Stripe settings'}
              </button>
              {status?.configured && (
                <button
                  className="btn btn-danger"
                  type="button"
                  disabled={demo || !!busy}
                  onClick={() => setDisconnectRevision(status.revision)}
                >
                  Disconnect Stripe…
                </button>
              )}
            </div>
          </form>
        </div>
      </details>
      {status?.configured && (
        <details
          className="help-disclosure"
          open={showCleanup}
          onToggle={(event) => setShowCleanup(event.currentTarget.open)}
        >
          <summary>Subscriber role cleanup</summary>
          <div className="panel-body form-stack">
            <p>
              Keep MEE6 role assignment enabled. Jellyport can remove selected roles after paid
              access expires. Family and individual access exceptions stay in place.
            </p>
            {!syncEnabled && (
              <p>
                Turn on Refresh billing every 15 minutes under Stripe connection to use cleanup.
              </p>
            )}
            <form
              className="form-stack"
              aria-label="Subscriber role cleanup"
              onSubmit={(event) => save(event, true)}
            >
              <div className="toggle-row">
                <div>
                  <label htmlFor="stripe-role-cleanup-enabled" className="switch-label">
                    Remove expired subscriber roles automatically
                  </label>
                  <p className="muted text-tiny mt-4">
                    Disabled by default. Requires a synced live key, periodic billing refresh, and a
                    bot allowed to manage the selected roles.
                  </p>
                </div>
                <label className="toggle">
                  <input
                    id="stripe-role-cleanup-enabled"
                    type="checkbox"
                    checked={roleCleanupEnabled}
                    onChange={(event) => {
                      configDirty.current = true;
                      setRoleCleanupEnabled(event.target.checked);
                    }}
                    disabled={
                      demo ||
                      !!busy ||
                      status?.running ||
                      !status ||
                      (!roleCleanupEnabled &&
                        (!status.configured ||
                          status.mode !== 'live' ||
                          !status.last_sync ||
                          !syncEnabled ||
                          !cleanupRoles?.can_manage_roles))
                    }
                  />
                  <span className="toggle-track" aria-hidden="true" />
                </label>
              </div>
              {!status?.configured && (
                <p className="section-note">Connect Stripe and complete a live sync first.</p>
              )}
              {cleanupRolesBusy && <p role="status">Loading Discord subscriber roles…</p>}
              {cleanupRolesError && (
                <p className="error-block" role="alert">
                  Discord roles could not be loaded. Check the bot connection and retry. No selected
                  roles have been changed.
                </p>
              )}
              {cleanupRoles && !cleanupRoles.can_manage_roles && (
                <p className="error-block" role="alert">
                  The bot cannot manage Discord roles. Grant Manage Roles and place its role above
                  the subscriber roles before enabling cleanup.
                </p>
              )}
              {cleanupRoles && (
                <>
                  <div className="field">
                    <label htmlFor="stripe-cleanup-role-search">Find subscriber roles</label>
                    <input
                      id="stripe-cleanup-role-search"
                      type="search"
                      value={cleanupRoleQuery}
                      onChange={(event) => setCleanupRoleQuery(event.target.value)}
                      placeholder="Search Discord role names"
                    />
                    <small>
                      {cleanupRoleIds.length} of 20 selected. Choose only paid subscriber and tier
                      roles. Administrator, managed, protected, and bot-inaccessible roles cannot be
                      selected.
                    </small>
                  </div>
                  <div className="record-list" role="group" aria-label="Subscriber roles">
                    {cleanupRolePagination.items.map((role) => {
                      const selected = cleanupRoleIds.includes(role.id);
                      return (
                        <label className="check-label inline-panel" key={role.id}>
                          <input
                            type="checkbox"
                            className="checkbox"
                            checked={selected}
                            disabled={
                              demo ||
                              !!busy ||
                              status?.running ||
                              (!selected &&
                                (!cleanupRoles.can_manage_roles ||
                                  !role.manageable ||
                                  cleanupRoleIds.length >= 20))
                            }
                            onChange={(event) => {
                              configDirty.current = true;
                              setCleanupRoleIds((current) =>
                                event.target.checked
                                  ? [...new Set([...current, role.id])].slice(0, 20)
                                  : current.filter((id) => id !== role.id),
                              );
                            }}
                          />
                          <span className="text-break">
                            {role.name}
                            {!role.manageable && (
                              <small className="muted"> · Unavailable for subscriber cleanup</small>
                            )}
                          </span>
                        </label>
                      );
                    })}
                    {cleanupRolePagination.total === 0 && (
                      <p className="section-note">No roles match this view.</p>
                    )}
                  </div>
                  <Pagination
                    label="Subscriber roles"
                    page={cleanupRolePagination.page}
                    total={cleanupRolePagination.total}
                    pageSize={cleanupRolePagination.pageSize}
                    onPageChange={cleanupRolePagination.setPage}
                    onPageSizeChange={cleanupRolePagination.setPageSize}
                  />
                </>
              )}
              {cleanupRoleIds.length > 0 &&
                cleanupRoles &&
                selectedCleanupRoles.some((role) => !role.manageable) && (
                  <p className="error-block" role="alert">
                    A selected role is unavailable or protected. Deselect it before enabling
                    cleanup, or disable this policy to save the configuration.
                  </p>
                )}
              <div className="button-row">
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={demo || !!busy || !status || status.running || cleanupRolesBusy}
                >
                  {busy === 'save' ? 'Saving…' : 'Save role cleanup'}
                </button>
                <button
                  type="button"
                  className="btn btn-quiet"
                  disabled={demo || !!busy || cleanupRolesBusy || !status?.configured}
                  onClick={() => {
                    cleanupRolesNotify.current = true;
                    setCleanupRolesRefresh((value) => value + 1);
                    notify('Refreshing Discord roles…');
                  }}
                >
                  <Icon name="refresh" /> Refresh Discord roles
                </button>
              </div>
            </form>
          </div>
          {status?.role_cleanup && (
            <section className="panel">
              <div className="panel-header">
                <div>
                  <h3>Role cleanup results</h3>
                  <p>
                    {status.role_cleanup.running
                      ? 'Checking expired subscriber roles…'
                      : status.role_cleanup.last_run
                        ? `Last check: ${date(status.role_cleanup.last_run)}`
                        : 'No role cleanup check has run yet.'}
                  </p>
                </div>
              </div>
              <div className="panel-body form-stack">
                <div className="job-meta">
                  <span>
                    {num(status.role_cleanup.removed_roles)}{' '}
                    {status.role_cleanup.removed_roles === 1 ? 'role' : 'roles'} removed
                  </span>
                  <span>
                    {num(status.role_cleanup.failed_members)}{' '}
                    {status.role_cleanup.failed_members === 1 ? 'member' : 'members'} with failed
                    removals
                  </span>
                  <span>
                    {num(status.role_cleanup.readded_members)}{' '}
                    {status.role_cleanup.readded_members === 1 ? 'member' : 'members'} with re-added
                    roles
                  </span>
                </div>
                {status.role_cleanup.last_error && (
                  <p className="error-block" role="alert">
                    The last cleanup check could not complete. Check the bot permissions and live
                    Stripe key’s Invoices Read permission. Paused members need explicit approval to
                    retry; follow the retry instructions below.
                  </p>
                )}
                {status.role_cleanup.readded_members > 0 && (
                  <Callout title="Removed subscriber roles were re-added" icon="info">
                    Review the affected members and other bots’ role rules. These members are paused
                    for review. Jellyport never grants these roles, and a paid old invoice does not
                    reactivate a canceled subscription.
                  </Callout>
                )}
                <details className="help-disclosure">
                  <summary>Retry paused cleanup members</summary>
                  <div className="support-note">
                    <p>
                      Jellyport pauses a member after three failed removals or when a removed role
                      is added again. Fix the bot permissions or competing role rules first.
                    </p>
                    <p>
                      To approve another attempt, disable role cleanup and save, then re-enable it
                      and save. Run Test &amp; sync Stripe afterward to verify billing again.
                      Refreshing billing alone keeps paused members held for review.
                    </p>
                  </div>
                </details>
                <div className="record-list">
                  {cleanupPagination.items.map((report, index) => (
                    <article
                      className="summary-card"
                      key={`${report.discord_user_id}:${report.attempted_at}:${index}`}
                    >
                      <div className="text-break">
                        <h4>
                          {report.status === 'removed'
                            ? 'Subscriber roles removed'
                            : report.status === 'readded'
                              ? 'Subscriber roles re-added'
                              : report.status === 'failed'
                                ? 'Role removal needs attention'
                                : 'Roles preserved'}
                        </h4>
                        <p className="text-small">{report.message}</p>
                        <p className="muted text-small">
                          {names.get(report.discord_user_id)
                            ? '@' + names.get(report.discord_user_id)
                            : 'Former member'}{' '}
                          · {date(report.attempted_at)}
                        </p>
                        {report.removed_role_ids.length > 0 && (
                          <p className="text-small">
                            Removed:{' '}
                            {report.removed_role_ids
                              .map(
                                (id) =>
                                  cleanupRoles?.roles.find((role) => role.id === id)?.name ||
                                  'Subscriber role',
                              )
                              .join(', ')}
                          </p>
                        )}
                      </div>
                    </article>
                  ))}
                  {cleanupPagination.total === 0 && (
                    <p className="section-note">No role cleanup reports yet.</p>
                  )}
                </div>
                <Pagination
                  label="Role cleanup reports"
                  page={cleanupPagination.page}
                  total={cleanupPagination.total}
                  pageSize={cleanupPagination.pageSize}
                  onPageChange={cleanupPagination.setPage}
                  onPageSizeChange={cleanupPagination.setPageSize}
                />
              </div>
            </section>
          )}
        </details>
      )}
      {review && active && (
        <Modal
          title={review.linked_discord_id ? 'Unlink ' + reviewName : 'Link ' + reviewName}
          description={review.customer_email || undefined}
          close={closeReview}
          closeDisabled={!!busy}
          footer={
            <>
              <button type="button" className="btn" disabled={!!busy} onClick={closeReview}>
                Cancel
              </button>
              {review.linked_discord_id ? (
                <button
                  type="button"
                  className="btn btn-danger"
                  disabled={demo || !!busy || staleReview}
                  onClick={() =>
                    void mutate(
                      'unlink',
                      '/api/stripe/links/' + encodeURIComponent(review.customer_id),
                      { expected_revision: reviewRevision },
                      'Stripe customer link removed.',
                      'DELETE',
                    )
                  }
                >
                  Remove link
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={demo || !!busy || staleReview || !member}
                  onClick={() =>
                    member &&
                    void mutate(
                      'link',
                      '/api/stripe/links',
                      {
                        customer_id: review.customer_id,
                        discord_user_id: member.id,
                        expected_username: member.username,
                        expected_revision: reviewRevision,
                      },
                      'Linked ' + reviewName + ' to @' + member.username + '.',
                    )
                  }
                >
                  Save link
                </button>
              )}
            </>
          }
        >
          {error ? (
            <p role="alert">{error}</p>
          ) : staleReview ? (
            <p role="alert">Billing data changed. Close this link and refresh status.</p>
          ) : null}
          {review.linked_discord_id ? (
            <p>
              Remove the Stripe link for{' '}
              {review.linked_discord_username
                ? '@' + review.linked_discord_username
                : 'this Discord member'}
              ?
            </p>
          ) : (
            <DiscordMemberPicker
              api={api}
              value={member}
              onChange={setMember}
              allowInactive
              showMembershipStatus={false}
              suggestedQuery={reviewName}
              disabled={!!busy || !!staleReview}
            />
          )}
        </Modal>
      )}
      {priceReview && active && (
        <Modal
          title="Review Stripe price changes"
          description="Confirm the prices, households and exact account slots affected by this save."
          close={closePriceReview}
          wide
          footer={
            <>
              <button className="btn btn-quiet" type="button" onClick={closePriceReview}>
                Cancel
              </button>
              <button
                className="btn btn-primary"
                type="button"
                disabled={demo || !!busy || status?.revision !== priceReview.revision}
                onClick={() => {
                  const pending = pendingPriceSave.current;
                  const token = priceReview.review_token;
                  closePriceReview();
                  if (pending)
                    void mutate(
                      'save',
                      '/api/stripe/config',
                      { ...pending.body, price_review_token: token },
                      pending.message,
                    );
                }}
              >
                Approve price changes
              </button>
            </>
          }
        >
          <div className="form-stack">
            <p>
              Verified billing can apply the new allowance. Review which accounts use slots above
              it.
            </p>
            <ul className="account-slot-list">
              {priceReview.mappings.map(
                ({ price_id, previous_tier_id, tier_id, account_limit }) => (
                  <li key={price_id} className="text-break">
                    <strong>
                      {prices.find(([id]) => id === price_id)?.[1] ?? 'Unassigned price'}
                    </strong>
                    <span>
                      {tierLabel(previous_tier_id)} → {tierLabel(tier_id)}
                      {account_limit !== null &&
                        ` · ${account_limit} ${account_limit === 1 ? 'slot' : 'slots'}`}
                    </span>
                  </li>
                ),
              )}
            </ul>
            <p>{num(priceReview.affected.length)} affected households</p>
            {priceReview.affected.map((household) => (
              <section key={household.discord_user_id} className="summary-card form-stack">
                <h3>{household.username}</h3>
                <p className="section-note text-break">{household.slots} saved slots</p>
                {household.price_ids.map((id) => {
                  const change = priceReview.mappings.find(({ price_id }) => price_id === id);
                  if (!change) return null;
                  return (
                    <p key={id} className="text-break">
                      {tierLabel(change.tier_id)}{' '}
                      {change.account_limit !== null &&
                        `· ${change.account_limit} proposed ${change.account_limit === 1 ? 'slot' : 'slots'}`}
                    </p>
                  );
                })}
                <ul className="account-slot-list">
                  {household.accounts.map((account) => (
                    <li
                      key={JSON.stringify([
                        account.kind,
                        account.id,
                        account.slot,
                        account.username,
                      ])}
                      className="text-break"
                    >
                      <strong>{account.username}</strong>
                      <span>
                        {account.kind === 'emby' ? 'Emby' : 'Jellyfin'} · Slot {account.slot}{' '}
                      </span>
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </div>
        </Modal>
      )}
      {disconnectRevision && active && (
        <Modal
          title="Disconnect Stripe?"
          description="Clear Jellyport’s saved billing connection and customer links."
          close={() => {
            if (!busy) setDisconnectRevision(null);
          }}
          closeDisabled={!!busy}
          footer={
            <>
              <button
                className="btn btn-quiet"
                type="button"
                disabled={!!busy}
                onClick={() => setDisconnectRevision(null)}
              >
                Cancel
              </button>
              <button
                className="btn btn-danger"
                type="button"
                disabled={demo || !!busy || status?.revision !== disconnectRevision}
                onClick={() =>
                  void mutate(
                    'disconnect',
                    '/api/stripe/disconnect',
                    { expected_revision: disconnectRevision },
                    'Stripe disconnected. Saved billing data and identity links cleared.',
                  )
                }
              >
                {busy === 'disconnect' ? 'Disconnecting…' : 'Disconnect and clear billing data'}
              </button>
            </>
          }
        >
          <p>
            This removes the saved API key, cached subscription data, approved customer links,
            identity hints, and price mappings from Jellyport. Automatic billing refresh stops.
          </p>
          <p>
            Stripe subscriptions and media accounts remain unchanged. Revoke the restricted key in
            Stripe as well if it will no longer be used.
          </p>
          {status?.revision !== disconnectRevision && (
            <p className="error-block" role="alert">
              Stripe data changed. Cancel and reopen this confirmation.
            </p>
          )}
        </Modal>
      )}
    </div>
  );
}

interface StripeMatches {
  status_revision: string;
  revision: string;
  matches: Array<{
    customer_id: string;
    customer_name: string | null;
    discord_user_id: string;
    username: string;
  }>;
  manual: Array<{ customer_id: string; customer_name: string | null; reason: string }>;
}

const customerName = (row: StripeSubscriptionReview) =>
  row.customer_name || row.customer_email || 'Unnamed customer';

function CustomerLinks({
  links,
  byCustomer,
  linked,
  disabled,
  confirm,
  edit,
}: {
  links: StripeMatches;
  byCustomer: Map<string, StripeSubscriptionReview>;
  linked: StripeSubscriptionReview[];
  disabled: boolean;
  confirm: () => void;
  edit: (row: StripeSubscriptionReview) => void;
}) {
  const matched = links.matches.map((candidate) => ({
    ...candidate,
    customer: byCustomer.get(candidate.customer_id),
  }));
  const manual = links.manual.map((entry) => ({
    ...entry,
    customer: byCustomer.get(entry.customer_id),
  }));
  if ([...matched, ...manual].some(({ customer }) => !customer || customer.linked_discord_id))
    return <p role="alert">Customer links changed. Refresh status to reload the list.</p>;
  return (
    <>
      {!!matched.length && (
        <section className="panel">
          <div className="panel-header">
            <h3>Confirm Discord matches</h3>
            <button type="button" className="btn btn-primary" disabled={disabled} onClick={confirm}>
              Confirm {num(matched.length)} {matched.length === 1 ? 'match' : 'matches'}
            </button>
          </div>
          <ul className="account-slot-list">
            {matched.map(({ customer_id, customer, username }) => (
              <li key={customer_id}>
                <span className="text-break">
                  {customerName(customer!)} → <strong>@{username}</strong>
                </span>
                <button
                  type="button"
                  className="text-button"
                  aria-label={'Edit ' + customerName(customer!)}
                  disabled={disabled}
                  onClick={() => edit(customer!)}
                >
                  Edit
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      {!!manual.length && (
        <section className="panel">
          <div className="panel-header">
            <h3>Needs a member</h3>
          </div>
          <CustomerRows
            rows={manual.map(({ customer, reason }) => ({ customer: customer!, reason }))}
            edit={edit}
            disabled={disabled}
          />
        </section>
      )}
      {!!linked.length && (
        <details className="help-disclosure">
          <summary>Linked customers ({num(linked.length)})</summary>
          <CustomerRows
            rows={linked.map((customer) => ({
              customer,
              reason: customer.linked_discord_username
                ? '@' + customer.linked_discord_username
                : 'Linked member',
            }))}
            edit={edit}
            disabled={disabled}
            linked
          />
        </details>
      )}
    </>
  );
}

function CustomerRows({
  rows,
  edit,
  disabled,
  linked = false,
}: {
  rows: Array<{ customer: StripeSubscriptionReview; reason: string }>;
  edit: (row: StripeSubscriptionReview) => void;
  disabled: boolean;
  linked?: boolean;
}) {
  const [query, setQuery] = useState('');
  const search = query.trim().toLowerCase();
  const filtered = rows.filter(({ customer, reason }) =>
    [customerName(customer), customer.customer_email, reason].some((text) =>
      text?.toLowerCase().includes(search),
    ),
  );
  const page = usePagination(filtered, 25, query);
  const visible = rows.length <= 25 ? filtered : page.items;
  const action = linked ? 'Unlink' : 'Link';
  const label = linked ? 'Linked customers' : 'Customers needing a member';
  return (
    <div className="panel-body form-stack">
      {(rows.length > page.pageSize || query) && (
        <input
          type="search"
          aria-label={'Search ' + label.toLowerCase()}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Search by name or email"
        />
      )}
      <ul className="account-slot-list">
        {visible.map(({ customer, reason }) => (
          <li key={customer.customer_id}>
            <div className="text-break">
              <strong>{customerName(customer)}</strong>
              {customer.customer_name && customer.customer_email && (
                <span> · {customer.customer_email}</span>
              )}
              <p className="muted text-small">{reason}</p>
            </div>
            <button
              type="button"
              className="text-button"
              disabled={disabled}
              aria-label={action + ' ' + customerName(customer)}
              onClick={() => edit(customer)}
            >
              {action}
            </button>
          </li>
        ))}
      </ul>
      {!page.total && <p>No customers match this search.</p>}
      {rows.length > 25 && (
        <Pagination
          label={label}
          page={page.page}
          total={page.total}
          pageSize={page.pageSize}
          onPageChange={page.setPage}
          onPageSizeChange={page.setPageSize}
        />
      )}
    </div>
  );
}
