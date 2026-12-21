// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import FirstMigrationSetup from './FirstMigrationSetup';
import { ApiResponseError, type Api, type ApiOptions, type Settings } from './types';

const mapping = { source: '/kept', target: '/saved' };
const movie = { source: '/movies', target: '/films' };
const series = { source: '/series', target: '/episodes' };
const settings = {
  jellyfin_url: 'http://jellyfin.example.invalid',
  jellyfin_api_key_set: true,
  emby_url: 'http://emby.example.invalid',
  emby_api_key_set: true,
  template_user_id: '',
  path_mappings: [mapping],
  field_revisions: {
    emby_api_key: 'key',
    emby_url: 'url',
    template_user_id: 'template',
    path_mappings: 'paths',
  },
} satisfies Partial<Settings>;
const users = {
  emby: [],
  jellyfin: [
    { Id: 'template-1', Name: 'Template', Policy: { IsAdministrator: false, IsDisabled: false } },
    { Id: 'blocked-1', Name: 'Disabled', Policy: { IsAdministrator: false, IsDisabled: true } },
    {
      Id: 'blocked-2',
      Name: 'Administrator',
      Policy: { IsAdministrator: true, IsDisabled: false },
    },
    { Id: 'unknown', Name: 'Missing policy' },
  ],
};
const compare = '/api/setup/path-mappings';
function fixture(saved: Partial<Settings> = settings) {
  const put = vi.fn().mockResolvedValue(settings);
  const paths = vi.fn().mockResolvedValue({ proposals: [mapping, movie, series] });
  const roster = vi.fn().mockResolvedValue(users);
  const api = vi.fn(async (path: string, options?: ApiOptions) => {
    if (path === '/api/settings') return options?.method === 'PUT' ? put(options.body) : saved;
    if (path === '/api/users') return roster();
    if (path === compare) return paths();
    throw new Error('Unexpected request');
  }) as Api;
  const migrate = vi.fn();
  const rendered = render(<FirstMigrationSetup api={api} dismiss={vi.fn()} migrate={migrate} />);
  return { put, paths, roster, migrate, ...rendered };
}
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const chooseTemplate = () =>
  fireEvent.change(screen.getByLabelText('Jellyfin template user'), {
    target: { value: 'template-1' },
  });
afterEach(cleanup);

it('compares only connected servers, keeps existing paths, and saves only chosen pairs and a safe template', async () => {
  const { put, paths, migrate } = fixture({ ...settings, emby_url: '', emby_api_key_set: false });
  const key = await screen.findByLabelText('Emby API key');
  const proceed = screen.getByRole('button', { name: 'Continue to migration' });
  expect(proceed).toHaveProperty('disabled', true);
  expect(paths).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('Emby server URL'), {
    target: { value: settings.emby_url },
  });
  fireEvent.change(key, { target: { value: 'synthetic-key' } });
  click('Connect Emby');
  expect(key).toHaveProperty('value', '');
  await screen.findByRole('option', { name: 'Template' });
  expect(
    screen.queryByRole('option', { name: /Disabled|Administrator|Missing policy/ }),
  ).toBeNull();
  expect(paths).toHaveBeenCalledOnce();
  expect(screen.getAllByRole('checkbox')).toHaveLength(2);
  const movies = screen.getByRole('checkbox', { name: '/movies → /films' });
  expect(movies).toHaveProperty('checked', false);
  fireEvent.click(movies);
  chooseTemplate();
  click('Continue to migration');
  await waitFor(() => expect(migrate).toHaveBeenCalledOnce());
  expect(put.mock.calls.map((call) => call[0])).toEqual([
    {
      changes: { emby_url: settings.emby_url, emby_api_key: 'synthetic-key' },
      expected_revisions: { emby_url: 'url', emby_api_key: 'key' },
    },
    {
      changes: { template_user_id: 'template-1', path_mappings: [mapping, movie] },
      expected_revisions: { template_user_id: 'template', path_mappings: 'paths' },
    },
  ]);
});

it('retains selected paths and the template after a stale save until explicit reload', async () => {
  const { put, migrate, paths } = fixture();
  put.mockRejectedValueOnce(new ApiResponseError('A newer save changed these paths.', 409, {}));
  const check = await screen.findByRole('checkbox', { name: '/series → /episodes' });
  fireEvent.click(check);
  chooseTemplate();
  click('Continue to migration');
  await screen.findByText(/newer save changed/);
  expect(migrate).not.toHaveBeenCalled();
  expect(check).toHaveProperty('checked', true);
  expect(screen.getByLabelText('Jellyfin template user')).toHaveProperty('value', 'template-1');
  expect(put).toHaveBeenCalledOnce();
  // Observe the committed UI when the second request starts, before its response can
  // replace a stale checkbox. Waiting for the final state alone misses this render.
  let staleOptions: (HTMLElement | null)[] = [];
  paths.mockImplementationOnce(async () => {
    staleOptions = [
      screen.queryByRole('checkbox', { name: '/series → /episodes' }),
      screen.queryByRole('option', { name: 'Template' }),
    ];
    return { proposals: [series] };
  });
  click('Reload setup');
  await waitFor(() => expect(paths).toHaveBeenCalledTimes(2));
  expect(staleOptions).toEqual([null, null]);
  expect(screen.getByLabelText('Jellyfin template user')).toHaveProperty('value', '');
  expect(await screen.findByRole('checkbox', { name: '/series → /episodes' })).toHaveProperty(
    'checked',
    false,
  );
});

it('retries a failed roster in place and permits migration if an optional path comparison fails', async () => {
  const { roster, paths, migrate, put } = fixture({ ...settings, template_user_id: 'template-1' });
  roster.mockResolvedValueOnce({ ...users, errors: { jellyfin: 'Unavailable' } });
  paths.mockRejectedValueOnce(new Error('Synthetic network error'));
  await screen.findByText(/Could not load Jellyfin users/);
  expect(screen.getByRole('button', { name: 'Continue to migration' })).toHaveProperty(
    'disabled',
    true,
  );
  click('Refresh users');
  await screen.findByRole('option', { name: 'Template' });
  expect(screen.getByRole('button', { name: 'Retry comparison' })).toBeTruthy();
  click('Continue to migration');
  await waitFor(() => expect(migrate).toHaveBeenCalledOnce());
  expect(put).not.toHaveBeenCalled();
  expect(paths).toHaveBeenCalledOnce();
});

it('clears rejected and abandoned keys, including from an unmounted field', async () => {
  const { put, unmount, paths } = fixture({ ...settings, emby_api_key_set: false });
  put.mockRejectedValueOnce(new Error('Server might mention the synthetic-key'));
  const key = await screen.findByLabelText('Emby API key');
  fireEvent.change(key, { target: { value: 'synthetic-key' } });
  click('Connect Emby');
  await screen.findByText(/Could not confirm the save/);
  expect(key).toHaveProperty('value', '');
  expect(document.body.textContent).not.toContain('synthetic-key');
  expect(put).toHaveBeenCalledWith({
    changes: { emby_url: settings.emby_url, emby_api_key: 'synthetic-key' },
    expected_revisions: { emby_url: 'url', emby_api_key: 'key' },
  });
  fireEvent.change(key, { target: { value: 'another-key' } });
  unmount();
  expect(key).toHaveProperty('value', '');
  expect(paths).not.toHaveBeenCalled();
  expect(localStorage.length).toBe(0);
  expect(sessionStorage.length).toBe(0);
});
