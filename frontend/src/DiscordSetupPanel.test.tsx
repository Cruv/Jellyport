// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { DiscordSetupPanel } from './DiscordSetupPanel';
import type { Api, Settings } from './types';

afterEach(() => cleanup());
const guild = '111111';
const saved = '222222';
const opts = {
  application_id: '999999',
  guilds: [{ id: guild, name: 'Harbor' }],
  roles: [],
  channels: [],
  bots: [],
};
const settings = {
  discord_enabled: false,
  discord_guild_id: '',
  discord_bot_token_set: false,
  discord_admin_role_id: '',
  discord_member_role_id: '',
  discord_application_id: '',
  discord_subscription_bot_id: '',
  discord_subscription_channel_id: '',
} as Settings;
const mount = (api: Api, base = settings) =>
  render(<DiscordSetupPanel api={api} settings={base} onSaved={vi.fn()} />);
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const token = (value: string) =>
  fireEvent.change(screen.getByLabelText('Bot token'), { target: { value } });
const choose = () =>
  fireEvent.change(screen.getByLabelText('Discord server'), { target: { value: guild } });
it('keeps discovery results for the exact unsaved token and ignores a delayed response after a change', async () => {
  let resolve!: (value: typeof opts) => void;
  const pending = new Promise<typeof opts>((done) => (resolve = done));
  const api = vi
    .fn()
    .mockReturnValueOnce(pending)
    .mockResolvedValue({ ...opts, application_id: '100000', guilds: [] });
  mount(api);
  token('synthetic-one');
  click('Find Discord servers');
  token('synthetic-two');
  click('Find Discord servers');
  await screen.findByText(/Invite the bot to a server/);
  await act(async () => resolve(opts));
  expect(screen.queryByText('Harbor')).toBeNull();
  expect(
    screen.getByRole('link', { name: 'Invite bot to your server' }).getAttribute('href'),
  ).toContain('client_id=100000');
  expect(api.mock.calls[0]![1].signal.aborted).toBe(true);
  expect(api.mock.calls.every(([path]) => path === '/api/discord/setup')).toBe(true);
});
it('rejects malformed application identity and keeps provider errors private', async () => {
  const api = vi
    .fn()
    .mockResolvedValueOnce({ ...opts, application_id: 'not-numeric' })
    .mockRejectedValueOnce(new Error('upstream synthetic-secret'));
  mount(api);
  token('synthetic-secret');
  for (const run of [1, 2]) {
    click('Find Discord servers');
    expect((await screen.findByRole('alert')).textContent).not.toContain('synthetic-secret');
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.queryByText('Harbor')).toBeNull();
    expect(api).toHaveBeenCalledTimes(run);
  }
});
it('recovers a missing saved server without substituting a guild or unlocking a stale role', async () => {
  const api = vi
    .fn()
    .mockRejectedValueOnce(new Error('gone'))
    .mockResolvedValueOnce(opts)
    .mockResolvedValueOnce({ ...opts, guild_id: guild, roles: [{ id: '123400', name: 'Crew' }] });
  mount(api, {
    ...settings,
    discord_bot_token_set: true,
    discord_guild_id: saved,
    discord_member_role_id: '765432',
  });
  click('Find Discord servers');
  await screen.findByRole('option', { name: 'Harbor' });
  expect(api.mock.calls.map(([, options]) => options.body)).toEqual([{ guild_id: saved }, {}]);
  expect(screen.getByLabelText('Discord server')).toHaveProperty('value', saved);
  expect(screen.getByRole('button', { name: 'Connect Discord' })).toHaveProperty('disabled', true);
  choose();
  await screen.findAllByRole('option', { name: 'Crew' });
  expect(screen.getByLabelText('Active membership role')).toHaveProperty('value', '');
});
it('retains selected roles on a failed save and submits only changes against the original field revisions', async () => {
  const api = vi
    .fn()
    .mockResolvedValueOnce(opts)
    .mockResolvedValueOnce({ ...opts, guild_id: guild })
    .mockResolvedValueOnce({ affected: [] })
    .mockRejectedValueOnce(new Error('synthetic-private'));
  mount(api, { ...settings, field_revisions: { discord_guild_id: 'g', discord_bot_token: 't' } });
  token('synthetic-token');
  click('Find Discord servers');
  await screen.findByRole('option', { name: 'Harbor' });
  choose();
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Connect Discord' })).toHaveProperty(
      'disabled',
      false,
    ),
  );
  click('Connect Discord');
  expect((await screen.findByRole('alert')).textContent).not.toContain('synthetic-private');
  expect(screen.getByLabelText('Discord server')).toHaveProperty('value', guild);
  expect(api.mock.calls.at(-1)![1].body.expected_revisions).toEqual({
    discord_guild_id: 'g',
    discord_bot_token: 't',
    discord_enabled: '0',
    discord_application_id: '0',
  });
});
it('lets the operator select differently named MEE6 roles before the first save', async () => {
  const api = vi
    .fn()
    .mockResolvedValueOnce(opts)
    .mockResolvedValueOnce({
      ...opts,
      guild_id: guild,
      roles: [
        { id: '301001', name: 'Crew' },
        { id: '301002', name: 'Terms' },
        { id: '301003', name: 'Paid' },
      ],
    })
    .mockResolvedValueOnce({ affected: [] })
    .mockResolvedValueOnce({});
  mount(api, { ...settings, jellyfin_public_url: 'https://watch.example.invalid' });
  token('synthetic-token');
  click('Find Discord servers');
  await screen.findByRole('option', { name: 'Harbor' });
  choose();
  await screen.findAllByRole('option', { name: 'Crew' });
  for (const [name, value] of [
    ['Verified Crewmember', '301001'],
    ['Blackbeard ToS', '301002'],
    ['Sloop · 1 account', '301003'],
  ] as const) {
    fireEvent.change(screen.getByLabelText(name), { target: { value } });
  }
  fireEvent.click(screen.getByLabelText('Create Jellyfin accounts and DM login details'));
  click('Connect Discord');
  await waitFor(() => expect(api).toHaveBeenCalledTimes(4));
  expect(api.mock.calls[2]![1].body).toMatchObject({ new_subscriber_source: 'mee6_roles' });
  expect(api.mock.calls[3]![1].body.changes.onboarding_roles).toEqual({
    guild_id: guild,
    verified_role_id: '301001',
    tos_role_id: '301002',
    tiers: [{ tier_id: 'sloop', role_id: '301003' }],
  });
});
