// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { RoleApprovals } from './RoleApprovals';

afterEach(cleanup);

it('names the affected slots before one approval of correlated tier reductions', async () => {
  const empty = { revision: 'current', members: [] };
  const api = vi
    .fn()
    .mockResolvedValueOnce({
      welcome: empty,
      disable: {
        revision: 'reduction',
        members: [
          { username: 'crew', excluded: ['Jellyfin crew_2', 'Emby crew_2'] },
          { username: 'mate', excluded: ['Jellyfin mate_3'] },
        ],
      },
    })
    .mockResolvedValueOnce({ welcome: empty, disable: empty });
  render(<RoleApprovals api={api} notify={vi.fn()} refresh={vi.fn()} />);
  await screen.findByText(/@crew .*Jellyfin crew_2.*Emby crew_2.*@mate .*Jellyfin mate_3/);
  fireEvent.click(screen.getByRole('button', { name: 'Approve access changes' }));
  await waitFor(() =>
    expect(api).toHaveBeenLastCalledWith('/api/discord/role-review', {
      method: 'POST',
      body: { action: 'disable', revision: 'reduction' },
    }),
  );
});
