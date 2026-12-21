// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { WorkflowProvider } from './WorkflowRequirements';
import {
  AccountsPage,
  ActivityPage,
  MigratePage,
  OverviewPage,
  SubscriptionsPage,
} from './WorkspacePages';
import type {
  Api,
  ApiOptions,
  Job,
  Overview,
  Recovery,
  Settings,
  SubscriptionEvent,
} from './types';

const settings = { default_role_id: 'family-default' } as Settings;
const overview = {
  counts: { emby_users: 2, jellyfin_users: 1, jobs: 1 },
  recent_jobs: [],
  connections: {
    emby: { connected: true, configured: true },
    jellyfin: { connected: true, configured: true },
    discord: { connected: false },
  },
} as Overview;
const job = {
  id: 'family-job',
  status: 'queued',
  kind: 'account',
  created_at: '2026-10-08T12:00:00Z',
} as Job;
function page(api: Api) {
  const created = vi.fn();
  const notify = vi.fn();
  return {
    ...render(
      <AccountsPage
        settings={settings}
        overview={overview}
        api={api}
        created={created}
        notify={notify}
        navigate={vi.fn()}
      />,
    ),
    created,
    notify,
  };
}
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', window.location.pathname + window.location.search);
});

describe('Account page request lifecycle', () => {
  it('keeps manually entered creation and recovery usernames literal on phone keyboards', () => {
    page(vi.fn() as Api);
    const username = screen.getByLabelText('Username');
    fireEvent.change(username, { target: { value: 'Case_Sensitive_User' } });
    fireEvent.click(screen.getByRole('tab', { name: 'Recover interrupted creation' }));
    const recovery = screen.getByLabelText('Account to inspect');
    for (const input of [username, recovery]) {
      expect(input.getAttribute('autocapitalize')).toBe('none');
      expect(input.getAttribute('autocorrect')).toBe('off');
      expect(input.getAttribute('spellcheck')).toBe('false');
      expect(input.getAttribute('autocomplete')).toBe('off');
    }
    fireEvent.change(recovery, { target: { value: 'Other_User' } });
    fireEvent.click(screen.getByRole('tab', { name: 'New account' }));
    expect((username as HTMLInputElement).value).toBe('Case_Sensitive_User');
    fireEvent.click(screen.getByRole('tab', { name: 'Recover interrupted creation' }));
    expect((recovery as HTMLInputElement).value).toBe('Other_User');
  });
  it('creates an independent account without requiring a Discord identity', async () => {
    const api = vi.fn(async () => job) as Api;
    const { created } = page(api);
    expect(screen.getByRole('heading', { level: 1, name: 'Create account' })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'Child' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create account' }));
    await waitFor(() => expect(created).toHaveBeenCalledWith(job));
    expect(api).toHaveBeenCalledWith(
      '/api/accounts',
      expect.objectContaining({
        method: 'POST',
        body: { username: 'Child', discord_user_id: undefined },
      }),
    );
  });

  it('ignores a deferred account creation result after navigation away instead of opening a global job', async () => {
    let finish!: (value: Job) => void;
    let signal!: AbortSignal;
    const api = vi.fn(async (_path: string, options?: ApiOptions) => {
      signal = options!.signal!;
      return new Promise<Job>((resolve) => {
        finish = resolve;
      });
    }) as Api;
    const { unmount, created, notify } = page(api);
    fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'Child' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create account' }));
    await waitFor(() => expect(finish).toBeTypeOf('function'));
    unmount();
    expect(signal.aborted).toBe(true);
    await act(async () => finish(job));
    expect(created).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it('submits account creation only once while pending and clears the username after success', async () => {
    let finish!: (value: Job) => void;
    const api = vi.fn(
      async () =>
        new Promise<Job>((resolve) => {
          finish = resolve;
        }),
    ) as Api;
    const { created, notify } = page(api);
    const username = screen.getByLabelText('Username') as HTMLInputElement;
    fireEvent.change(username, { target: { value: '  Child  ' } });
    const form = username.closest('form')!;
    fireEvent.submit(form);
    // A repeated form submit must be guarded independently of the disabled button.
    fireEvent.submit(form);
    expect(api).toHaveBeenCalledTimes(1);
    expect(api).toHaveBeenCalledWith(
      '/api/accounts',
      expect.objectContaining({ body: { username: 'Child', discord_user_id: undefined } }),
    );
    expect(
      (screen.getByRole('button', { name: 'Creating account…' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    await act(async () => finish(job));
    expect(created).toHaveBeenCalledExactlyOnceWith(job);
    expect(notify).toHaveBeenCalledExactlyOnceWith('Account creation started.');
    expect(username.value).toBe('');
  });

  it('preserves account input after a failed request and allows one explicit retry', async () => {
    const api = vi
      .fn()
      .mockRejectedValueOnce(new Error('Synthetic service unavailable.'))
      .mockResolvedValueOnce(job) as Api;
    const { created, notify } = page(api);
    const username = screen.getByLabelText('Username') as HTMLInputElement;
    fireEvent.change(username, { target: { value: 'Child' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create account' }));
    await waitFor(() =>
      expect(notify).toHaveBeenCalledWith('Synthetic service unavailable.', true),
    );
    expect(created).not.toHaveBeenCalled();
    expect(username.value).toBe('Child');
    expect(api).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Create account' }));
    await waitFor(() => expect(created).toHaveBeenCalledExactlyOnceWith(job));
    expect(api).toHaveBeenCalledTimes(2);
    expect(username.value).toBe('');
  });

  it('rejects whitespace-only account names before sending a request', () => {
    const api = vi.fn() as Api;
    const { created } = page(api);
    const username = screen.getByLabelText('Username');
    fireEvent.change(username, { target: { value: '   ' } });
    fireEvent.submit(username.closest('form')!);
    expect(api).not.toHaveBeenCalled();
    expect(created).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(username);
  });

  it('ignores a deferred recovery result after leaving the page', async () => {
    let finish!: (value: Job) => void;
    const recovery: Recovery = {
      username: 'Child',
      eligible: true,
      target_user_id: 'jf-child',
      reason: 'Tracked incomplete creation.',
    };
    const api = vi.fn(async (path: string) => {
      if (path.startsWith('/api/accounts/recovery?')) return recovery;
      return new Promise<Job>((resolve) => {
        finish = resolve;
      });
    }) as Api;
    const { unmount, created, notify } = page(api);
    fireEvent.click(screen.getByRole('tab', { name: 'Recover interrupted creation' }));
    fireEvent.change(screen.getByLabelText('Account to inspect'), { target: { value: 'Child' } });
    fireEvent.click(screen.getByRole('button', { name: 'Inspect account' }));
    fireEvent.click(
      await screen.findByLabelText(
        'I inspected this Jellyfin account and approve a new password and account defaults.',
      ),
    );
    expect(notify).toHaveBeenCalledExactlyOnceWith(
      'Account inspected. Review the recovery details before continuing.',
    );
    notify.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Recover account' }));
    await waitFor(() => expect(finish).toBeTypeOf('function'));
    unmount();
    await act(async () => finish(job));
    expect(created).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it('discards a pending inspection if the account name changes and requires a new inspection', async () => {
    let finish!: (value: Recovery) => void;
    const api = vi
      .fn()
      .mockImplementationOnce(
        async () =>
          new Promise<Recovery>((resolve) => {
            finish = resolve;
          }),
      )
      .mockResolvedValueOnce({
        username: 'River',
        eligible: false,
        reason: 'No tracked incomplete creation.',
      }) as Api;
    const { created } = page(api);
    fireEvent.click(screen.getByRole('tab', { name: 'Recover interrupted creation' }));
    const username = screen.getByLabelText('Account to inspect');
    fireEvent.change(username, { target: { value: 'Child' } });
    fireEvent.click(screen.getByRole('button', { name: 'Inspect account' }));
    fireEvent.input(username, { target: { value: 'River' } });
    await act(async () =>
      finish({
        username: 'Child',
        eligible: true,
        target_user_id: 'jf-child',
        reason: 'Tracked incomplete creation.',
      }),
    );
    expect(screen.queryByText('Child · Eligible for recovery')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Recover account' })).toBeNull();
    expect(created).not.toHaveBeenCalled();
    expect(api).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Inspect account' }));
    await screen.findByText('River · Recovery unavailable');
    expect(api).toHaveBeenLastCalledWith(
      '/api/accounts/recovery?username=River',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(screen.queryByRole('button', { name: 'Recover account' })).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
  });
});

describe('Workspace navigation and migration controls', () => {
  it.each(['loading', 'blocked', 'failed'])(
    'allows migration selections while requirements are %s without enabling preview',
    async (state) => {
      const api = vi.fn(async () => {
        if (state === 'loading') return new Promise(() => {});
        if (state === 'failed') throw new Error('Requirements are temporarily unavailable.');
        return {
          checked_at: new Date().toISOString(),
          actions: {
            migrate_saved: {
              ready: false,
              blockers: [
                {
                  code: 'matching_catalog',
                  message: 'Import a current Jellyfin matching catalog before migrating.',
                  route: { page: 'settings', tab: 'history', subtab: 'jellyfin' },
                },
              ],
              warnings: [],
            },
          },
        };
      }) as Api;
      function Selection() {
        const [selected, select] = useState(new Set<string>());
        return (
          <WorkflowProvider api={api} notify={vi.fn()} enabled onSettingsSaved={vi.fn()}>
            <MigratePage
              users={{
                emby: [
                  { Id: 'source-one', Name: 'MemberOne' },
                  { Id: 'source-two', Name: 'MemberTwo' },
                ],
                jellyfin: [],
              }}
              overview={overview}
              selected={selected}
              select={select}
              search=""
              setSearch={vi.fn()}
              preview={vi.fn()}
              useSnapshots
              setUseSnapshots={vi.fn()}
              busy={false}
              navigate={vi.fn()}
            />
          </WorkflowProvider>
        );
      }
      render(<Selection />);
      if (state === 'blocked') await screen.findByText('Before you continue');
      if (state === 'failed') await screen.findByText('Requirements are temporarily unavailable.');
      const one = screen.getByRole('checkbox', { name: 'Select MemberOne' }) as HTMLInputElement;
      const all = screen.getByRole('checkbox', {
        name: 'Select all visible Emby users',
      }) as HTMLInputElement;
      expect(one.disabled).toBe(false);
      expect(all.disabled).toBe(false);
      fireEvent.click(one);
      expect(one.checked).toBe(true);
      expect(all.indeterminate).toBe(true);
      fireEvent.click(all);
      expect(all.checked).toBe(true);
      expect(
        (screen.getByRole('checkbox', { name: 'Select MemberTwo' }) as HTMLInputElement).checked,
      ).toBe(true);
      expect(
        (screen.getByRole('button', { name: 'Preview migration (2)' }) as HTMLButtonElement)
          .disabled,
      ).toBe(true);
      fireEvent.click(screen.getByRole('button', { name: 'Clear selection' }));
      expect(one.checked).toBe(false);
    },
  );
  it('keeps a new-account draft when switching to recovery without starting either action', () => {
    const api = vi.fn() as Api;
    page(api);
    fireEvent.change(screen.getByRole('textbox', { name: 'Username' }), {
      target: { value: 'Family' },
    });
    fireEvent.click(screen.getByRole('tab', { name: 'Recover interrupted creation' }));
    expect(screen.queryByRole('textbox', { name: 'Username' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Inspect account' })).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: 'New account' }));
    expect((screen.getByRole('textbox', { name: 'Username' }) as HTMLInputElement).value).toBe(
      'Family',
    );
    expect(api).not.toHaveBeenCalled();
  });

  it('selects only one migration page at a time, retains other pages, and enforces the batch limit', () => {
    const users = {
      emby: Array.from({ length: 120 }, (_, i) => ({
        Id: `source-${i}`,
        Name: `Crew${String(i).padStart(3, '0')}`,
      })),
      jellyfin: [],
    };
    function Batch() {
      const [selected, select] = useState(new Set<string>());
      const [search, setSearch] = useState('');
      return (
        <MigratePage
          users={users}
          overview={overview}
          selected={selected}
          select={select}
          search={search}
          setSearch={setSearch}
          preview={vi.fn()}
          useSnapshots
          setUseSnapshots={vi.fn()}
          busy={false}
          navigate={vi.fn()}
        />
      );
    }
    render(<Batch />);
    const nav = screen.getByRole('navigation', { name: 'Emby users' });
    expect(screen.getAllByRole('row')).toHaveLength(26);
    for (let i = 0; i < 4; i++) {
      fireEvent.click(screen.getByRole('checkbox', { name: 'Select all visible Emby users' }));
      fireEvent.click(within(nav).getByRole('button', { name: 'Next page' }));
    }
    expect(
      (screen.getByRole('checkbox', { name: 'Select Crew100' }) as HTMLInputElement).disabled,
    ).toBe(true);
    expect(screen.getByRole('button', { name: 'Preview migration (100)' })).toBeTruthy();
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search Emby users' }), {
      target: { value: 'Crew000' },
    });
    const first = screen.getByRole('checkbox', { name: 'Select Crew000' }) as HTMLInputElement;
    expect(first.checked).toBe(true);
    expect(first.disabled).toBe(false);
    fireEvent.click(first);
    expect(screen.getByRole('button', { name: 'Preview migration (99)' })).toBeTruthy();
  });

  it('filters activity across pages and distinguishes no matches from no operations', () => {
    const jobs = Array.from(
      { length: 80 },
      (_, i) => ({ ...job, id: `job-${i}`, status: i === 70 ? 'failed' : 'completed' }) as Job,
    );
    render(<ActivityPage jobs={jobs} navigate={vi.fn()} openJob={vi.fn()} refresh={vi.fn()} />);
    expect(screen.getAllByRole('row')).toHaveLength(26);
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Status' }), {
      target: { value: 'failed' },
    });
    expect(screen.getAllByRole('row')).toHaveLength(2);
    expect(screen.getByText('1–1 of 1')).toBeTruthy();
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search operations' }), {
      target: { value: 'nonexistent' },
    });
    expect(screen.getByText('No matching operations')).toBeTruthy();
    expect(screen.queryByText('A fresh start')).toBeNull();
  });

  it('reviews every filtered activity result rather than only the current page', () => {
    const jobs = Array.from({ length: 80 }, (_, i) => ({
      ...job,
      id: `job-${i}`,
      status: i % 2 ? 'failed' : 'completed',
    }));
    const clearHistory = vi.fn();
    render(
      <ActivityPage
        jobs={jobs}
        navigate={vi.fn()}
        openJob={vi.fn()}
        refresh={vi.fn()}
        clearHistory={clearHistory}
      />,
    );
    fireEvent.change(screen.getByRole('combobox', { name: 'Status' }), {
      target: { value: 'failed' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete activity…' }));
    expect(clearHistory).toHaveBeenCalledWith(
      jobs.filter((item) => item.status === 'failed').map((item) => item.id),
      true,
    );
  });

  it('offers direct reviewed deletion for each finished report while protecting unfinished work', () => {
    const clearHistory = vi.fn();
    const statuses = [
      'completed',
      'partial',
      'failed',
      'canceled',
      'cancelled',
      'interrupted',
      'queued',
      'running',
      'unknown',
    ];
    const jobs = statuses.map((status) => ({ ...job, id: `report-${status}`, status }));
    const openJob = vi.fn();
    render(
      <ActivityPage
        jobs={jobs}
        navigate={vi.fn()}
        openJob={openJob}
        refresh={vi.fn()}
        clearHistory={clearHistory}
      />,
    );
    for (const status of statuses.slice(0, 6)) {
      const report = jobs.find((value) => value.status === status)!;
      fireEvent.click(screen.getByRole('button', { name: `Delete activity report ${report.id}` }));
      expect(clearHistory).toHaveBeenLastCalledWith([report.id], true, report);
    }
    for (const status of ['queued', 'running', 'unknown'])
      expect(
        screen.queryByRole('button', { name: `Delete activity report report-${status}` }),
      ).toBeNull();
    expect(openJob).not.toHaveBeenCalled();
  });

  it.each([
    ['refresh', 'Refresh members'],
    ['member', 'Review member'],
  ] as const)(
    'uses the server-directed role repair action %s despite account names and error text',
    (action, label) => {
      const review = vi.fn();
      const event: SubscriptionEvent = {
        id: 'synthetic',
        source: 'mee6_roles',
        action: 'subscribe',
        status: 'failed',
        created_at: job.created_at,
        username: 'storm',
        discord_user_id: '123456789012345678',
        role_review_action: action,
        error: 'Emby storm_2. Refresh the household.',
      };
      render(
        <SubscriptionsPage
          events={[event]}
          navigate={vi.fn()}
          openJob={vi.fn()}
          refresh={vi.fn()}
          review={review}
          ignore={vi.fn()}
          busy={false}
        />,
      );
      fireEvent.click(screen.getByRole('button', { name: label }));
      expect(review).toHaveBeenCalledWith(event);
    },
  );
  it.each(['mee6_roles', 'role_reconciliation', 'discord_role'])(
    'displays a named role event for %s without an internal ID or source key',
    (source) => {
      const event = {
        id: 'sample-event',
        discord_user_id: '123456789012345678',
        username: 'storm',
        action: 'subscribe',
        source,
        status: 'failed',
        created_at: job.created_at,
      };
      render(
        <SubscriptionsPage
          events={[event]}
          navigate={vi.fn()}
          openJob={vi.fn()}
          refresh={vi.fn()}
          review={vi.fn()}
          ignore={vi.fn()}
          busy={false}
        />,
      );
      expect(screen.getByText('storm')).toBeTruthy();
      expect(screen.getByText('Discord roles')).toBeTruthy();
      expect(document.body.textContent).not.toContain(event.discord_user_id);
      expect(document.body.textContent).not.toContain(source);
    },
  );
  it('shows cleared subscription reports without offering a broken operation link', () => {
    const openJob = vi.fn();
    const events: SubscriptionEvent[] = [
      {
        id: 'settled-event',
        action: 'subscribe',
        status: 'applied',
        created_at: job.created_at,
        report_cleared: true,
      },
    ];
    render(
      <SubscriptionsPage
        events={events}
        navigate={vi.fn()}
        openJob={openJob}
        refresh={vi.fn()}
        review={vi.fn()}
        ignore={vi.fn()}
        busy={false}
      />,
    );
    fireEvent.click(screen.getByRole('tab', { name: 'Processed' }));
    expect(screen.getByText('Report deleted')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'View operation' })).toBeNull();
    expect(openJob).not.toHaveBeenCalled();
  });

  it('separates actionable subscriptions from processed events without changing them', () => {
    const events = [
      {
        id: 'pending',
        action: 'subscribe',
        status: 'pending',
        username: 'NewCrew',
        created_at: '2026-10-08T12:00:00Z',
      },
      {
        id: 'processed',
        action: 'subscribe',
        status: 'ignored',
        username: 'OldCrew',
        created_at: '2026-10-08T12:00:00Z',
      },
    ] as SubscriptionEvent[];
    const review = vi.fn();
    const ignore = vi.fn();
    render(
      <SubscriptionsPage
        events={events}
        navigate={vi.fn()}
        openJob={vi.fn()}
        refresh={vi.fn()}
        review={review}
        ignore={ignore}
        busy={false}
      />,
    );
    expect(screen.getByText('NewCrew')).toBeTruthy();
    expect(screen.queryByText('OldCrew')).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'Processed' }));
    expect(screen.getByText('OldCrew')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Review' })).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'All events' }));
    expect(screen.getByText('NewCrew')).toBeTruthy();
    expect(screen.getByText('OldCrew')).toBeTruthy();
    expect(review).not.toHaveBeenCalled();
    expect(ignore).not.toHaveBeenCalled();
  });
  it('makes the overview task actions direct and keeps server readiness visible', () => {
    const navigate = vi.fn();
    render(
      <OverviewPage overview={overview} navigate={navigate} openJob={vi.fn()} refresh={vi.fn()} />,
    );
    expect(screen.getByRole('heading', { level: 1, name: 'Overview' })).toBeTruthy();
    expect(screen.getByText('Servers are ready')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Create an account/ }));
    expect(navigate).toHaveBeenCalledWith('accounts');
    fireEvent.click(screen.getByRole('button', { name: /Review subscriptions/ }));
    expect(navigate).toHaveBeenCalledWith('subscriptions');
  });

  it('shows the last sync separately from a failed retry, zero coverage and same-name matches', () => {
    const at = '2026-12-20T12:00:00Z';
    render(
      <MigratePage
        users={{
          emby: [
            {
              Id: 'source-1',
              Name: 'Alex',
              migration: { state: 'discovered', last_synced_at: null, coverage: null },
            },
            {
              Id: 'source-2',
              Name: 'Sam',
              migration: {
                state: 'migrated',
                last_synced_at: at,
                coverage: 0.875,
                last_outcome: 'failed',
              },
            },
            {
              Id: 'source-3',
              Name: 'Jo',
              migration: { state: 'cut_over', last_synced_at: at, coverage: 0 },
            },
            { Id: 'source-4', Name: 'Legacy' },
          ],
          jellyfin: [{ Id: 'matching', Name: 'Alex' }],
        }}
        overview={overview}
        selected={new Set()}
        select={vi.fn()}
        search=""
        setSearch={vi.fn()}
        preview={vi.fn()}
        useSnapshots={true}
        setUseSnapshots={vi.fn()}
        busy={false}
        navigate={vi.fn()}
      />,
    );
    const row = (name: string) =>
      within(screen.getByRole('checkbox', { name: `Select ${name}` }).closest('tr')!);
    expect(row('Alex').getByText('Username match')).toBeTruthy();
    expect(row('Alex').getByText('Never synced')).toBeTruthy();
    expect(row('Alex').queryByText(/% matched/)).toBeNull();
    expect(row('Sam').getByText('Migrated')).toBeTruthy();
    expect(row('Sam').getByText('Last attempt failed')).toBeTruthy();
    expect(row('Sam').getByText('87.5% matched')).toBeTruthy();
    expect(row('Sam').getByText('Last synced').querySelector('time')?.dateTime).toBe(at);
    expect(row('Jo').getByText('Cut over')).toBeTruthy();
    expect(row('Jo').getByText('0.0% matched')).toBeTruthy();
    expect(row('Legacy').getByText('No sync record')).toBeTruthy();
  });

  it('keeps migration review explicit and snapshot controls available beside user selection', () => {
    const preview = vi.fn();
    const navigate = vi.fn();
    const select = vi.fn();
    const setUseSnapshots = vi.fn();
    const props = {
      users: {
        emby: [
          { Id: 'source-one', Name: 'MemberOne' },
          { Id: 'source-two', Name: 'MemberTwo' },
        ],
        jellyfin: [{ Id: 'target-one', Name: 'MemberOne' }],
      },
      overview,
      selected: new Set(['source-two']),
      select,
      search: 'MemberOne',
      setSearch: vi.fn(),
      preview,
      useSnapshots: true,
      setUseSnapshots,
      busy: false,
      navigate,
    };
    const { rerender } = render(<MigratePage {...props} />);
    expect(screen.getByRole('heading', { level: 1, name: 'Migrate users' })).toBeTruthy();
    expect(screen.getByText(/Missing data stops the preview/)).toBeTruthy();
    expect(preview).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select all visible Emby users' }));
    expect(select).toHaveBeenCalledWith(new Set(['source-two', 'source-one']));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Use saved Emby snapshot' }));
    expect(setUseSnapshots).toHaveBeenCalledWith(false);
    fireEvent.click(screen.getByText('What is migrated', { selector: 'summary' }));
    expect(screen.queryByRole('button', { name: 'User mappings' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Preview migration (1)' }));
    expect(preview).toHaveBeenCalledOnce();

    rerender(<MigratePage {...props} busy />);
    expect(
      (screen.getByRole('button', { name: 'Preparing review…' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (screen.getByRole('checkbox', { name: 'Use saved Emby snapshot' }) as HTMLInputElement)
        .disabled,
    ).toBe(true);
    expect(
      (screen.getByRole('checkbox', { name: 'Select all visible Emby users' }) as HTMLInputElement)
        .disabled,
    ).toBe(true);
    expect(
      (screen.getByRole('checkbox', { name: 'Select MemberOne' }) as HTMLInputElement).disabled,
    ).toBe(true);
  });

  it('deselects only visible migration users and retains hidden selections without mutating the input', () => {
    const selected = new Set(['source-one', 'source-two', 'source-hidden']);
    const select = vi.fn();
    const props = {
      users: {
        emby: [
          { Id: 'source-one', Name: 'CrewOne' },
          { Id: 'source-two', Name: 'CrewTwo' },
          { Id: 'source-hidden', Name: 'Family' },
        ],
        jellyfin: [],
      },
      overview,
      selected,
      select,
      search: '  cReW  ',
      setSearch: vi.fn(),
      preview: vi.fn(),
      useSnapshots: true,
      setUseSnapshots: vi.fn(),
      busy: false,
      navigate: vi.fn(),
    };
    const { rerender } = render(<MigratePage {...props} />);
    const all = screen.getByRole('checkbox', {
      name: 'Select all visible Emby users',
    }) as HTMLInputElement;
    expect(all.checked).toBe(true);
    fireEvent.click(all);
    expect(select).toHaveBeenLastCalledWith(new Set(['source-hidden']));
    expect([...selected]).toEqual(['source-one', 'source-two', 'source-hidden']);
    expect(screen.queryByRole('checkbox', { name: 'Select Family' })).toBeNull();

    rerender(<MigratePage {...props} selected={new Set(['source-one', 'source-hidden'])} />);
    expect(all.checked).toBe(false);
    expect(all.indeterminate).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select CrewOne' }));
    expect(select).toHaveBeenLastCalledWith(new Set(['source-hidden']));

    rerender(<MigratePage {...props} search="no matches" />);
    expect(screen.getByText('No matching users')).toBeTruthy();
    expect(props.preview).not.toHaveBeenCalled();
    expect(select).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole('button', { name: 'Clear selection' }));
    expect(select).toHaveBeenLastCalledWith(new Set());
  });

  it('opens the selected operation from the activity table', () => {
    const openJob = vi.fn();
    render(<ActivityPage jobs={[job]} navigate={vi.fn()} openJob={openJob} refresh={vi.fn()} />);
    expect(screen.getByRole('heading', { level: 1, name: 'Activity' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'View operation details' }));
    expect(openJob).toHaveBeenCalledWith(job.id);
  });

  it('keeps subscription review and ignore separate and disables both during a request', () => {
    const event: SubscriptionEvent = {
      id: 'subscription-one',
      action: 'subscribe',
      status: 'pending',
      username: 'MemberOne',
      created_at: '2026-10-08T12:00:00Z',
    };
    const review = vi.fn();
    const ignore = vi.fn();
    const props = {
      events: [event],
      navigate: vi.fn(),
      openJob: vi.fn(),
      refresh: vi.fn(),
      review,
      ignore,
      busy: false,
    };
    const { rerender } = render(<SubscriptionsPage {...props} />);
    expect(screen.getByRole('heading', { level: 1, name: 'Subscriptions' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Review' }));
    expect(review).toHaveBeenCalledWith(event);
    fireEvent.click(screen.getByRole('button', { name: 'Ignore' }));
    expect(ignore).toHaveBeenCalledWith(event);
    rerender(<SubscriptionsPage {...props} busy />);
    expect((screen.getByRole('button', { name: 'Review' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect((screen.getByRole('button', { name: 'Ignore' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });
});

describe('Daily administration corrective routes', () => {
  it('routes each offline server to its own controls and preserves readiness detail', () => {
    render(
      <OverviewPage
        overview={{
          ...overview,
          connections: {
            emby: { configured: true, connected: false, error: 'Synthetic source unreachable' },
            jellyfin: {
              configured: true,
              connected: false,
              error: 'Synthetic destination unreachable',
            },
            discord: { enabled: true, connected: false, error: 'Synthetic bot offline' },
          },
        }}
        navigate={vi.fn()}
        openJob={vi.fn()}
        refresh={vi.fn()}
      />,
    );
    for (const [name, route] of [
      ['Emby', '#/settings/media/emby'],
      ['Jellyfin', '#/settings/media/jellyfin'],
      ['Discord', '#/settings/discord/connection'],
    ] as const) {
      fireEvent.click(screen.getByRole('button', { name: `Configure ${name} connection` }));
      expect(window.location.hash).toBe(route);
    }
    expect(screen.getByText('Synthetic source unreachable')).toBeTruthy();
  });
  it('counts failed subscription events as needing attention and routes setup precisely', () => {
    const events = [
      {
        id: 'failed-event',
        action: 'subscribe',
        status: 'failed',
        username: 'SyntheticCrew',
        created_at: '2026-10-18T00:00:00Z',
      },
    ] as SubscriptionEvent[];
    const { rerender } = render(
      <SubscriptionsPage
        events={events}
        navigate={vi.fn()}
        openJob={vi.fn()}
        refresh={vi.fn()}
        review={vi.fn()}
        ignore={vi.fn()}
        busy={false}
      />,
    );
    expect(screen.getByText('1 event needs review · 0 pending · 1 failed.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Automation settings' }));
    expect(window.location.hash).toBe('#/settings/automation/rules');
    rerender(
      <SubscriptionsPage
        events={[]}
        navigate={vi.fn()}
        openJob={vi.fn()}
        refresh={vi.fn()}
        review={vi.fn()}
        ignore={vi.fn()}
        busy={false}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Configure Discord' }));
    expect(window.location.hash).toBe('#/settings/discord/connection');
  });
  it('defers mapping identity resolution until preview instead of promising account creation', () => {
    render(
      <MigratePage
        users={{
          emby: [{ Id: 'source', Name: 'DifferentName' }],
          jellyfin: [{ Id: 'mapped-target', Name: 'Simplified' }],
        }}
        overview={overview}
        selected={new Set()}
        select={vi.fn()}
        search=""
        setSearch={vi.fn()}
        preview={vi.fn()}
        useSnapshots={true}
        setUseSnapshots={vi.fn()}
        busy={false}
        navigate={vi.fn()}
      />,
    );
    expect(screen.queryByText('Will be created')).toBeNull();
    expect(screen.getByText('Destination checked in review')).toBeTruthy();
    expect(screen.getByText(/Preview resolves saved mappings/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Manage saved history' }));
    expect(window.location.hash).toBe('#/settings/history/emby');
  });
});
