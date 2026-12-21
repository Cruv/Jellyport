// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import HouseholdTimeline, { AccountMigration } from './HouseholdTimeline';

afterEach(cleanup);

it('names the account and next action when ownership prevents daily sync', () => {
  const message = 'Daily sync paused. Review the account links for river in Migrate.';
  render(
    <AccountMigration
      migration={{
        state: 'migrated',
        last_synced_at: '2026-12-20T12:00:00Z',
        coverage: 1,
        revision: 'verified',
        catch_up: false,
        catch_up_error: message,
      }}
    />,
  );
  expect(screen.getByText(message)).toBeTruthy();
  expect(screen.queryByText('Daily sync on')).toBeNull();
});

it('groups by slot, keeps conflicting IDs visible and preserves access and household history', async () => {
  const source = {
    kind: 'emby',
    account_id: 'e1',
    username: 'Source',
    slot: 1,
    identity: 'confirmed',
    access: null,
  };
  const target = {
    kind: 'jellyfin',
    account_id: 'j1',
    username: 'Target',
    slot: 1,
    identity: 'linked',
    access: 'disabled_by_jellyport',
  };
  const at = '2026-12-20T12:00:00Z';
  const api = vi.fn().mockResolvedValue({
    discord_user_id: '123456789012345678',
    authority: 'current',
    username: 'Owner',
    accounts: [
      { ...source, account_id: 'e2', username: 'Other A', slot: 2 },
      source,
      target,
      { ...source, account_id: 'e3', username: 'Other B', slot: 2 },
    ],
    pairs: [
      {
        slot: 1,
        emby: source,
        jellyfin: target,
        family: true,
        role_id: 'guest',
        role_name: 'Guest role',
        state: 'migrated',
        last_synced_at: at,
        coverage: 0.7,
      },
      {
        slot: 2,
        conflict: true,
        state: 'discovered',
        family: false,
        last_synced_at: null,
        coverage: null,
      },
    ],
    stripe: { customer_count: 0, subscriptions: [] },
    milestones: [
      { key: 'activity', type: 'access', at, username: 'Target', kind: 'jellyfin', disabled: true },
    ],
  });
  render(
    <HouseholdTimeline
      api={api}
      owner={{ id: '123456789012345678', username: 'Owner' }}
      close={vi.fn()}
    />,
  );
  const slot = within(await screen.findByRole('region', { name: 'Account 1' }));
  expect(slot.getByText('Account 1 · Family · Guest role')).toBeTruthy();
  expect(screen.getByText('Discord owner Owner')).toBeTruthy();
  expect(document.body.textContent).not.toContain('123456789012345678');
  expect(slot.getByText('Source')).toBeTruthy();
  expect(slot.getByText('Target')).toBeTruthy();
  expect(slot.getByText(/Disabled by Jellyport/)).toBeTruthy();
  expect(slot.getByText('Migrated')).toBeTruthy();
  expect(slot.getByText('70.0% matched')).toBeTruthy();
  const conflict = within(screen.getByRole('region', { name: 'Account 2' }));
  expect(conflict.getByText('Conflicting accounts')).toBeTruthy();
  expect(conflict.getByText('Other A')).toBeTruthy();
  expect(conflict.getByText('Other B')).toBeTruthy();
  expect(conflict.queryByText(/synced/i)).toBeNull();
  expect(screen.getByText('Disabled Jellyfin account Target')).toBeTruthy();
});
