// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { MigrationPlanRow } from '../../server/migration-plan';
import { MigratePage } from './WorkspacePages';
import type { Overview } from './types';

const endpoint = '/api/migrations/plan';
const item: MigrationPlanRow = {
  source_user_id: 'e1',
  source_username: 'alex',
  username: 'alex',
  target_user_id: 'j1',
  mapping_revision: null,
  history_only: false,
  owner: null,
  basis: 'jellyfin',
  confidence: 'high',
  decision: 'pending',
  revision: 'row-one',
};
const proposal: MigrationPlanRow = {
  ...item,
  source_user_id: 'e2',
  source_username: 'sam',
  username: 'sam',
  target_user_id: null,
  owner: { id: '111111111111111111', username: 'samantha', slot: 1 },
  basis: 'nickname',
  confidence: 'exception',
  revision: 'row-two',
};
function fixture(rows = [item, proposal]) {
  const initial = { rows, revision: 'plan-1' };
  const api = vi.fn().mockResolvedValueOnce(initial);
  const props = {
    api,
    users: {
      emby: rows.map((row) => ({ Id: row.source_user_id, Name: row.source_username })),
      jellyfin: [],
    },
    overview: {
      connections: { emby: { connected: true }, jellyfin: { connected: true } },
    } as Overview,
    selected: new Set<string>(),
    select: vi.fn(),
    search: '',
    setSearch: vi.fn(),
    preview: vi.fn(),
    useSnapshots: true,
    setUseSnapshots: vi.fn(),
    busy: false,
    navigate: vi.fn(),
    openJob: vi.fn(),
    queued: vi.fn(),
  };
  return { props, api, initial };
}
const button = (name: string) => screen.getByRole('button', { name });
const bulk = 'Approve & migrate 1 match';
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('shows ten exceptions per phone page with row actions for the remaining members', async () => {
  vi.stubGlobal('innerWidth', 390);
  const { props } = fixture(
    Array.from({ length: 12 }, (_, index) => ({
      ...proposal,
      source_user_id: `e${index}`,
      source_username: `source${index}`,
      revision: `row${index}`,
    })),
  );
  render(<MigratePage {...props} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Exceptions 12' }));
  expect(screen.getAllByRole('button', { name: /^Edit migration for/ })).toHaveLength(10);
  expect(screen.getByText('1–10 of 12')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /next/i }));
  expect(button('Edit migration for source11')).toBeTruthy();
  expect(screen.getAllByRole('button', { name: /^Edit migration for/ })).toHaveLength(2);
});

it('loads proposals without submitting, keeps nicknames out of bulk and links only accepted jobs', async () => {
  const { props, api, initial } = fixture();
  const { rerender } = render(<MigratePage {...props} />);
  await screen.findByText('Discord nickname');
  expect(api).toHaveBeenCalledOnce();
  expect(api).toHaveBeenCalledWith(endpoint, { signal: expect.any(AbortSignal) });
  fireEvent.click(button('Exceptions 1'));
  expect(screen.queryByRole('button', { name: bulk })).toBeNull();
  expect(screen.queryByRole('checkbox', { name: 'Select alex' })).toBeNull();
  expect(button('Edit migration for sam')).toBeTruthy();
  fireEvent.click(button('All users 2'));
  rerender(<MigratePage {...props} selected={new Set(['e2'])} />);
  expect(screen.queryByRole('button', { name: bulk })).toBeNull();
  fireEvent.click(button('Preview migration (1)'));
  expect(props.preview).toHaveBeenLastCalledWith();
  rerender(<MigratePage {...props} />);
  api.mockResolvedValueOnce({
    plan: {
      ...initial,
      revision: 'plan-2',
      rows: [{ ...item, decision: 'accepted', job_id: 'job-a' }, proposal],
    },
    jobs: ['job-a'],
    message: 'One account needs a new decision.',
  });
  fireEvent.click(button(bulk));
  expect(await screen.findByText(/One account needs a new decision/)).toBeTruthy();
  expect(api.mock.calls[1]![1].body).toEqual({
    revision: 'plan-1',
    action: 'bulk',
    use_snapshots: true,
  });
  expect(props.queued).toHaveBeenCalledOnce();
  fireEvent.click(button('Open operation for alex'));
  expect(props.openJob).toHaveBeenCalledWith('job-a');
  expect(screen.queryByRole('button', { name: bulk })).toBeNull();
  expect(button('Approve and migrate sam')).toBeTruthy();
  expect(api).toHaveBeenCalledTimes(2);
});

