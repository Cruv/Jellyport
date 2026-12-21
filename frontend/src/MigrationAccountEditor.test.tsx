// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import MigrationAccountEditor, { JellyfinOwnerEditor } from './MigrationAccountEditor';
import { PlanAccounts } from './PlanAccounts';
import type { MigrationPlanRow } from '../../server/migration-plan';
import type { Api, ApiOptions, Users, UserMapping } from './types';

const source = { Id: 'source', Name: 'crew' };
const target = {
  Id: 'target',
  Name: 'Crew',
  Policy: { IsAdministrator: false, IsDisabled: false },
};
const users: Users = {
  emby: [source],
  template_user_id: 'template',
  jellyfin: [
    target,
    { ...target, Id: 'template', Name: 'Template' },
    { ...target, Id: 'admin', Name: 'Admin', Policy: { ...target.Policy, IsAdministrator: true } },
    { ...target, Id: 'disabled', Name: 'Disabled', Policy: { ...target.Policy, IsDisabled: true } },
    { Id: 'unknown', Name: 'Unknown' },
  ],
};
const member = {
  id: '123456789012345678',
  username: 'crew',
  membership_active: false,
  occupied_slots: [1, 2],
};
const row: MigrationPlanRow = {
  source_user_id: source.Id,
  source_username: source.Name,
  username: source.Name,
  target_user_id: null,
  mapping_revision: null,
  history_only: false,
  owner: { id: member.id, username: member.username, slot: 1 },
  basis: 'discord',
  confidence: 'high',
  decision: 'pending',
  revision: 'plan-revision',
};
const mapping: UserMapping = {
  id: 'existing',
  source_user_id: source.Id,
  source_username: source.Name,
  target_user_id: target.Id,
  target_username: target.Name,
  discord_user_id: member.id,
  discord_username: member.username,
  membership_slot: 3,
  revision: 'existing-revision',
};
const snapshot = {
  revision: 'review-version',
  rows: [{ member, id: 'member-row', confirmed_accounts: [] }],
  accounts: [
    {
      kind: 'jellyfin',
      id: target.Id,
      name: target.Name,
      administrator: false,
      owner_discord_id: null,
    },
    {
      kind: 'emby',
      id: source.Id,
      name: source.Name,
      administrator: false,
      owner_discord_id: null,
    },
  ],
  sources: { discord: { complete: true }, emby: { complete: true }, jellyfin: { complete: true } },
};
const existing = {
  ...row,
  mapping_revision: mapping.revision,
  username: target.Name,
  target_user_id: target.Id,
  basis: 'confirmed' as const,
  owner: { ...row.owner!, slot: 3 },
};

function fixture(
  changes: Partial<MigrationPlanRow> | 'jellyfin' = {},
  respond?: (path: string, options?: ApiOptions) => unknown,
) {
  const api = vi.fn(async (path: string, options?: ApiOptions) => {
    if (path.startsWith('/api/discord/members?')) return { members: [member], truncated: false };
    if (respond) return respond(path, options);
    if (path === '/api/identity-review/refresh') return snapshot;
    if (path === '/api/user-mappings' && !options?.method) return { mappings: [mapping] };
    return {};
  }) as Api;
  const props = { api, saved: vi.fn(), close: vi.fn() };
  const view = render(
    changes === 'jellyfin' ? (
      <JellyfinOwnerEditor {...props} account={target} />
    ) : (
      <MigrationAccountEditor {...props} row={{ ...row, ...changes }} users={users} />
    ),
  );
  return { ...view, ...props, calls: vi.mocked(api).mock.calls };
}
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const change = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
async function chooseOwner() {
  change('Discord member', 'cre');
  fireEvent.click(await screen.findByRole('button', { name: 'Select @crew' }));
}
afterEach(cleanup);

