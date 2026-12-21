// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import StripeIntegrationPanel, {
  type StripeIntegrationStatus,
  type StripeSubscriptionReview,
} from './StripeIntegrationPanel';
import type { Api, ApiOptions } from './types';
import { STRIPE_INVOICE_PERMISSION_MESSAGE } from '../../server/stripe-client';

const initial: StripeIntegrationStatus = {
  configured: false,
  mode: null,
  review_only: true,
  revision: 'revision-1',
  running: false,
  sync_enabled: false,
  last_sync: null,
  last_error: null,
  subscription_count: 0,
  linked_customer_count: 0,
  price_tiers: [],
  hints: [],
};
const connected: StripeIntegrationStatus = {
  ...initial,
  configured: true,
  mode: 'test',
  last_sync: '2026-10-20T01:00:00Z',
  subscription_count: 1,
};
const cleanupStatus: StripeIntegrationStatus = {
  ...connected,
  mode: 'live',
  sync_enabled: true,
  automation_enabled: false,
  price_tiers: [{ price_id: 'price_synthetic', tier_id: 'sloop' }],
  role_cleanup: {
    enabled: false,
    role_ids: [],
    last_run: null,
    running: false,
    removed_roles: 0,
    failed_members: 0,
    readded_members: 0,
    last_error: null,
    reports: [],
  },
};
const cleanupRoles = {
  can_manage_roles: true,
  roles: [
    { id: '111111111111111111', name: 'Synthetic subscriber', manageable: true },
    { id: '222222222222222222', name: 'Synthetic tier', manageable: true },
    { id: '333333333333333333', name: 'Synthetic administrator', manageable: false },
  ],
};
const row: StripeSubscriptionReview = {
  subscription_id: 'sub_synthetic',
  customer_id: 'cus_synthetic',
  customer_name: 'Synthetic member',
  customer_email: 'synthetic@example.test',
  status: 'active',
  collection_method: 'charge_automatically',
  pause_collection: false,
  cancel_at_period_end: true,
  current_period_end: '2026-11-20T01:00:00Z',
  prices: [{ id: 'price_synthetic', product_id: 'prod_synthetic', name: 'Sloop' }],
  proposed_discord_id: '123456789012345678',
  identity_source: 'Checkout metadata',
  linked_discord_id: null,
  linked_discord_username: null,
  tier_id: null,
};
const discordMember = {
  id: '123456789012345678',
  username: 'synthetic.member',
  display_name: 'Synthetic member',
  nickname: null,
  membership_active: false,
};
const tiers = [{ id: 'sloop', name: 'Sloop', plan_name: 'Sloop Plan', account_limit: 1 }];
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
function page(
  status = initial,
  rows = [row],
  respond?: Api,
  extra: { active?: boolean; demo?: boolean; customLinks?: boolean } = {},
) {
  let revision = status.revision;
  const api = vi.fn(async <T,>(path: string, options?: ApiOptions) => {
    if (path.startsWith('/api/discord/members?'))
      return { members: [discordMember], truncated: false } as T;
    if (!extra.customLinks) {
      if (path === '/api/stripe/subscriptions') return { revision, subscriptions: rows } as T;
      if (path === '/api/stripe/matches' && !options?.method)
        return {
          revision: 'match-revision',
          status_revision: revision,
          matches: [],
          manual: rows
            .filter((r) => !r.linked_discord_id)
            .map(({ customer_id, customer_name }) => ({
              customer_id,
              customer_name,
              reason: 'Choose the Discord member.',
            })),
        } as T;
    }
    if (respond) {
      const result = await respond<T>(path, options);
      if (
        result &&
        typeof result === 'object' &&
        'configured' in result &&
        'revision' in result &&
        typeof result.revision === 'string'
      )
        revision = result.revision;
      return result;
    }
    if (path === '/api/stripe/cleanup-roles') return cleanupRoles as T;
    return status as T;
  }) as Api;
  const notify = vi.fn();
  const props = { api, notify, demo: extra.demo ?? false, tiers, active: extra.active };
  return { ...render(<StripeIntegrationPanel {...props} />), api, notify, props };
}
const cleanupDetails = () =>
  fireEvent.click(screen.getByText('Subscriber role cleanup', { selector: 'summary' }));
const save = () => fireEvent.submit(screen.getByRole('form', { name: 'Stripe connection' }));