it('pins one exception and retains operation links if the post-acceptance plan read fails', async () => {
  const { props, api } = fixture();
  render(<MigratePage {...props} />);
  const action = await screen.findByRole('button', { name: 'Migrate sam without owner' });
  api
    .mockResolvedValueOnce({ jobs: ['original-job'], message: 'Already accepted.' })
    .mockRejectedValueOnce(new Error('Could not load current accounts.'));
  fireEvent.click(action);
  fireEvent.click(action);
  expect(await screen.findByText(/Already accepted/)).toBeTruthy();
  expect(await screen.findByText('Could not load current accounts.')).toBeTruthy();
  expect(api.mock.calls.map(([, options]) => options.method ?? 'GET')).toEqual([
    'GET',
    'POST',
    'GET',
  ]);
  expect(screen.queryByText(/operation queued/)).toBeNull();
  expect(api.mock.calls[1]![1].body).toEqual({
    action: 'accept',
    source_user_id: 'e2',
    row_revision: 'row-two',
    revision: 'plan-1',
    without_owner: true,
    use_snapshots: true,
  });
  expect(screen.queryByRole('button', { name: bulk })).toBeNull();
  fireEvent.click(button('Open operation'));
  expect(props.openJob).toHaveBeenCalledWith('original-job');
  expect(props.queued).toHaveBeenCalledOnce();
});

