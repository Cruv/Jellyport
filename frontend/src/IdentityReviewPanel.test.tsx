// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StripeIdentityAccountReview } from './IdentityReviewPanel';
import type {
  IdentityReviewApplyResult,
  IdentityReviewRow,
  IdentityReviewSnapshot,
} from '../../server/identity-review-types';
import type { Api, ApiOptions } from './types';

const source = { available: true, complete: true, updated_at: '2026-10-22T01:00:00Z' };
function directory(count = 1): IdentityReviewSnapshot {
  const rows: IdentityReviewRow[] = Array.from({ length: count }, (_, index) => {
    const account = {
      kind: 'emby' as const,
      id: `emby_synthetic_${index}`,
      name: `synthetic.member${index}`,
      disabled: false,
      family: false,
      administrator: false,
      owner_discord_id: null,
      slot: null,
    };
    return {
      id: `member:${index}`,
      member: {
        id: `${123456789012340000n + BigInt(index)}`,
        username: `synthetic.member${index}`,
        roles: [],
      },
      member_candidates: [],
      customers: [
        {
          id: `cus_synthetic${index}`,
          name: `Synthetic customer ${index}`,
          email: `synthetic${index}@example.test`,
          linked_discord_id: null,
          proposed_discord_id: null,
          statuses: ['active'],
          tier_id: 'sloop',
          active_subscription: true,
        },
      ],
      confirmed_accounts: [],
      suggestions: [{ account, reason: 'Unique exact Discord username', reliable: true }],
      gaps: ['active_subscription_no_media'],
      exception: null,
      reliable: true,
      conflict: null,
    };
  });
  return {
    revision: 'directory-revision-1',
    generated_at: '2026-10-22T01:00:00Z',
    sources: { discord: source, emby: source, jellyfin: source, stripe: source },
    rows,
    accounts: rows.flatMap((row) => row.suggestions.map(({ account }) => account)),
    summary: {
      members: count,
      unlinked_accounts: count,
      suggestions: count,
      gaps: count,
      acknowledged: 0,
    },
  };
}
const saved: IdentityReviewApplyResult = {
  approved: 1,
  roles: { status: 'updated', updated: 1, failed: 0 },
  warnings: [],
};
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});
function page(value = directory(), respond?: Api) {
  const api = vi.fn(async <T,>(path: string, options?: ApiOptions) => {
    if (respond) return respond<T>(path, options);
    return (path === '/api/identity-review/apply' ? saved : value) as T;
  }) as Api;
  const notify = vi.fn();
  const member = value.rows[0].member!;
  return {
    ...render(
      <StripeIdentityAccountReview
        api={api}
        notify={notify}
        demo={false}
        customerId="cus_synthetic0"
        member={{
          id: member.id,
          username: member.username,
          display_name: null,
          nickname: null,
          membership_active: null,
        }}
        onApplied={vi.fn()}
        onCancel={vi.fn()}
      />,
    ),
    api,
    notify,
  };
}
const calls = (api: Api, path: string) =>
  (api as ReturnType<typeof vi.fn>).mock.calls.filter(([value]) => value === path);
async function openFirst() {
  await screen.findByRole('button', { name: 'Approve identity & update roles' });
  return document.body;
}