describe('Stripe integration settings', () => {
  it('previews effective price changes and saves only after approving the exact household slots', async () => {
    const live = {
      ...cleanupStatus,
      linked_customer_count: 1,
      price_tiers: [{ price_id: 'price_synthetic', tier_id: 'galleon' }],
    };
    const change = { price_id: 'price_synthetic', tier_id: 'sloop' };
    const { api } = page(live, [row], async <T,>(path: string, options?: ApiOptions) => {
      if (path === '/api/stripe/config/price-review')
        return {
          revision: live.revision,
          mappings: [{ ...change, previous_tier_id: 'galleon', account_limit: 1 }],
          affected: [
            {
              discord_user_id: '123456789012345678',
              username: 'Synthetic household',
              slots: 3,
              accounts: [
                { kind: 'jellyfin', id: 'exact-slot-3', username: 'synthetic-third', slot: 3 },
              ],
              price_ids: [change.price_id],
            },
          ],
          review_token: 'one-use-synthetic-review',
        } as T;
      if (path === '/api/stripe/config' && options?.method === 'POST')
        return { ...live, price_tiers: [change], revision: 'revision-saved' } as T;
      return live as T;
    });
    await screen.findByText('Live restricted key saved');
    const select = await screen.findByLabelText('Sloop', { selector: 'select' });
    fireEvent.change(select, { target: { value: 'sloop' } });
    const save = () =>
      fireEvent.click(screen.getByRole('button', { name: 'Save Stripe settings' }));
    save();
    let dialog = await screen.findByRole('dialog', { name: 'Review Stripe price changes' });
    expect(within(dialog).getByText('Synthetic household')).toBeTruthy();
    expect(within(dialog).getByText(/Account 3/)).toBeTruthy();
    expect(within(dialog).getByText('synthetic-third')).toBeTruthy();
    expect(dialog.textContent).not.toContain('exact-slot-3');
    expect(vi.mocked(api).mock.calls.some(([path]) => path === '/api/stripe/config')).toBe(false);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(vi.mocked(api).mock.calls.some(([path]) => path === '/api/stripe/config')).toBe(false);

    save();
    dialog = await screen.findByRole('dialog', { name: 'Review Stripe price changes' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Approve price changes' }));
    await waitFor(() =>
      expect(api).toHaveBeenCalledWith(
        '/api/stripe/config',
        expect.objectContaining({
          method: 'POST',
          body: expect.objectContaining({
            expected_revision: live.revision,
            price_tiers: [change],
            price_review_token: 'one-use-synthetic-review',
          }),
        }),
      ),
    );
  });
  it.each(['Connection', 'Role cleanup'])(
    'turns cleanup off when periodic billing refresh is disabled from %s',
    async (section) => {
      const selected = [cleanupRoles.roles[0]!.id];
      const p = page({
        ...cleanupStatus,
        role_cleanup: { ...cleanupStatus.role_cleanup!, enabled: true, role_ids: selected },
      });
      await screen.findByText('Live restricted key saved');
      if (section === 'Role cleanup') {
        cleanupDetails();
        await screen.findByLabelText('Synthetic subscriber');
        fireEvent.click(screen.getByLabelText('Refresh billing every 15 minutes'));
        expect(
          screen.getByLabelText('Remove expired subscriber roles automatically'),
        ).toHaveProperty('checked', false);
        expect(screen.getByLabelText('Synthetic subscriber')).toHaveProperty('checked', true);
        fireEvent.submit(screen.getByRole('form', { name: 'Subscriber role cleanup' }));
      } else {
        fireEvent.click(screen.getByLabelText('Refresh billing every 15 minutes'));
        save();
      }
      await waitFor(() =>
        expect(p.api).toHaveBeenCalledWith(
          '/api/stripe/config',
          expect.objectContaining({
            body: expect.objectContaining({
              sync_enabled: false,
              role_cleanup_enabled: false,
              role_cleanup_role_ids: selected,
              automation_enabled: false,
              price_tiers: cleanupStatus.price_tiers,
            }),
          }),
        ),
      );
    },
  );

  it('saves selected cleanup roles independently of media automation and preserves price mappings', async () => {
    let status = cleanupStatus;
    const p = page(status, [], async <T,>(path: string, options?: ApiOptions) => {
      if (path === '/api/stripe/cleanup-roles') return cleanupRoles as T;
      if (path === '/api/stripe/config') {
        status = {
          ...status,
          revision: 'revision-2',
          role_cleanup: {
            ...status.role_cleanup!,
            enabled: true,
            role_ids: [cleanupRoles.roles[0]!.id],
          },
        };
        expect(options?.body).toEqual({
          expected_revision: 'revision-1',
          sync_enabled: true,
          automation_enabled: false,
          role_cleanup_enabled: true,
          role_cleanup_role_ids: [cleanupRoles.roles[0]!.id],
          price_tiers: cleanupStatus.price_tiers,
        });
      }
      return status as T;
    });
    await screen.findByText('Live restricted key saved');
    expect(p.api).not.toHaveBeenCalledWith('/api/stripe/cleanup-roles', expect.anything());
    cleanupDetails();
    const role = await screen.findByLabelText('Synthetic subscriber');
    expect(screen.getByLabelText('Remove expired subscriber roles automatically')).toHaveProperty(
      'checked',
      false,
    );
    expect(screen.getByText(/Keep MEE6 role assignment enabled/)).toBeTruthy();
    expect(screen.getByText(/Family and individual access exceptions/)).toBeTruthy();
    fireEvent.click(role);
    fireEvent.click(screen.getByLabelText('Remove expired subscriber roles automatically'));
    fireEvent.submit(screen.getByRole('form', { name: 'Subscriber role cleanup' }));
    await waitFor(() =>
      expect(p.notify).toHaveBeenCalledWith('Subscriber role cleanup settings saved.'),
    );
    expect(screen.getByText('Verified subscriber role cleanup')).toBeTruthy();
    expect(
      (p.api as ReturnType<typeof vi.fn>).mock.calls.every(([path]) =>
        path.startsWith('/api/stripe/'),
      ),
    ).toBe(true);
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
  });

  it('shares sync and automation drafts across connection and cleanup controls without discarding pending changes', async () => {
    const p = page({ ...cleanupStatus, sync_enabled: false });
    await screen.findByText('Live restricted key saved');
    fireEvent.click(screen.getByLabelText('Use verified Stripe billing for membership automation'));
    cleanupDetails();
    await screen.findByLabelText('Synthetic subscriber');
    const enable = screen.getByLabelText('Remove expired subscriber roles automatically');
    expect(enable).toHaveProperty('disabled', true);
    fireEvent.click(screen.getByLabelText('Refresh billing every 15 minutes'));
    expect(enable).toHaveProperty('disabled', false);
    fireEvent.click(screen.getByLabelText('Synthetic tier'));
    fireEvent.click(enable);
    fireEvent.submit(screen.getByRole('form', { name: 'Subscriber role cleanup' }));
    await waitFor(() =>
      expect(p.notify).toHaveBeenCalledWith('Subscriber role cleanup settings saved.'),
    );
    expect(p.api).toHaveBeenCalledWith(
      '/api/stripe/config',
      expect.objectContaining({
        body: expect.objectContaining({
          sync_enabled: true,
          automation_enabled: true,
          role_cleanup_enabled: true,
          role_cleanup_role_ids: [cleanupRoles.roles[1]!.id],
          price_tiers: cleanupStatus.price_tiers,
        }),
      }),
    );
  });

  it('requires a synced live key and selected safe roles before enabling cleanup', async () => {
    const p = page({ ...cleanupStatus, mode: 'test' });
    await screen.findByText('Test restricted key saved');
    cleanupDetails();
    await screen.findByLabelText('Synthetic subscriber');
    expect(screen.getByLabelText('Remove expired subscriber roles automatically')).toHaveProperty(
      'disabled',
      true,
    );
    expect(screen.getByLabelText(/Synthetic administrator/)).toHaveProperty('disabled', true);
    expect(screen.getByText(/Requires a synced live key/)).toBeTruthy();
    expect(p.api).not.toHaveBeenCalledWith('/api/stripe/config', expect.anything());
  });

  it('bounds selected roles, allows unavailable roles to be deselected, and escapes role names', async () => {
    const selectedIds = Array.from({ length: 20 }, (_, index) =>
      String(100000000000000000n + BigInt(index)),
    );
    const roles = selectedIds
      .slice(1)
      .map((id, index) => ({ id, name: `Synthetic role ${index + 2}`, manageable: true }));
    const p = page(
      { ...cleanupStatus, role_cleanup: { ...cleanupStatus.role_cleanup!, role_ids: selectedIds } },
      [],
      async <T,>(path: string) => {
        if (path === '/api/stripe/cleanup-roles')
          return {
            can_manage_roles: true,
            roles: [
              ...roles,
              { id: '444444444444444444', name: '<img src=x onerror=alert(1)>', manageable: true },
            ],
          } as T;
        return {
          ...cleanupStatus,
          role_cleanup: { ...cleanupStatus.role_cleanup!, role_ids: selectedIds },
        } as T;
      },
    );
    await screen.findByText('Live restricted key saved');
    cleanupDetails();
    await screen.findByLabelText('Find subscriber roles');
    const search = screen.getByLabelText('Find subscriber roles');
    fireEvent.change(search, { target: { value: '<img' } });
    const extra = await screen.findByLabelText('<img src=x onerror=alert(1)>');
    expect(extra).toHaveProperty('disabled', true);
    expect(document.querySelector('img')).toBeNull();
    fireEvent.change(search, { target: { value: 'Unavailable role' } });
    const missing = screen.getByLabelText(/Unavailable role 1 ·/);
    expect(document.body.textContent).not.toContain(selectedIds[0]);
    expect(missing).toHaveProperty('checked', true);
    expect(missing).toHaveProperty('disabled', false);
    fireEvent.click(missing);
    fireEvent.change(search, { target: { value: '<img' } });
    fireEvent.click(screen.getByLabelText('<img src=x onerror=alert(1)>'));
    expect(screen.getByText(/20 of 20 selected/)).toBeTruthy();
    expect(p.api).not.toHaveBeenCalledWith('/api/stripe/config', expect.anything());
  });

  it('preserves a cleanup draft and its original revision across a status refresh', async () => {
    let revision = 'revision-1';
    const p = page(cleanupStatus, [], async <T,>(path: string) => {
      if (path === '/api/stripe/cleanup-roles') return cleanupRoles as T;
      return { ...cleanupStatus, revision } as T;
    });
    await screen.findByText('Live restricted key saved');
    cleanupDetails();
    fireEvent.click(await screen.findByLabelText('Synthetic subscriber'));
    fireEvent.click(screen.getByLabelText('Remove expired subscriber roles automatically'));
    revision = 'revision-2';
    fireEvent.click(screen.getByRole('button', { name: 'Refresh status' }));
    await screen.findByRole('button', { name: 'Reset draft to saved Stripe settings' });
    await waitFor(() =>
      expect(screen.getByLabelText('Synthetic subscriber')).toHaveProperty('checked', true),
    );
    fireEvent.submit(screen.getByRole('form', { name: 'Subscriber role cleanup' }));
    await waitFor(() =>
      expect(p.api).toHaveBeenCalledWith(
        '/api/stripe/config',
        expect.objectContaining({
          body: expect.objectContaining({
            expected_revision: 'revision-1',
            role_cleanup_enabled: true,
          }),
        }),
      ),
    );
  });

  it('shows cleanup failures and re-added role reports without exposing raw sync errors', async () => {
    page({
      ...cleanupStatus,
      role_cleanup: {
        ...cleanupStatus.role_cleanup!,
        enabled: true,
        last_run: '2026-10-23T01:00:00Z',
        removed_roles: 2,
        failed_members: 1,
        readded_members: 1,
        last_error: 'PRIVATE_CLEANUP_ERROR',
        reports: [
          {
            discord_user_id: '123456789012345678',
            status: 'failed',
            removed_role_ids: [],
            attempted_at: '2026-10-23T01:00:00Z',
            message: 'The bot could not remove the selected subscriber role.',
          },
          {
            discord_user_id: '223456789012345678',
            status: 'readded',
            removed_role_ids: [cleanupRoles.roles[0]!.id],
            attempted_at: '2026-10-23T01:00:00Z',
            message: 'A previously removed subscriber role was added again.',
          },
        ],
      },
    });
    await screen.findByText('Live restricted key saved');
    cleanupDetails();
    await screen.findByLabelText('Synthetic subscriber');
    expect(screen.getByText('2 roles removed')).toBeTruthy();
    expect(screen.getByText('1 member with failed removals')).toBeTruthy();
    expect(screen.getByText('Role removal needs attention')).toBeTruthy();
    expect(screen.getByText('Subscriber roles re-added')).toBeTruthy();
    expect(screen.getByText(/Review the affected members and other bots/)).toBeTruthy();
    expect(screen.getByText('Retry paused cleanup members')).toBeTruthy();
    expect(screen.getByText(/Jellyport pauses a member after three failed removals/)).toBeTruthy();
    expect(
      screen.getByText(/disable role cleanup and save, then re-enable it and save/),
    ).toBeTruthy();
    expect(
      screen.getByText(/Refreshing billing alone keeps paused members held for review/),
    ).toBeTruthy();
    expect(document.body.textContent).not.toContain('PRIVATE_CLEANUP_ERROR');
  });

  it('does not loop failed role reads and supports a private-error-safe retry', async () => {
    let fail = true;
    const p = page(cleanupStatus, [], async <T,>(path: string) => {
      if (path === '/api/stripe/cleanup-roles') {
        if (fail) throw new Error('PRIVATE_ROLE_RESPONSE');
        return cleanupRoles as T;
      }
      return cleanupStatus as T;
    });
    await screen.findByText('Live restricted key saved');
    cleanupDetails();
    await screen.findByText(/Discord roles could not be loaded/);
    const calls = (p.api as ReturnType<typeof vi.fn>).mock.calls.length;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(p.api).toHaveBeenCalledTimes(calls);
    expect(document.body.textContent).not.toContain('PRIVATE_ROLE_RESPONSE');
    fireEvent.click(screen.getByRole('button', { name: 'Refresh Discord roles' }));
    await waitFor(() =>
      expect(p.notify).toHaveBeenCalledWith(
        'Discord roles could not be loaded. Check the bot connection and retry.',
        true,
      ),
    );
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Refresh Discord roles' }));
    await screen.findByLabelText('Synthetic subscriber');
    expect(p.notify).toHaveBeenCalledWith('Refreshing Discord roles…');
    expect(p.notify).toHaveBeenCalledWith('Discord roles refreshed.');
  });

  it('aborts role lookup when navigating away and ignores a late result', async () => {
    let finish!: (roles: typeof cleanupRoles) => void;
    let signal!: AbortSignal;
    const p = page(cleanupStatus, [], async <T,>(path: string, options?: ApiOptions) => {
      if (path === '/api/stripe/cleanup-roles') {
        signal = options!.signal!;
        return new Promise<typeof cleanupRoles>((resolve) => {
          finish = resolve;
        }) as Promise<T>;
      }
      return cleanupStatus as T;
    });
    await screen.findByText('Live restricted key saved');
    cleanupDetails();
    await waitFor(() => expect(signal.aborted).toBe(false));
    cleanupDetails();
    await waitFor(() => expect(signal.aborted).toBe(true));
    await act(async () => finish(cleanupRoles));
    expect(screen.queryByLabelText('Synthetic subscriber')).toBeNull();
    expect(p.notify).not.toHaveBeenCalled();
  });

  it('reports failed cleanup configuration saves without leaking raw responses', async () => {
    const p = page(cleanupStatus, [], async <T,>(path: string) => {
      if (path === '/api/stripe/cleanup-roles') return cleanupRoles as T;
      if (path === '/api/stripe/config') throw new Error('PRIVATE_SAVE_RESPONSE');
      return cleanupStatus as T;
    });
    await screen.findByText('Live restricted key saved');
    cleanupDetails();
    fireEvent.click(await screen.findByLabelText('Synthetic subscriber'));
    fireEvent.click(screen.getByLabelText('Remove expired subscriber roles automatically'));
    fireEvent.submit(screen.getByRole('form', { name: 'Subscriber role cleanup' }));
    await waitFor(() =>
      expect(p.notify).toHaveBeenCalledWith(
        expect.stringContaining('Stripe settings could not be saved'),
        true,
      ),
    );
    expect(screen.getByLabelText('Synthetic subscriber')).toHaveProperty('checked', true);
    expect(document.body.textContent).not.toContain('PRIVATE_SAVE_RESPONSE');
  });

  it('makes live verified billing automation an explicit saved choice and explains the activation baseline', async () => {
    const p = page({ ...connected, mode: 'live', automation_enabled: false });
    await screen.findByText('Live restricted key saved');
    const toggle = screen.getByLabelText('Use verified Stripe billing for membership automation');
    expect(toggle).toHaveProperty('checked', false);
    expect(toggle).toHaveProperty('disabled', false);
    fireEvent.click(toggle);
    save();
    await waitFor(() => expect(p.notify).toHaveBeenCalled());
    expect(p.api).toHaveBeenCalledWith(
      '/api/stripe/config',
      expect.objectContaining({
        method: 'POST',
        body: expect.objectContaining({ automation_enabled: true }),
      }),
    );
    expect(screen.getByText(/Enabling captures the existing subscriber baseline/)).toBeTruthy();
  });
  it('shows verification failures and uncertain receipt reviews without enabling billing on a test key', async () => {
    page({
      ...connected,
      automation_error: 'Synthetic invoice verification unavailable',
      automation_review_count: 2,
    });
    await screen.findByText('Test restricted key saved');
    expect(
      screen.getByLabelText('Use verified Stripe billing for membership automation'),
    ).toHaveProperty('disabled', true);
    expect(screen.getByText('Synthetic invoice verification unavailable')).toBeTruthy();
    expect(screen.getByText(/2 billing actions require review/)).toBeTruthy();
  });
  it('loads only when active, explains exact read permissions, and keeps account automation off', async () => {
    const p = page(initial, [], undefined, { active: false });
    expect(p.api).not.toHaveBeenCalled();
    p.rerender(<StripeIntegrationPanel {...p.props} active />);
    await screen.findByText('Not connected');
    expect(p.api).toHaveBeenCalledOnce();
    expect(p.api).toHaveBeenCalledWith('/api/stripe/status', {
      signal: expect.any(AbortSignal),
    });
    expect(screen.getByRole('button', { name: 'Test & sync Stripe' })).toHaveProperty(
      'disabled',
      true,
    );
    expect(screen.getByLabelText('Refresh billing every 15 minutes')).toHaveProperty(
      'checked',
      false,
    );
    expect(
      screen.getByText(
        /Customers, Products, Prices, Subscriptions, Checkout Sessions, and Invoices/,
      ),
    ).toBeTruthy();
    expect(screen.getByText('Billing review only')).toBeTruthy();
    expect(screen.getByLabelText('Restricted Stripe API key')).toHaveProperty('type', 'password');
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
  });

  it('keeps billing independent of migration and exposes one refresh control', async () => {
    page(cleanupStatus);
    await screen.findByText('Live restricted key saved');
    expect(screen.queryByRole('tab')).toBeNull();
    expect(screen.queryByText(/Migration membership checks/)).toBeNull();
    expect(screen.getAllByLabelText(/Refresh billing every 15 minutes/)).toHaveLength(1);
    expect(screen.getByLabelText('Restricted Stripe API key saved')).toHaveProperty('value', '');
  });

  it('shows the fixed invoice permission remedy for a saved connection without exposing or replacing the key', async () => {
    const p = page({
      ...cleanupStatus,
      linked_customer_count: 13,
      last_error: STRIPE_INVOICE_PERMISSION_MESSAGE,
    });
    await screen.findByText('Live restricted key saved');
    expect(screen.getByRole('alert').textContent).toBe(STRIPE_INVOICE_PERMISSION_MESSAGE);
    expect(screen.getByLabelText('Restricted Stripe API key saved')).toHaveProperty('value', '');
    expect(screen.getByRole('button', { name: 'Test & sync Stripe' })).toHaveProperty(
      'disabled',
      false,
    );
    expect(p.api).toHaveBeenCalledTimes(1);
    expect(p.api).toHaveBeenCalledWith('/api/stripe/status', { signal: expect.any(AbortSignal) });
    expect(p.notify).not.toHaveBeenCalled();
  });

  it.each(['PRIVATE_SYNC_DETAIL', `${STRIPE_INVOICE_PERMISSION_MESSAGE} PRIVATE_PROVIDER_DETAIL`])(
    'keeps unrecognized sync errors private',
    async (last_error) => {
      page({ ...cleanupStatus, last_error });
      await screen.findByText('Live restricted key saved');
      expect(screen.getByRole('alert').textContent).toBe(
        'The last Stripe sync could not finish. Check the restricted key permissions and retry.',
      );
      expect(document.body.textContent).not.toContain(last_error);
    },
  );

  it('submits a restricted key once, clears the field, and omits a blank replacement', async () => {
    let status = initial;
    const p = page(initial, [], async <T,>(path: string, options?: ApiOptions) => {
      if (path === '/api/stripe/config') status = { ...connected, revision: 'revision-2' };
      return status as T;
    });
    await screen.findByText('Not connected');
    const field = screen.getByLabelText('Restricted Stripe API key') as HTMLInputElement;
    fireEvent.change(field, { target: { value: 'rk_test_synthetic_only' } });
    save();
    expect(field.value).toBe('');
    await waitFor(() => expect(p.notify).toHaveBeenCalledOnce());
    expect(p.api).toHaveBeenCalledWith(
      '/api/stripe/config',
      expect.objectContaining({
        method: 'POST',
        body: {
          api_key: 'rk_test_synthetic_only',
          sync_enabled: false,
          automation_enabled: false,
          role_cleanup_enabled: false,
          role_cleanup_role_ids: [],
          expected_revision: 'revision-1',
          price_tiers: [],
        },
      }),
    );
    save();
    await waitFor(() => expect(p.notify).toHaveBeenCalledTimes(2));
    expect(p.api).toHaveBeenCalledWith(
      '/api/stripe/config',
      expect.objectContaining({
        body: {
          sync_enabled: false,
          automation_enabled: false,
          role_cleanup_enabled: false,
          role_cleanup_role_ids: [],
          expected_revision: 'revision-2',
          price_tiers: [],
        },
      }),
    );
    expect(document.body.textContent).not.toContain('rk_test_synthetic_only');
  });

  it('rejects full-access keys locally and clears an unsaved key when leaving the panel', async () => {
    const p = page();
    await screen.findByText('Not connected');
    const field = screen.getByLabelText('Restricted Stripe API key') as HTMLInputElement;
    fireEvent.change(field, { target: { value: 'sk_test_synthetic_only' } });
    save();
    expect(field.value).toBe('');
    expect(screen.getByRole('alert').textContent).toContain('Use a restricted Stripe key');
    expect(p.api).toHaveBeenCalledOnce();
    fireEvent.change(field, { target: { value: 'rk_test_unsaved_synthetic_only' } });
    p.rerender(<StripeIntegrationPanel {...p.props} active={false} />);
    expect(field.value).toBe('');
  });

  it('starts one background sync and polls status without posting another sync', async () => {
    let running = false;
    const p = page(connected, [row], async <T,>(path: string) => {
      if (path === '/api/stripe/sync') running = true;
      return { ...connected, running } as T;
    });
    await screen.findByText('Test restricted key saved');
    vi.useFakeTimers();
    await act(async () =>
      fireEvent.click(screen.getByRole('button', { name: 'Test & sync Stripe' })),
    );
    expect(screen.getByText('Reading Stripe subscriptions…')).toBeTruthy();
    expect(p.api).toHaveBeenCalledWith(
      '/api/stripe/sync',
      expect.objectContaining({ method: 'POST', body: {} }),
    );
    expect(p.notify).toHaveBeenCalledWith(
      'Stripe sync started. No media accounts will be changed.',
    );
    expect(screen.getByRole('button', { name: 'Test & sync Stripe' })).toHaveProperty(
      'disabled',
      true,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500);
    });
    expect(
      (p.api as ReturnType<typeof vi.fn>).mock.calls.filter(
        ([path]) => path === '/api/stripe/status',
      ),
    ).toHaveLength(2);
    p.unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(
      (p.api as ReturnType<typeof vi.fn>).mock.calls.filter(
        ([path]) => path === '/api/stripe/status',
      ),
    ).toHaveLength(2);
    expect(
      (p.api as ReturnType<typeof vi.fn>).mock.calls.filter(
        ([path]) => path === '/api/stripe/sync',
      ),
    ).toHaveLength(1);
  });

  it('requires a reviewed disconnect and clears the key, customer rows, and sync draft', async () => {
    let status = { ...connected, sync_enabled: true };
    const p = page(status, [row], async <T,>(path: string) => {
      if (path === '/api/stripe/subscriptions')
        return { revision: status.revision, subscriptions: status.configured ? [row] : [] } as T;
      if (path === '/api/stripe/disconnect') status = { ...initial, revision: 'revision-2' };
      return status as T;
    });
    await screen.findByText('Test restricted key saved');
    await screen.findByRole('button', { name: 'Link Synthetic member' });
    const key = screen.getByLabelText(/Restricted Stripe API key/) as HTMLInputElement;
    fireEvent.change(key, { target: { value: 'rk_test_unsaved_synthetic_only' } });
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect Stripe…' }));
    expect(screen.getByRole('dialog', { name: 'Disconnect Stripe?' })).toBeTruthy();
    expect(
      (p.api as ReturnType<typeof vi.fn>).mock.calls.every(
        ([path]) => path !== '/api/stripe/disconnect',
      ),
    ).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect and clear billing data' }));
    await screen.findByText('Not connected');
    expect(p.api).toHaveBeenCalledWith(
      '/api/stripe/disconnect',
      expect.objectContaining({ method: 'POST', body: { expected_revision: 'revision-1' } }),
    );
    expect(p.notify).toHaveBeenCalledWith(
      'Stripe disconnected. Saved billing data and identity links cleared.',
    );
    expect(key.value).toBe('');
    expect(screen.getByLabelText('Refresh billing every 15 minutes')).toHaveProperty(
      'checked',
      false,
    );
    expect(document.body.textContent).not.toContain('synthetic@example.test');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Link Synthetic member' })).toBeNull();
    expect(screen.queryByText('Needs a member')).toBeNull();
  });

  it('bounds a large subscription directory and resets pagination when searching or filtering', async () => {
    const rows = Array.from({ length: 26 }, (_, index) => ({
      ...row,
      customer_name: `Synthetic member ${index}`,
      subscription_id: `sub_synthetic_${index}`,
      customer_id: `cus_synthetic_${index}`,
    }));
    page({ ...connected, subscription_count: rows.length }, rows);
    await screen.findByText('Test restricted key saved');
    await screen.findByText('1–25 of 26');
    expect(screen.getAllByRole('button', { name: /^Link Synthetic member/ })).toHaveLength(25);
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    expect(screen.getByText('26–26 of 26')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Search customers needing a member'), {
      target: { value: 'member 20' },
    });
    expect(screen.getByText('1–1 of 1')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Link Synthetic member 20' })).toBeTruthy();
  });

  it('aborts outstanding work and ignores late results after navigation', async () => {
    let finish!: (status: StripeIntegrationStatus) => void;
    let signal!: AbortSignal;
    const p = page(initial, [], async <T,>(_path: string, options?: ApiOptions) => {
      signal = options!.signal!;
      return new Promise<StripeIntegrationStatus>((resolve) => {
        finish = resolve;
      }) as Promise<T>;
    });
    expect(signal.aborted).toBe(false);
    p.rerender(<StripeIntegrationPanel {...p.props} active={false} />);
    expect(signal.aborted).toBe(true);
    await act(async () => finish(connected));
    expect(screen.queryByText('Test restricted key saved')).toBeNull();
    expect(p.notify).not.toHaveBeenCalled();
  });

  it('links one unmatched customer to the selected member without opening a media account review', async () => {
    const p = page(connected);
    fireEvent.click(await screen.findByRole('button', { name: 'Link Synthetic member' }));
    const save = screen.getByRole('button', { name: 'Save link' });
    expect(save).toHaveProperty('disabled', true);
    fireEvent.change(screen.getByLabelText('Discord member'), {
      target: { value: 'synthetic.member' },
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Select @synthetic.member' }));
    fireEvent.click(save);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(vi.mocked(p.api).mock.calls.filter(([, o]) => o?.method)).toEqual([
      [
        '/api/stripe/links',
        expect.objectContaining({
          method: 'POST',
          body: {
            expected_revision: connected.revision,
            customer_id: row.customer_id,
            discord_user_id: discordMember.id,
            expected_username: discordMember.username,
          },
        }),
      ],
    ]);
    expect(document.body.textContent).not.toContain(discordMember.id);
  });

  it('keeps the whole manual list reachable on a phone when the compact page size is smaller than the list', async () => {
    vi.stubGlobal('innerWidth', 390);
    const rows = Array.from({ length: 12 }, (_, index) => ({
      ...row,
      customer_id: 'cus_' + index,
      customer_name: 'Person ' + index,
    }));
    page({ ...connected, subscription_count: 12 }, rows);
    const last = await screen.findByRole('button', { name: 'Link Person 11' });
    fireEvent.click(last);
    expect(screen.getByRole('dialog', { name: 'Link Person 11' })).toBeTruthy();
  });

  it('shows 59 linked customers, confirms 20 named proposals once and leaves 12 manual rows', async () => {
    let approved = false;
    const rows = Array.from({ length: 91 }, (_, index) => ({
      ...row,
      customer_name: 'Person ' + index,
      customer_id: 'cus_' + index,
      subscription_id: 'sub_' + index,
      customer_email: 'person' + index + '@example.test',
      linked_discord_id: index < 59 ? '12345678' + index : null,
      linked_discord_username: index < 59 ? 'crew' + index : null,
    }));
    const p = page(
      connected,
      rows,
      async <T,>(path: string, options?: ApiOptions) => {
        if (path === '/api/stripe/matches' && options?.method === 'POST') {
          approved = true;
          for (let i = 59; i < 79; i++) {
            rows[i]!.linked_discord_id = '12345678' + i;
            rows[i]!.linked_discord_username = 'crew' + i;
          }
        }
        const revision = approved ? 'after' : 'before';
        if (path === '/api/stripe/subscriptions') return { revision, subscriptions: rows } as T;
        if (path === '/api/stripe/matches' && !options?.method)
          return {
            revision: 'checked-members',
            status_revision: revision,
            matches: approved
              ? []
              : rows.slice(59, 79).map((r, i) => ({
                  ...r,
                  discord_user_id: '12345678' + (i + 59),
                  username: 'crew' + (i + 59),
                })),
            manual: rows.slice(79).map((r) => ({ ...r, reason: 'Choose the Discord member.' })),
          } as T;
        return {
          ...connected,
          subscription_count: 91,
          linked_customer_count: approved ? 79 : 59,
          revision,
        } as T;
      },
      { customLinks: true },
    );
    const confirm = await screen.findByRole('button', { name: 'Confirm 20 matches' });
    expect(screen.getByText('59 customers linked')).toBeTruthy();
    expect(screen.getByText('@crew78')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: /^Link Person/ })).toHaveLength(12);
    expect(document.body.textContent).not.toContain('1234567859');
    const writes = () => vi.mocked(p.api).mock.calls.filter(([, o]) => o?.method);
    expect(writes()).toEqual([]);
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await screen.findByText('79 customers linked');
    await screen.findByRole('button', { name: 'Link Person 90' });
    expect(screen.queryByText('Confirm Discord matches')).toBeNull();
    expect(writes()).toEqual([
      [
        '/api/stripe/matches',
        expect.objectContaining({ method: 'POST', body: { revision: 'checked-members' } }),
      ],
    ]);
  });
  it('keeps unlink available on a named linked customer and pins the current revision', async () => {
    const p = page({ ...connected, linked_customer_count: 1 }, [
      {
        ...row,
        linked_discord_id: discordMember.id,
        linked_discord_username: discordMember.username,
      },
    ]);
    fireEvent.click(await screen.findByText('Linked customers (1)'));
    fireEvent.click(screen.getByRole('button', { name: 'Unlink Synthetic member' }));
    expect(screen.getByRole('dialog').textContent).toContain('@synthetic.member');
    fireEvent.click(screen.getByRole('button', { name: 'Remove link' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(p.api).toHaveBeenCalledWith(
      '/api/stripe/links/cus_synthetic',
      expect.objectContaining({
        method: 'DELETE',
        body: { expected_revision: connected.revision },
      }),
    );
  });
  it('invalidates a stale owner choice while preserving a changed configuration draft', async () => {
    let revision = 'before';
    page(connected, [row], async <T,>() => ({ ...connected, revision }) as T);
    fireEvent.click(await screen.findByLabelText('Refresh billing every 15 minutes'));
    fireEvent.click(await screen.findByRole('button', { name: 'Link Synthetic member' }));
    revision = 'after';
    fireEvent.click(screen.getByText('Refresh status'));
    await screen.findByText(/Billing data changed during|Billing data changed\. Close/);
    expect(screen.getByRole('button', { name: 'Save link' })).toHaveProperty('disabled', true);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByLabelText('Refresh billing every 15 minutes')).toHaveProperty(
      'checked',
      true,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Reset draft to saved Stripe settings' }));
    expect(screen.getByLabelText('Refresh billing every 15 minutes')).toHaveProperty(
      'checked',
      false,
    );
  });
  it.each(['subscriptions', 'matches'])(
    'withholds stale %s until the same data revision loads',
    async (stale) => {
      let fail = true;
      const p = page(
        connected,
        [row],
        async <T,>(path: string) => {
          const old = fail && path === '/api/stripe/' + stale ? 'stale' : connected.revision;
          if (path === '/api/stripe/subscriptions')
            return { revision: old, subscriptions: [row] } as T;
          if (path === '/api/stripe/matches')
            return {
              revision: 'review',
              status_revision: old,
              matches: [],
              manual: [{ ...row, reason: 'Select member' }],
            } as T;
          return connected as T;
        },
        { customLinks: true },
      );
      expect((await screen.findByRole('alert')).textContent).toContain('Billing data changed');
      expect(screen.queryByRole('button', { name: 'Link Synthetic member' })).toBeNull();
      fail = false;
      fireEvent.click(screen.getByRole('button', { name: 'Refresh status' }));
      await screen.findByRole('button', { name: 'Link Synthetic member' });
      expect(vi.mocked(p.api).mock.calls.every(([, o]) => !o?.method)).toBe(true);
    },
  );
  it('requires a fresh read after uncertain bulk approval and never displays provider errors', async () => {
    const p = page(
      connected,
      [row],
      async <T,>(path: string, options?: ApiOptions) => {
        if (options?.method) throw Error('PRIVATE_PROVIDER_DETAIL');
        if (path === '/api/stripe/subscriptions')
          return { revision: connected.revision, subscriptions: [row] } as T;
        if (path === '/api/stripe/matches')
          return {
            revision: 'review',
            status_revision: connected.revision,
            matches: [
              { ...row, discord_user_id: discordMember.id, username: discordMember.username },
            ],
            manual: [],
          } as T;
        return connected as T;
      },
      { customLinks: true },
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm 1 match' }));
    await screen.findByText(/Refresh status to see the saved links/);
    expect(screen.queryByRole('button', { name: 'Confirm 1 match' })).toBeNull();
    expect(document.body.textContent).not.toContain('PRIVATE_PROVIDER_DETAIL');
    fireEvent.click(screen.getByRole('button', { name: 'Refresh status' }));
    await screen.findByRole('button', { name: 'Confirm 1 match' });
    expect(vi.mocked(p.api).mock.calls.filter(([, o]) => o?.method)).toHaveLength(1);
  });

  it('drops a delayed match result on navigation and requires a fresh read when returning', async () => {
    let resolve!: (value: unknown) => void;
    let signal!: AbortSignal;
    let paused = true;
    const p = page(
      connected,
      [row],
      async <T,>(path: string, options?: ApiOptions) => {
        if (path === '/api/stripe/subscriptions')
          return { revision: connected.revision, subscriptions: [row] } as T;
        if (path === '/api/stripe/matches') {
          if (paused) {
            signal = options!.signal!;
            return new Promise<unknown>((done) => {
              resolve = done;
            }) as Promise<T>;
          }
          return {
            revision: 'current',
            status_revision: connected.revision,
            matches: [],
            manual: [{ ...row, reason: 'Choose a Discord member' }],
          } as T;
        }
        return connected as T;
      },
      { customLinks: true },
    );
    await waitFor(() => expect(signal.aborted).toBe(false));
    p.rerender(<StripeIntegrationPanel {...p.props} active={false} />);
    expect(signal.aborted).toBe(true);
    await act(async () =>
      resolve({
        revision: 'stale',
        status_revision: connected.revision,
        matches: [{ ...row, username: 'stale-user' }],
        manual: [],
      }),
    );
    expect(screen.queryByText('@stale-user')).toBeNull();
    paused = false;
    p.rerender(<StripeIntegrationPanel {...p.props} active />);
    await screen.findByRole('button', { name: 'Link Synthetic member' });
    expect(
      vi.mocked(p.api).mock.calls.filter(([path]) => path === '/api/stripe/matches'),
    ).toHaveLength(2);
    expect(vi.mocked(p.api).mock.calls.every(([, o]) => !o?.method)).toBe(true);
  });
});