it('keeps confirmed owners and blocked rows out of owner removal and makes skip reversible', async () => {
  const owner = {
    ...proposal,
    basis: 'discord' as const,
    confidence: 'high' as const,
    owner_required: true as const,
  };
  const blocked = {
    ...item,
    confidence: 'blocked' as const,
    reason: 'Resolve the existing account.',
  };
  const { api, props } = fixture([owner, blocked]);
  render(<MigratePage {...props} />);
  await screen.findByText('Resolve the existing account.');
  expect(screen.queryByRole('button', { name: 'Migrate sam without owner' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Approve and migrate alex' })).toBeNull();
  api.mockResolvedValueOnce({
    plan: {
      revision: 'second',
      rows: [owner, { ...blocked, decision: 'skipped', revision: 'changed' }],
    },
    jobs: [],
  });
  fireEvent.click(button('Skip alex'));
  await screen.findByText('Skipped 1');
  api.mockResolvedValueOnce({ plan: { revision: 'third', rows: [owner, blocked] }, jobs: [] });
  fireEvent.click(button('Restore alex to plan'));
  await screen.findByText('Skipped 0');
  expect(api.mock.calls[2]![1].body).toEqual({
    revision: 'second',
    action: 'reset',
    source_user_id: 'e1',
    row_revision: 'changed',
  });
  expect(props.queued).not.toHaveBeenCalled();
});

it('removes stale controls on rejection and reloads without resubmitting or losing manual selection', async () => {
  const { props, api, initial } = fixture();
  const { rerender } = render(<MigratePage {...props} />);
  api.mockRejectedValueOnce(new Error('This migration plan changed.'));
  fireEvent.click(await screen.findByRole('button', { name: bulk }));
  expect(await screen.findByText('This migration plan changed.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: bulk })).toBeNull();
  rerender(<MigratePage {...props} selected={new Set(['e1'])} />);
  api.mockResolvedValueOnce({
    ...initial,
    rows: [{ ...item, source_username: 'replacement' }, proposal],
  });
  fireEvent.click(button('Refresh plan'));
  await screen.findByText(/The Emby roster changed/);
  expect(screen.queryByRole('button', { name: 'Approve and migrate alex' })).toBeNull();
  expect(screen.getByRole('checkbox', { name: 'Select alex' })).toHaveProperty('checked', true);
  expect(api.mock.calls.map(([, options]) => options.method ?? 'GET')).toEqual([
    'GET',
    'POST',
    'GET',
  ]);
});

it('refreshes a manual migration decision once the report is closed without rechecking progress', async () => {
  const { props, api } = fixture([item]);
  const users = (state: 'discovered' | 'migrating' | 'migrated') => ({
    emby: [
      {
        ...props.users.emby[0]!,
        migration: {
          state,
          last_synced_at: state === 'migrated' ? '2026-12-20T12:00:00Z' : null,
          coverage: null,
        },
      },
    ],
    jellyfin: [],
  });
  const { rerender } = render(<MigratePage {...props} users={users('discovered')} />);
  await screen.findByRole('button', { name: bulk });
  rerender(<MigratePage {...props} users={users('migrating')} />);
  rerender(<MigratePage {...props} users={users('migrating')} />);
  const finished = users('migrated');
  rerender(<MigratePage {...props} users={finished} dialogOpen />);
  expect(api).toHaveBeenCalledOnce();
  api.mockResolvedValueOnce({
    revision: 'changed',
    rows: [{ ...item, decision: 'accepted', job_id: 'manual' }],
  });
  rerender(<MigratePage {...props} users={finished} />);
  await screen.findByText('Approved 1');
  expect(screen.queryByRole('button', { name: bulk })).toBeNull();
  expect(api.mock.calls.map(([, options]) => options.method ?? 'GET')).toEqual(['GET', 'GET']);
});

it('F-10 keeps a recent exact match separate and shows the Discord join date', async () => {
  const joined_at = '2026-12-20T12:00:00Z';
  const { props } = fixture([
    { ...proposal, owner: { ...proposal.owner!, username: 'sam', joined_at }, basis: 'discord' },
  ]);
  render(<MigratePage {...props} />);
  await screen.findByText('Joined Discord ' + new Date(joined_at).toLocaleDateString());
  expect(screen.queryByRole('button', { name: bulk })).toBeNull();
  fireEvent.click(button('Exceptions 1'));
  for (const label of ['Approve and migrate sam', 'Edit migration for sam', 'Skip sam'])
    expect(button(label)).toBeTruthy();
});

it('refreshes accepted rows after creation and marks a completed cutover done with row undo', async () => {
  const created = { ...item, target_user_id: null, decision: 'accepted' as const };
  const { api, props } = fixture([created]);
  const { rerender } = render(<MigratePage {...props} />);
  await screen.findByText('New account');
  const lifecycle = {
    last_outcome: 'completed',
    last_synced_at: '2026-12-20T12:00:00Z',
    coverage: 1,
    revision: 'latest',
  };
  const account = props.users.emby[0];
  api.mockResolvedValueOnce({ revision: 'created', rows: [{ ...created, target_user_id: 'j1' }] });
  rerender(
    <MigratePage
      {...props}
      users={{
        emby: [{ ...account, migration: { ...lifecycle, state: 'migrated' } }],
        jellyfin: [],
      }}
    />,
  );
  await screen.findByText('Username match');
  expect(screen.queryByText('New account')).toBeNull();
  api.mockResolvedValueOnce({
    revision: 'disabled',
    rows: [{ ...created, target_user_id: 'j1', cut_over: true }],
  });
  rerender(
    <MigratePage
      {...props}
      users={{
        emby: [{ ...account, migration: { ...lifecycle, state: 'cut_over' } }],
        jellyfin: [],
      }}
    />,
  );
  await screen.findByText('Done');
  expect(screen.queryByText('Blocked')).toBeNull();
  expect(button('Undo for alex')).toBeTruthy();
  expect(api).toHaveBeenCalledTimes(3);
});