describe('Stripe identity approval and organization role recovery', () => {
  it('does not replay an uncertain or stale approval, exposes no raw errors, and needs refresh before retry', async () => {
    const value = directory();
    const p = page(value, async <T,>(path: string) => {
      if (path === '/api/identity-review/apply') throw new Error('PRIVATE_STRIPE_DATA');
      return value as T;
    });
    const dialog = await openFirst();
    fireEvent.click(
      within(dialog).getByRole('button', { name: 'Approve identity & update roles' }),
    );
    await screen.findByText(/Approval could not be confirmed/);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.body.textContent).not.toContain('PRIVATE_STRIPE_DATA');
    expect(calls(p.api, '/api/identity-review/apply')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh account review' }));
    await openFirst();
    expect(calls(p.api, '/api/identity-review/refresh')[0][1]!.method).toBe('POST');
  });

  it('aborts reads and ignores late private responses when leaving the screen', async () => {
    let finish!: (value: IdentityReviewSnapshot) => void;
    let signal!: AbortSignal;
    const p = page(directory(), async <T,>(_path: string, options?: ApiOptions) => {
      signal = options!.signal!;
      return new Promise<IdentityReviewSnapshot>((resolve) => {
        finish = resolve;
      }) as Promise<T>;
    });
    p.unmount();
    expect(signal.aborted).toBe(true);
    await act(async () => finish(directory()));
    expect(screen.queryByText('@synthetic.member0')).toBeNull();
    expect(p.notify).not.toHaveBeenCalled();
  });

  it('the inline Stripe flow offers media confirmation for an already-approved customer link', async () => {
    const value = directory();
    value.rows[0].customers[0].linked_discord_id = value.rows[0].member!.id;
    const api = vi.fn(
      async <T,>(path: string) => (path === '/api/identity-review/apply' ? saved : value) as T,
    ) as Api;
    const onApplied = vi.fn();
    render(
      <StripeIdentityAccountReview
        api={api}
        notify={vi.fn()}
        demo={false}
        customerId="cus_synthetic0"
        member={{
          id: value.rows[0].member!.id,
          username: 'synthetic.member0',
          display_name: null,
          nickname: null,
          membership_active: null,
        }}
        onApplied={onApplied}
        onCancel={vi.fn()}
      />,
    );
    await screen.findByText('Link existing accounts; Jellyfin is optional');
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Approve identity & update roles' }));
    await waitFor(() => expect(onApplied).toHaveBeenCalledOnce());
    expect(
      calls(api, '/api/identity-review/apply')[0][1]!.body.selections[0].stripe_customer_ids,
    ).toEqual([]);
  });

  it('polls a queued durable role job to completion without replaying identity approval', async () => {
    const value = directory();
    let polls = 0;
    const queued: IdentityReviewApplyResult = {
      ...saved,
      roles: { status: 'queued', task_id: 'synthetic-role-job', updated: 0, failed: 0 },
    };
    const p = page(value, async <T,>(path: string) => {
      if (path === '/api/identity-review/apply') return queued as T;
      if (path === '/api/identity-review/roles/synthetic-role-job')
        return {
          ...queued.roles,
          status: ++polls === 1 ? 'queued' : 'updated',
          updated: polls === 1 ? 0 : 1,
        } as T;
      return value as T;
    });
    const dialog = await openFirst();
    vi.useFakeTimers();
    await act(async () =>
      fireEvent.click(
        within(dialog).getByRole('button', { name: 'Approve identity & update roles' }),
      ),
    );
    expect(p.notify).toHaveBeenCalledWith(
      '1 identity approved. Discord organization roles are updating in the background.',
      false,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(polls).toBe(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(polls).toBe(2);
    expect(
      screen.getByText('1 identity approved. Discord organization roles updated.'),
    ).toBeTruthy();
    expect(p.notify).toHaveBeenCalledWith(
      '1 identity approved. Discord organization roles updated.',
      false,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(polls).toBe(2);
    expect(calls(p.api, '/api/identity-review/apply')).toHaveLength(1);
  });

  it('reports a failed queued role job while preserving the already-approved identity', async () => {
    const value = directory();
    const queued: IdentityReviewApplyResult = {
      ...saved,
      roles: { status: 'queued', task_id: 'synthetic-failed-role-job', updated: 0, failed: 0 },
    };
    const p = page(value, async <T,>(path: string) => {
      if (path === '/api/identity-review/apply') return queued as T;
      if (path === '/api/identity-review/roles/synthetic-failed-role-job')
        return {
          ...queued.roles,
          status: 'failed',
          failed: 1,
          message: 'Check organization role permissions.',
        } as T;
      return value as T;
    });
    const dialog = await openFirst();
    vi.useFakeTimers();
    await act(async () =>
      fireEvent.click(
        within(dialog).getByRole('button', { name: 'Approve identity & update roles' }),
      ),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(screen.getByText('Check organization role permissions.')).toBeTruthy();
    expect(p.notify).toHaveBeenLastCalledWith(
      expect.stringContaining('1 identity approved. Discord role updates need attention.'),
      true,
    );
    expect(calls(p.api, '/api/identity-review/apply')).toHaveLength(1);
  });

  it('aborts queued-role polling on navigation, ignores a late response, and never retries a mutation', async () => {
    const value = directory();
    const queued: IdentityReviewApplyResult = {
      ...saved,
      roles: { status: 'queued', task_id: 'synthetic-late-role-job', updated: 0, failed: 0 },
    };
    let finish!: (roles: IdentityReviewApplyResult['roles']) => void;
    let signal!: AbortSignal;
    const p = page(value, async <T,>(path: string, options?: ApiOptions) => {
      if (path === '/api/identity-review/apply') return queued as T;
      if (path === '/api/identity-review/roles/synthetic-late-role-job') {
        signal = options!.signal!;
        return new Promise<IdentityReviewApplyResult['roles']>((resolve) => {
          finish = resolve;
        }) as Promise<T>;
      }
      return value as T;
    });
    const dialog = await openFirst();
    vi.useFakeTimers();
    await act(async () =>
      fireEvent.click(
        within(dialog).getByRole('button', { name: 'Approve identity & update roles' }),
      ),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    p.unmount();
    expect(signal.aborted).toBe(true);
    await act(async () => finish({ ...queued.roles, status: 'updated', updated: 1 }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(calls(p.api, '/api/identity-review/roles/synthetic-late-role-job')).toHaveLength(1);
    expect(calls(p.api, '/api/identity-review/apply')).toHaveLength(1);
    expect(p.notify).not.toHaveBeenCalledWith(
      '1 identity approved. Discord organization roles updated.',
      false,
    );
  });

  it('bounds queued-role monitoring at five minutes while leaving the durable job running', async () => {
    const value = directory();
    const queued: IdentityReviewApplyResult = {
      ...saved,
      roles: { status: 'queued', task_id: 'synthetic-long-role-job', updated: 0, failed: 0 },
    };
    let signal!: AbortSignal;
    const p = page(value, async <T,>(path: string, options?: ApiOptions) => {
      if (path === '/api/identity-review/apply') return queued as T;
      if (path === '/api/identity-review/roles/synthetic-long-role-job') {
        signal = options!.signal!;
        return new Promise<T>(() => {});
      }
      return value as T;
    });
    const dialog = await openFirst();
    vi.useFakeTimers();
    await act(async () =>
      fireEvent.click(
        within(dialog).getByRole('button', { name: 'Approve identity & update roles' }),
      ),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5 * 60_000);
    });
    expect(signal.aborted).toBe(true);
    expect(
      screen.getByText(
        'Role updates continue on the server. Refresh the directory later to check their status.',
      ),
    ).toBeTruthy();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5 * 60_000);
    });
    expect(calls(p.api, '/api/identity-review/roles/synthetic-long-role-job')).toHaveLength(1);
    expect(calls(p.api, '/api/identity-review/apply')).toHaveLength(1);
  });

  it('backs off failed progress reads without exposing raw errors or relabeling the saved job as failed', async () => {
    const value = directory();
    const queued: IdentityReviewApplyResult = {
      ...saved,
      roles: { status: 'queued', task_id: 'synthetic-offline-role-job', updated: 0, failed: 0 },
    };
    const p = page(value, async <T,>(path: string) => {
      if (path === '/api/identity-review/apply') return queued as T;
      if (path === '/api/identity-review/roles/synthetic-offline-role-job')
        throw new Error('PRIVATE_ROLE_RESPONSE');
      return value as T;
    });
    const dialog = await openFirst();
    vi.useFakeTimers();
    await act(async () =>
      fireEvent.click(
        within(dialog).getByRole('button', { name: 'Approve identity & update roles' }),
      ),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_500);
    });
    expect(calls(p.api, '/api/identity-review/roles/synthetic-offline-role-job')).toHaveLength(3);
    expect(
      screen.getByText(
        'Role progress could not be refreshed. The saved job continues on the server; refresh later to check it.',
      ),
    ).toBeTruthy();
    expect(document.body.textContent).not.toContain('PRIVATE_ROLE_RESPONSE');
    expect(p.notify).toHaveBeenLastCalledWith(
      'Discord role progress could not be refreshed. The saved job will continue in the background.',
      true,
    );
    expect(calls(p.api, '/api/identity-review/apply')).toHaveLength(1);
  });
});