describe('Migrate plan account editor', () => {
  it('picks the next free household account and saves an alternate Jellyfin name and exact Discord owner in one action', async () => {
    const f = fixture({ owner: null, basis: 'none', confidence: 'exception' });
    await chooseOwner();
    expect(screen.getByLabelText('Household account')).toHaveProperty('value', '3');
    change('New Jellyfin username', 'Other.Login');
    expect(screen.queryByRole('button', { name: 'Link Emby only' })).toBeNull();
    click('Save changes');
    await waitFor(() => expect(f.saved).toHaveBeenCalledOnce());
    expect(f.calls.filter(([, o]) => o?.method)).toEqual([
      [
        '/api/user-mappings',
        {
          method: 'POST',
          body: {
            source_user_id: source.Id,
            expected_source_username: source.Name,
            target_user_id: null,
            target_username: 'Other.Login',
            discord_user_id: member.id,
            discord_username: member.username,
            membership_slot: 3,
          },
        },
      ],
    ]);
  });
  it.each(['nickname', 'display', 'normalized'] as const)(
    'never preselects a Discord owner based on %s',
    (basis) => {
      fixture({ basis, confidence: 'exception' });
      expect(screen.getByRole('searchbox', { name: 'Discord member' })).toBeTruthy();
      expect(screen.queryByLabelText('Household account')).toBeNull();
    },
  );
  it.each(['admin', 'template'])(
    'limits the %s target to history, excluding ownership and unverified destinations',
    async (id) => {
      const f = fixture();
      expect(screen.queryByRole('option', { name: 'Disabled' })).toBeNull();
      expect(screen.queryByRole('option', { name: 'Unknown' })).toBeNull();
      change('Jellyfin destination', id);
      expect(screen.getByText(/Only watch history/)).toBeTruthy();
      expect(screen.queryByLabelText('Household account')).toBeNull();
      click('Save changes');
      await waitFor(() => expect(f.saved).toHaveBeenCalledOnce());
      expect(f.calls[0][1]?.body).toEqual({
        source_user_id: source.Id,
        expected_source_username: source.Name,
        target_user_id: id,
        target_username: users.jellyfin.find((u) => u.Id === id)!.Name,
        discord_user_id: null,
        discord_username: null,
      });
    },
  );
  it('preserves the edited slot and submits the exact selected Jellyfin username with its reviewed revision', async () => {
    const f = fixture(existing);
    await screen.findByRole('button', { name: 'Remove link' });
    expect(screen.getByLabelText('Household account')).toHaveProperty('value', '3');
    click('Save changes');
    await waitFor(() => expect(f.saved).toHaveBeenCalledOnce());
    expect(f.calls.at(-1)?.[1]?.body).toEqual({
      id: mapping.id,
      expected_revision: mapping.revision,
      source_user_id: source.Id,
      expected_source_username: source.Name,
      target_user_id: target.Id,
      target_username: target.Name,
      discord_user_id: member.id,
      discord_username: member.username,
      membership_slot: 3,
    });
  });
  it('protects a saved mapping if the plan revision has changed while editing', async () => {
    const f = fixture({ ...existing, mapping_revision: 'older-revision' });
    expect((await screen.findByRole('alert')).textContent).toContain('link changed');
    expect(screen.queryByRole('button', { name: 'Remove link' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Save changes' })).toHaveProperty('disabled', true);
    expect(f.calls.filter(([, o]) => o?.method)).toEqual([]);
  });
  it('cancels removal without losing changes and removes only the reviewed association on explicit confirmation', async () => {
    const f = fixture(existing);
    await screen.findByRole('button', { name: 'Remove link' });
    change('Jellyfin destination', '');
    change('New Jellyfin username', 'updated.name');
    click('Remove link');
    click('Cancel');
    expect(screen.getByLabelText('New Jellyfin username')).toHaveProperty('value', 'updated.name');
    expect(f.calls.filter(([, o]) => o?.method)).toEqual([]);
    click('Remove link');
    click('Remove link');
    await waitFor(() => expect(f.saved).toHaveBeenCalledOnce());
    expect(f.calls.at(-1)).toEqual([
      '/api/user-mappings/existing?expected_revision=existing-revision',
      { method: 'DELETE' },
    ]);
  });
  it('preserves the draft after an error and suppresses repeat saves or closing during an in-flight request', async () => {
    let finish!: () => void;
    let attempts = 0;
    const f = fixture({}, async () => {
      if (!attempts++) throw Error('Choose another name.');
      return new Promise<void>((resolve) => {
        finish = resolve;
      });
    });
    change('New Jellyfin username', 'draft');
    click('Save changes');
    expect((await screen.findByRole('alert')).textContent).toContain('Choose another name.');
    expect(screen.getByLabelText('New Jellyfin username')).toHaveProperty('value', 'draft');
    click('Save changes');
    click('Save changes');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(f.close).not.toHaveBeenCalled();
    expect(attempts).toBe(2);
    f.unmount();
    await act(async () => finish());
    expect(f.saved).not.toHaveBeenCalled();
  });
  it.each(['emby', 'jellyfin'] as const)(
    'saves %s ownership alone after exact account and member verification',
    async (kind) => {
      const f = fixture(kind === 'emby' ? {} : 'jellyfin');
      if (kind === 'jellyfin') await chooseOwner();
      click(kind === 'emby' ? 'Link Emby only' : 'Save owner');
      await waitFor(() => expect(f.saved).toHaveBeenCalledOnce());
      expect(f.calls.filter(([, o]) => o?.method)).toEqual([
        ['/api/identity-review/refresh', { method: 'POST', body: {} }],
        [
          '/api/identity-review/apply',
          {
            method: 'POST',
            body: {
              revision: snapshot.revision,
              selections: [
                {
                  row_id: 'member-row',
                  discord_user_id: member.id,
                  stripe_customer_ids: [],
                  accounts: [
                    {
                      kind,
                      id: kind === 'emby' ? source.Id : target.Id,
                      slot: kind === 'emby' ? 1 : 3,
                    },
                  ],
                },
              ],
            },
          },
        ],
      ]);
    },
  );
  it.each([
    { owner_discord_id: 'another' },
    { name: 'renamed' },
    { administrator: true },
    { ownership_conflict: true },
  ])('refuses changed or protected source accounts %o', async (change) => {
    const f = fixture({}, () => ({
      ...snapshot,
      accounts: [{ ...snapshot.accounts[1], ...change }],
    }));
    click('Link Emby only');
    expect((await screen.findByRole('alert')).textContent).toContain('@crew');
    expect(f.calls).toHaveLength(1);
    expect(f.saved).not.toHaveBeenCalled();
  });
  it('lands on the exact unowned account once, without opening it again on refresh', async () => {
    const api = vi.fn(async () => snapshot) as Api;
    render(
      <PlanAccounts
        source="jellyfin"
        users={users}
        initialJellyfin={{ id: target.Id, name: target.Name }}
        api={api}
        refresh={vi.fn()}
      />,
    );
    await screen.findByRole('dialog', { name: 'Link Crew' });
    click('Cancel');
    click('Refresh list');
    await screen.findByRole('button', { name: 'Edit owner for Crew' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(vi.mocked(api).mock.calls.map(([path]) => path)).toEqual([
      '/api/identity-review/refresh',
      '/api/identity-review/refresh',
    ]);
  });
});
