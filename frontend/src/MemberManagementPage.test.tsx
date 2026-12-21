// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import MemberManagementPage from './MemberManagementPage';
import { useWorkspaceRoute } from './routing';
import { defaultMembershipTiers, type Api, type Settings } from './types';

const settings = { membership_tiers: defaultMembershipTiers } as Settings;
function page(focusMember?: { id: string; username: string; key: number }) {
  const api = vi.fn(async (path: string, options?: { body?: unknown }) => {
    if (path === '/api/memberships') return { memberships: [] };
    if (path === '/api/memberships/workflow/review')
      return {
        ...(options?.body as object),
        username: focusMember?.username,
        account_limit: 1,
        accounts: [],
        warnings: [],
        policy_only: true,
        review_token: 'synthetic-review',
      };
    throw new Error(`Unexpected request ${path}`);
  }) as Api;
  const review = vi.fn();
  const onFocusConsumed = vi.fn();
  function Workspace() {
    useWorkspaceRoute();
    return (
      <MemberManagementPage
        settings={settings}
        api={api}
        notify={vi.fn()}
        created={vi.fn()}
        demo={false}
        events={[
          {
            id: 'event',
            action: 'subscribe',
            username: 'synthetic-member',
            status: 'pending',
            created_at: '2026-10-22T12:00:00Z',
          },
        ]}
        refresh={vi.fn()}
        navigate={vi.fn()}
        openJob={vi.fn()}
        review={review}
        ignore={vi.fn()}
        busy={false}
        focusMember={focusMember}
        onFocusConsumed={onFocusConsumed}
      />
    );
  }
  render(<Workspace />);
  return { api, review, onFocusConsumed };
}
afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', window.location.pathname);
});

describe('unified membership workspace', () => {
  it('keeps access and subscription events under one page heading', async () => {
    window.history.replaceState(null, '', '#/memberships');
    page();
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(screen.queryByRole('tab', { name: 'Identity & gaps' })).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'Accounts & access' }));
    await screen.findByText('Give each member their account allowance.');
    expect(window.location.hash).toBe('#/memberships/accounts/list');
    fireEvent.click(screen.getByRole('tab', { name: 'Add member' }));
    expect(window.location.hash).toBe('#/memberships/accounts/editor');
    expect(screen.getByLabelText('Create missing Jellyfin accounts')).toHaveProperty(
      'checked',
      false,
    );
    fireEvent.click(screen.getByRole('tab', { name: /^Events/ }));
    expect(window.location.hash).toBe('#/memberships/events/review');
    expect(screen.getByText('synthetic-member')).toBeTruthy();
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(screen.queryByRole('heading', { level: 1, name: 'Subscriptions' })).toBeNull();
  });
  it('opens existing subscriptions bookmarks on the events tab without applying any event', async () => {
    window.history.replaceState(null, '', '#/subscriptions/history');
    const { api, review } = page();
    await waitFor(() => expect(window.location.hash).toBe('#/memberships/events/history'));
    expect(screen.getByRole('tab', { name: 'Processed' }).getAttribute('aria-selected')).toBe(
      'true',
    );
    expect(screen.getByRole('tab', { name: /^Events/ }).getAttribute('aria-selected')).toBe('true');
    expect(review).not.toHaveBeenCalled();
    expect(vi.mocked(api).mock.calls.every(([, options]) => !options?.method)).toBe(true);
  });
  it('continues the selected owner task directly in the member editor without exposing their identity in the route', async () => {
    window.history.replaceState(null, '', '#/memberships');
    const { api, onFocusConsumed } = page({
      id: '123456789012345678',
      username: 'Synthetic owner',
      key: 1,
    });
    await waitFor(() =>
      expect(screen.getByRole('tab', { name: 'Manage member' }).getAttribute('aria-selected')).toBe(
        'true',
      ),
    );
    expect(
      screen.getByRole('tab', { name: 'Accounts & access' }).getAttribute('aria-selected'),
    ).toBe('true');
    expect(screen.getByText('@Synthetic owner')).toBeTruthy();
    expect(document.body.textContent).not.toContain('123456789012345678');
    expect(window.location.hash).toBe('#/memberships/accounts/editor');
    expect(window.location.hash).not.toContain('123456789012345678');
    expect(onFocusConsumed).toHaveBeenCalledExactlyOnceWith(1);
    expect(
      vi.mocked(api).mock.calls.some(([path]) => path.startsWith('/api/discord/members')),
    ).toBe(false);
  });
});
