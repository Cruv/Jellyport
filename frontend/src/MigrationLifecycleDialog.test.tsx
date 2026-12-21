// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MigratePage } from './WorkspacePages';
import type { Api, ApiOptions, MediaUser, MigrationLifecycle, Overview } from './types';

function user(name: string, patch: Partial<MigrationLifecycle> = {}): MediaUser {
  return {
    Id: `source-${name}`,
    Name: name,
    migration: {
      state: 'migrated',
      last_synced_at: '2026-01-01T01:02:03Z',
      coverage: 1,
      catch_up: false,
      revision: `revision-${name}`,
      ...patch,
    },
  };
}

function fixture(emby: MediaUser[], selected = false, search = '') {
  const post = vi.fn().mockResolvedValue({ results: [{ id: emby[0].Id, message: 'Applied' }] });
  const api = vi.fn(async (path: string, options?: ApiOptions) => {
    if (path === '/api/migrations/plan')
      return {
        revision: 'plan',
        rows: emby.map((u) => ({
          source_user_id: u.Id,
          source_username: u.Name,
          username: u.Name,
          target_user_id: 'target-' + u.Id,
          basis: 'jellyfin',
          confidence: 'high',
          decision: 'accepted',
        })),
      };
    if (path === '/api/migrations/lifecycle' && options?.method === 'POST')
      return post(options.body);
    throw new Error('Unexpected API request');
  }) as Api;
  const props = {
    api,
    users: { emby, jellyfin: [] },
    overview: {
      connections: { emby: { connected: true }, jellyfin: { connected: true } },
    } as Overview,
    selected: new Set(selected ? emby.map((u) => u.Id) : []),
    select: vi.fn(),
    search,
    setSearch: vi.fn(),
    preview: vi.fn(),
    useSnapshots: true,
    setUseSnapshots: vi.fn(),
    busy: false,
    navigate: vi.fn(),
    queued: vi.fn(),
    openJob: vi.fn(),
    refreshRoster: vi.fn(async () => true),
  };
  const view = render(<MigratePage {...props} />);
  return { ...view, props, post };
}
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
afterEach(cleanup);

it.each([
  ['Enable daily sync', 'enable', false],
  ['Pause daily sync', 'pause', true],
  ['Sync now', 'sync', true],
] as const)(
  'runs %s for the exact row without changing selections',
  async (label, action, catch_up) => {
    const { props, post } = fixture([
      user('alex', { catch_up }),
      user('sam', { state: 'discovered' }),
      user('legacy', { revision: undefined }),
    ]);
    expect(screen.queryByRole('button', { name: 'Sync & cutover for sam' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Sync & cutover for legacy' })).toBeNull();
    expect(screen.getByText(catch_up ? 'Daily sync on' : 'Daily sync paused')).toBeTruthy();
    click('Sync & cutover for alex');
    expect(post).not.toHaveBeenCalled();
    click(label);
    await screen.findByText('Applied');
    expect(post).toHaveBeenCalledWith({
      action,
      users: [{ id: 'source-alex', revision: 'revision-alex' }],
    });
    expect(props.select).not.toHaveBeenCalled();
    expect(props.refreshRoster).toHaveBeenCalledOnce();
  },
);

it('scopes bulk cutover to migrated rows across filters, holds reviewed revisions and links partial results to the exact job', async () => {
  const { rerender, props, post } = fixture(
    [
      user('alex'),
      user('sam', { catch_up: true }),
      user('other', { state: 'cut_over' }),
      user('busy', { pending_cutover_sync: true }),
    ],
    true,
    'alex',
  );
  post.mockResolvedValueOnce({
    results: [
      { id: 'source-sam', error: 'The account pair changed.' },
      { id: 'source-alex', job_id: 'exact-job' },
    ],
  });
  click('Sync & cutover (4)');
  const dialog = within(screen.getByRole('dialog'));
  expect(dialog.getByText(/final live sync.*disables Emby.*private Discord message/)).toBeTruthy();
  expect(dialog.getByText('On · sam')).toBeTruthy();
  expect(dialog.getByText('Paused · alex')).toBeTruthy();
  expect(dialog.getByRole('button', { name: 'Re-enable Emby (1)' })).toBeTruthy();
  rerender(
    <MigratePage
      {...props}
      users={{
        ...props.users,
        emby: props.users.emby.map((row) => user(row.Name, { revision: 'new-' + row.Id })),
      }}
    />,
  );
  click('Cut over to Jellyfin (2)');
  expect(await dialog.findByText('The account pair changed.')).toBeTruthy();
  expect(post).toHaveBeenCalledWith({
    action: 'cutover',
    users: [
      { id: 'source-alex', revision: 'revision-alex' },
      { id: 'source-sam', revision: 'revision-sam' },
    ],
  });
  expect(props.queued).toHaveBeenCalledOnce();
  click('Open report');
  expect(props.openJob).toHaveBeenCalledWith('exact-job');
  expect(screen.queryByRole('dialog')).toBeNull();
});

it.each([
  ['cut_over', undefined, 'Re-enable Emby', 'undo'],
  ['migrated', 'disabling', 'Verify Emby disable', 'cutover'],
  ['cut_over', 'enabling', 'Verify Emby restore', 'undo'],
] as const)(
  'offers only the applicable Emby recovery for %s, pending %s',
  async (state, cutover_pending, label, action) => {
    const { post } = fixture([
      user('sam', { state, cutover_pending, cutover_error: 'Access not confirmed.' }),
    ]);
    expect(screen.getByText('Access not confirmed.')).toBeTruthy();
    click('Sync & cutover for sam');
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.getAllByRole('button').map((button) => button.textContent)).toEqual([
      '',
      label,
      ...(cutover_pending
        ? [cutover_pending === 'enabling' ? 'Keep Emby disabled' : 'Keep Emby enabled']
        : []),
    ]);
    click(label);
    await screen.findByText('Applied');
    expect(post).toHaveBeenCalledWith({
      action,
      users: [{ id: 'source-sam', revision: 'revision-sam' }],
    });
  },
);

it('locks an in-flight cutover, refreshes after a lost response and never resubmits automatically', async () => {
  const { props, post } = fixture([user('sam'), user('busy', { pending_cutover_sync: true })]);
  expect(screen.getByText('Final sync in progress')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Sync & cutover for busy' })).toBeNull();
  let fail!: () => void;
  post.mockReturnValueOnce(
    new Promise((_, reject) => {
      fail = () => reject(new Error('Dropped response'));
    }),
  );
  click('Sync & cutover for sam');
  click('Cut over to Jellyfin');
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.getByRole('button', { name: 'Close dialog' })).toHaveProperty('disabled', true);
  click('Cut over to Jellyfin');
  fail();
  await screen.findByText(/No response/);
  expect(post).toHaveBeenCalledOnce();
  expect(props.refreshRoster).toHaveBeenCalledOnce();
  expect(props.queued).toHaveBeenCalledOnce();
});
