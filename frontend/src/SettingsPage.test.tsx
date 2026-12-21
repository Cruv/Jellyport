// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useLayoutEffect, type ReactNode } from 'react';
import SettingsPage from './SettingsPage';
import { LocalWorkspaceRoute } from './routing';
import { WorkspaceDraftProvider } from './workspace-drafts';
import { DEFAULT_CREDENTIAL_MESSAGE_TEMPLATE } from '../../server/credential-message';
import type { Api, ApiOptions, Settings } from './types';

vi.mock('./SourceSnapshotsPanel', () => ({
  default: () => (
    <form aria-label="Backup import schedule">
      <button type="submit">Save import schedule</button>
    </form>
  ),
}));
vi.mock('./DestinationCatalogPanel', () => ({
  default: () => <button type="button">Import Jellyfin backup</button>,
}));
vi.mock('./AdminAlertsPanel', () => ({ default: () => null }));

const oldSettings: Settings = {
  emby_url: '',
  emby_api_key_set: false,
  jellyfin_url: 'https://jellyfin.example.test',
  jellyfin_api_key_set: true,
  jellyfin_auth_managed: false,
  jellyfin_public_url: 'https://real-public.example.test',
  template_user_id: '',
  path_mappings: [],
  discord_enabled: false,
  discord_bot_token_set: false,
  discord_guild_id: '',
  discord_admin_role_id: '',
  discord_member_role_id: '',
  discord_application_id: '',
  discord_subscription_channel_id: '',
  discord_subscription_bot_id: '',
  discord_message_events: false,
  discord_role_events: false,
  auto_provision: false,
  auto_disable: false,
  disable_on_cancel: false,
  bot_invite_url: '',
};

function EditOnCommit({ children, edit }: { children: ReactNode; edit: () => void }) {
  useLayoutEffect(() => {
    edit();
  }, [edit]);
  return children;
}

function page(
  settings: Settings = oldSettings,
  respond?: Api,
  editOnCommit?: () => void,
  workspace = false,
) {
  const requests: { path: string; options?: ApiOptions }[] = [];
  const api = vi.fn(async (path: string, options?: ApiOptions) => {
    requests.push({ path, options });
    if (path === '/api/account-roles') return { roles: [] };
    if (path === '/api/jobs/retention' && options?.method !== 'PUT')
      return {
        retention_days: 0,
        interval_seconds: 60,
        batch_limit: 100,
        last_run_at: null,
        last_removed: 0,
        last_kept: 0,
        error: null,
      };
    if (respond) return respond(path, options);
    if (path === '/api/settings' && options?.method === 'PUT') return {};
    throw new Error(`Unexpected request: ${path}`);
  }) as Api;
  const notify = vi.fn();
  const refresh = vi.fn(async () => {});
  const props = { settings, users: { emby: [], jellyfin: [] }, demo: false, api, notify, refresh };
  const node = <SettingsPage {...props} />;
  const content = editOnCommit ? <EditOnCommit edit={editOnCommit}>{node}</EditOnCommit> : node;
  const result = render(
    workspace ? <WorkspaceDraftProvider>{content}</WorkspaceDraftProvider> : content,
  );
  return { ...result, requests, notify, refresh, props };
}

function submit() {
  fireEvent.submit(screen.getByRole('button', { name: 'Save settings' }).closest('form')!);
}

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', window.location.pathname);
});

function settingsTab(name: string) {
  fireEvent.click(
    within(screen.getByRole('tablist', { name: 'Settings sections' })).getByRole('tab', { name }),
  );
}
function passwordPage(...args: Parameters<typeof page>) {
  const result = page(...args);
  settingsTab('Account defaults');
  fireEvent.click(screen.getByRole('tab', { name: 'Passwords & messages' }));
  fireEvent.click(screen.getByText('Preview new account message'));
  return result;
}

describe('MEE6 paid roles', () => {
  const settings: Settings = {
    ...oldSettings,
    discord_enabled: true,
    discord_bot_token_set: true,
    discord_guild_id: '400001',
    discord_admin_role_id: '400002',
    field_revisions: {
      new_subscriber_source: 'source-1',
      auto_provision: 'provision-1',
      auto_create_new_subscribers: 'creation-1',
      onboarding_roles: 'roles-1',
    },
  };
  const rolePath = '/api/discord/onboarding-roles';
  const available = {
    guild_id: settings.discord_guild_id,
    roles: [
      { id: '400002', name: 'Administrator' },
      { id: '400003', name: 'Crew' },
      { id: '400004', name: 'Terms accepted' },
      { id: '400005', name: 'Paid' },
      { id: '400006', name: 'Paid' },
    ],
  };
  const active: Settings = {
    ...settings,
    new_subscriber_source: 'mee6_roles',
    auto_provision: true,
    auto_create_new_subscribers: true,
    onboarding_roles: {
      guild_id: settings.discord_guild_id,
      verified_role_id: '400003',
      tos_role_id: '400004',
      tiers: [{ tier_id: 'brigantine', role_id: '400006' }],
    },
  };
  const enable = () =>
    screen.getByRole('checkbox', { name: 'Create Jellyfin accounts and DM login details' });
  const openRules = () => window.history.replaceState(null, '', '#/settings/discord/connection');
  const choose = (label: string, role: string) => {
    const picker = screen.getByRole('combobox', { name: label });
    const option = within(picker).getByRole('option', { name: role }) as HTMLOptionElement;
    fireEvent.change(picker, { target: { value: option.value } });
  };

  it('keeps MEE6 draft enrollment separate from Stripe settings and cancels stale role requests', async () => {
    openRules();
    const p = page(
      { ...settings, new_subscriber_source: 'stripe' },
      vi.fn(async (path) => {
        if (path === rolePath) return new Promise(() => {});
        return {};
      }) as Api,
    );
    choose('Subscription authority', 'MEE6 paid roles');
    fireEvent.click(enable());
    expect(p.requests.find(({ path }) => path === rolePath)?.options?.signal?.aborted).toBe(false);
    choose('Subscription authority', 'Stripe billing');
    settingsTab('Automation');
    fireEvent.click(screen.getByRole('tab', { name: 'Automation rules' }));
    expect(p.requests.find(({ path }) => path === rolePath)?.options?.signal?.aborted).toBe(true);
    expect(
      screen.getByRole('checkbox', { name: 'Automatically provision subscribed members' }),
    ).toHaveProperty('checked', false);
    fireEvent.click(
      screen.getByRole('checkbox', { name: 'Create Jellyfin accounts for new subscribers' }),
    );
    submit();
    await waitFor(() => expect(p.refresh).toHaveBeenCalledOnce());
    expect(p.requests.find(({ path }) => path === '/api/settings')?.options?.body).toEqual({
      changes: { auto_create_new_subscribers: true },
      expected_revisions: { auto_create_new_subscribers: 'creation-1' },
    });
  });

  it('chooses roles by name and saves exact IDs for only the selected tier in one enable', async () => {
    openRules();
    let failed = false;
    const p = page(
      settings,
      vi.fn(async (path) => {
        if (path === rolePath) return available;
        if (path === '/api/discord/authority/review') return { affected: [] };
        if (path === '/api/settings' && !failed) {
          failed = true;
          throw new Error('Save failed');
        }
        return {};
      }) as Api,
    );
    expect(p.requests.some(({ path }) => path === rolePath)).toBe(false);
    choose('Subscription authority', 'MEE6 paid roles');
    const verified = await screen.findByRole('combobox', { name: 'Verified Crewmember' });
    expect(within(verified).queryByRole('option', { name: 'Administrator' })).toBeNull();
    expect(screen.queryByRole('textbox', { name: /ID/ })).toBeNull();
    expect(enable()).toHaveProperty('checked', false);
    choose('Verified Crewmember', 'Crew');
    expect(
      within(screen.getByLabelText('Blackbeard ToS')).getByRole('option', { name: 'Crew' }),
    ).toHaveProperty('disabled', true);
    choose('Blackbeard ToS', 'Terms accepted');
    choose('Brigantine · 2 accounts', 'Paid · 400006');
    fireEvent.click(enable());
    submit();
    await waitFor(() => expect(p.notify).toHaveBeenCalledWith('Save failed', true));
    expect(p.requests.filter(({ path }) => path === rolePath)).toHaveLength(1);
    settingsTab('Servers');
    settingsTab('Discord');
    expect(await screen.findByLabelText('Brigantine · 2 accounts')).toHaveProperty(
      'value',
      '400006',
    );
    expect(enable()).toHaveProperty('checked', true);
    submit();
    await waitFor(() => expect(p.refresh).toHaveBeenCalledOnce());
    expect(
      p.requests.find(({ path }) => path === '/api/discord/authority/review')?.options?.body,
    ).toEqual({ new_subscriber_source: 'mee6_roles' });
    const body = {
      changes: {
        new_subscriber_source: 'mee6_roles',
        auto_create_new_subscribers: true,
        auto_provision: true,
        onboarding_roles: active.onboarding_roles,
      },
      expected_revisions: settings.field_revisions,
    };
    expect(
      p.requests.filter(({ path }) => path === '/api/settings').map(({ options }) => options?.body),
    ).toEqual([body, body]);
  });

  it('rejects a role list from another guild and leaves missing IDs unavailable until explicitly replaced', async () => {
    openRules();
    let tries = 0;
    const p = page(
      active,
      vi.fn(async (path) => {
        if (path !== rolePath) return {};
        if (++tries === 1) throw new Error('Offline');
        if (tries === 2) return { ...available, guild_id: 'other' };
        return { ...available, roles: available.roles.filter((role) => role.id !== '400006') };
      }) as Api,
    );
    await screen.findByText('Could not load Discord roles.');
    fireEvent.click(screen.getByRole('button', { name: 'Refresh roles' }));
    await screen.findByText(/The connected Discord server changed/);
    expect(screen.queryByLabelText('Verified Crewmember')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh roles' }));
    const paid = await screen.findByLabelText('Brigantine · 2 accounts');
    expect(paid).toHaveProperty('value', '400006');
    expect(within(paid).getByRole('option', { name: 'Saved role unavailable' })).toHaveProperty(
      'disabled',
      true,
    );
    choose('Brigantine · 2 accounts', 'Paid');
    submit();
    await waitFor(() => expect(p.refresh).toHaveBeenCalledOnce());
    expect(p.requests.find(({ path }) => path === '/api/settings')?.options?.body).toEqual({
      changes: {
        onboarding_roles: {
          ...active.onboarding_roles,
          tiers: [{ tier_id: 'brigantine', role_id: '400005' }],
        },
      },
      expected_revisions: { onboarding_roles: 'roles-1' },
    });
  });

  it('preserves existing role assignments and independent flags on unrelated saves without calling Discord', async () => {
    const p = page({ ...active, auto_create_new_subscribers: false });
    const emby_url = 'https://media.example.test';
    fireEvent.change(document.getElementById('setting-emby_url')!, { target: { value: emby_url } });
    submit();
    await waitFor(() => expect(p.refresh).toHaveBeenCalledOnce());
    expect(p.requests.some(({ path }) => path === rolePath)).toBe(false);
    expect(p.requests.find(({ path }) => path === '/api/settings')?.options?.body).toEqual({
      changes: { emby_url },
      expected_revisions: { emby_url: '0' },
    });
  });

  it('requires an explicit pause to clear roles while delivery is enabled', async () => {
    const p = page(active, vi.fn(async (path) => (path === rolePath ? available : {})) as Api);
    expect(p.requests.some(({ path }) => path === rolePath)).toBe(false);
    settingsTab('Discord');
    await screen.findByLabelText('Verified Crewmember');
    fireEvent.click(screen.getByRole('button', { name: 'Clear role choices' }));
    submit();
    expect(p.notify).toHaveBeenCalledWith(
      expect.stringMatching(/at least one paid tier role/),
      true,
    );
    expect(p.requests.some(({ path }) => path === '/api/settings')).toBe(false);
    fireEvent.click(enable());
    submit();
    await waitFor(() => expect(p.refresh).toHaveBeenCalledOnce());
    expect(p.requests.find(({ path }) => path === '/api/settings')?.options?.body).toEqual({
      changes: {
        onboarding_roles: null,
        auto_create_new_subscribers: false,
        auto_provision: false,
      },
      expected_revisions: {
        onboarding_roles: 'roles-1',
        auto_create_new_subscribers: 'creation-1',
        auto_provision: 'provision-1',
      },
    });
  });
});

describe('Settings layout and navigation', () => {
  it.each([false, true])(
    'reconciles current saved settings on remount before a first edit while retaining dirty drafts=%s',
    async (wasDirty) => {
      window.history.replaceState(null, '', '#/settings/media/jellyfin');
      const initial: Settings = {
        ...oldSettings,
        emby_url: 'https://saved-source-a.example.test',
        default_role_id: 'saved-role-a',
        template_user_id: 'saved-template-a',
        password_length: 12,
        password_exclude_ambiguous: true,
        credential_message_template: 'Saved A {username} {password} {server_url}',
        path_mappings: [{ source: '/source/a', target: '/media/a' }],
        membership_tiers: [{ id: 'a', name: 'A', plan_name: 'Plan A', account_limit: 1 }],
      };
      const current: Settings = {
        ...initial,
        emby_url: 'https://current-source-c.example.test',
        discord_enabled: true,
        default_role_id: 'current-role-c',
        template_user_id: 'current-template-c',
        password_length: 16,
        password_exclude_ambiguous: false,
        credential_message_template: 'Current C {username} {password} {server_url}',
        path_mappings: [{ source: '/source/c', target: '/media/c' }],
        membership_tiers: [{ id: 'c', name: 'C', plan_name: 'Plan C', account_limit: 3 }],
      };
      const p = page(initial, undefined, undefined, true);
      const oldSource = document.getElementById('setting-emby_url')!;
      if (wasDirty) {
        fireEvent.change(oldSource, { target: { value: 'https://dirty-source-d.example.test' } });
        fireEvent.change(screen.getByLabelText('Generated password length'), {
          target: { value: '20' },
        });
      }
      p.rerender(<WorkspaceDraftProvider>{null}</WorkspaceDraftProvider>);
      expect(oldSource.isConnected).toBe(false);
      p.rerender(
        <WorkspaceDraftProvider>
          <EditOnCommit
            edit={() =>
              fireEvent.change(document.getElementById('setting-jellyfin_public_url')!, {
                target: { value: 'https://new-public-b.example.test' },
              })
            }
          >
            <SettingsPage {...p.props} settings={current} />
          </EditOnCommit>
        </WorkspaceDraftProvider>,
      );
      const expected = wasDirty ? initial : current;
      const beforeSave = {
        source: (document.getElementById('setting-emby_url') as HTMLInputElement).value,
        discord: (document.getElementById('setting-discord_enabled') as HTMLInputElement).checked,
        role: (screen.getByLabelText('Default account role') as HTMLSelectElement).value,
      };
      expect(document.getElementById('setting-jellyfin_public_url')).toHaveProperty(
        'value',
        'https://new-public-b.example.test',
      );
      expect(screen.getByText('Unsaved changes · save all settings together.')).toBeTruthy();
      expect(p.requests.filter((request) => request.options?.method)).toEqual([]);
      submit();
      await waitFor(() => expect(p.refresh).toHaveBeenCalledOnce());
      expect(
        p.requests.find((request) => request.options?.method === 'PUT')?.options?.body,
      ).toMatchObject({
        emby_url: wasDirty ? 'https://dirty-source-d.example.test' : current.emby_url,
        jellyfin_public_url: 'https://new-public-b.example.test',
        discord_enabled: expected.discord_enabled,
        default_role_id: expected.default_role_id,
        template_user_id: expected.template_user_id,
        password_length: wasDirty ? 20 : current.password_length,
        password_exclude_ambiguous: expected.password_exclude_ambiguous,
        credential_message_template: expected.credential_message_template,
        path_mappings: expected.path_mappings,
        membership_tiers: expected.membership_tiers,
      });
      expect(beforeSave).toEqual({
        source: wasDirty ? 'https://dirty-source-d.example.test' : current.emby_url,
        discord: expected.discord_enabled,
        role: expected.default_role_id,
      });
    },
  );

  it.each([
    {
      name: 'server URL field',
      route: '#/settings/media/jellyfin',
      id: 'setting-jellyfin_public_url',
      value: 'https://synthetic-first-edit.example.test',
      settings: oldSettings,
      saved: { jellyfin_public_url: 'https://synthetic-first-edit.example.test' },
    },
    {
      name: 'Discord toggle',
      route: '#/settings/discord/connection',
      id: 'setting-discord_enabled',
      value: true,
      settings: oldSettings,
      saved: { discord_enabled: true },
    },
    {
      name: 'cleared saved default role',
      route: '#/settings/accounts/permissions',
      id: 'setting-default_role_id',
      value: '',
      settings: { ...oldSettings, default_role_id: 'saved-role' },
      saved: { default_role_id: '' },
    },
    {
      name: 'cleared saved fallback template',
      route: '#/settings/accounts/permissions',
      id: 'setting-template_user_id',
      value: '',
      settings: { ...oldSettings, template_user_id: 'saved-template' },
      saved: { template_user_id: '' },
    },
    {
      name: 'password length',
      route: '#/settings/accounts/passwords',
      id: 'setting-password_length',
      value: '18',
      settings: oldSettings,
      saved: { password_length: 18 },
    },
    {
      name: 'disabled password ambiguity preference',
      route: '#/settings/accounts/passwords',
      id: 'setting-password_exclude_ambiguous',
      value: false,
      settings: oldSettings,
      saved: { password_exclude_ambiguous: false },
    },
    {
      name: 'credential message',
      route: '#/settings/accounts/passwords',
      id: 'setting-credential_message_template',
      value: 'Welcome {username}\nPassword: {password}\nOpen {server_url}',
      settings: oldSettings,
      saved: {
        credential_message_template: 'Welcome {username}\nPassword: {password}\nOpen {server_url}',
      },
    },
    {
      name: 'replacement source secret',
      route: '#/settings/media/emby',
      id: 'setting-emby_api_key',
      value: 'synthetic-unsaved-first-edit',
      settings: oldSettings,
      saved: { emby_api_key: 'synthetic-unsaved-first-edit' },
    },
  ])('keeps a $name edited before passive synchronization', async (fixture) => {
    window.history.replaceState(null, '', fixture.route);
    const p = page(fixture.settings, undefined, () => {
      const element = document.getElementById(fixture.id)!;
      if (typeof fixture.value === 'boolean') fireEvent.click(element);
      else fireEvent.change(element, { target: { value: fixture.value } });
    });
    const field = document.getElementById(fixture.id)!;
    expect(field.isConnected).toBe(true);
    expect(field).toHaveProperty(
      typeof fixture.value === 'boolean' ? 'checked' : 'value',
      fixture.value,
    );
    expect(screen.getByText('Unsaved changes · save all settings together.')).toBeTruthy();
    expect(p.requests.filter((request) => request.options?.method)).toEqual([]);
    submit();
    await waitFor(() => expect(p.refresh).toHaveBeenCalledOnce());
    expect(
      p.requests.find((request) => request.options?.method === 'PUT')?.options?.body,
    ).toMatchObject(fixture.saved);
  });

  it.each(['add mapping', 'remove mapping', 'reset message'] as const)(
    'retains an explicit %s action before passive synchronization',
    async (action) => {
      window.history.replaceState(
        null,
        '',
        action === 'reset message' ? '#/settings/accounts/passwords' : '#/settings/media/paths',
      );
      const savedMappings = [{ source: '/source/kept', target: '/media/kept' }];
      const p = page(
        {
          ...oldSettings,
          path_mappings: savedMappings,
          credential_message_template: 'Custom {username} {password} {server_url}',
        },
        undefined,
        () =>
          fireEvent.click(
            screen.getByRole('button', {
              name:
                action === 'add mapping'
                  ? 'Add mapping'
                  : action === 'remove mapping'
                    ? 'Remove path mapping'
                    : 'Reset message to default',
            }),
          ),
      );
      let expected: Record<string, unknown>;
      if (action === 'reset message') {
        expect(screen.getByLabelText('New account message')).toHaveProperty(
          'value',
          DEFAULT_CREDENTIAL_MESSAGE_TEMPLATE,
        );
        expected = { credential_message_template: DEFAULT_CREDENTIAL_MESSAGE_TEMPLATE };
      } else if (action === 'remove mapping') {
        expect(screen.queryAllByLabelText('Emby path prefix')).toHaveLength(0);
        expected = { path_mappings: [] };
      } else {
        expect(screen.getAllByLabelText('Emby path prefix')).toHaveLength(2);
        fireEvent.change(screen.getAllByLabelText('Emby path prefix')[1], {
          target: { value: '/source/new' },
        });
        fireEvent.change(screen.getAllByLabelText('Jellyfin path prefix')[1], {
          target: { value: '/media/new' },
        });
        expected = {
          path_mappings: [...savedMappings, { source: '/source/new', target: '/media/new' }],
        };
      }
      expect(screen.getByText('Unsaved changes · save all settings together.')).toBeTruthy();
      expect(p.requests.filter((request) => request.options?.method)).toEqual([]);
      submit();
      await waitFor(() => expect(p.refresh).toHaveBeenCalledOnce());
      expect(
        p.requests.find((request) => request.options?.method === 'PUT')?.options?.body,
      ).toMatchObject(expected);
    },
  );

  it('edits and removes repeated path and tier rows without saving or changing the surviving rows', async () => {
    const p = page({
      ...oldSettings,
      path_mappings: [
        { source: '/discarded', target: '/discarded-target' },
        { source: '/source/movies', target: '/media/movies' },
      ],
      membership_tiers: [
        { id: 'one', name: 'One', plan_name: 'One plan', account_limit: 1 },
        { id: 'two', name: 'Two', plan_name: 'Two plan', account_limit: 2 },
      ],
    });
    fireEvent.click(screen.getByRole('tab', { name: 'Path mapping' }));
    fireEvent.click(screen.getAllByRole('button', { name: 'Remove path mapping' })[0]);
    fireEvent.click(screen.getByRole('button', { name: 'Add mapping' }));
    fireEvent.change(screen.getAllByLabelText('Emby path prefix')[1], {
      target: { value: ' /source/shows ' },
    });
    fireEvent.change(screen.getAllByLabelText('Jellyfin path prefix')[1], {
      target: { value: ' /media/shows ' },
    });
    settingsTab('Automation');
    fireEvent.click(screen.getByRole('button', { name: 'Remove tier One' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add tier' }));
    const newTier = screen.getByRole('group', { name: 'Tier 2' });
    fireEvent.change(within(newTier).getByLabelText('Stable tier ID'), {
      target: { value: 'three' },
    });
    fireEvent.change(within(newTier).getByLabelText('Tier name'), {
      target: { value: ' Three ' },
    });
    fireEvent.change(within(newTier).getByLabelText('Subscription plan name'), {
      target: { value: ' Three plan ' },
    });
    fireEvent.change(within(newTier).getByLabelText('Account allowance'), {
      target: { value: '3' },
    });
    expect(screen.getAllByLabelText('Emby path prefix')[0]).toHaveProperty(
      'value',
      '/source/movies',
    );
    fireEvent.change(screen.getByLabelText('Edit membership tier'), { target: { value: '0' } });
    expect(
      within(screen.getByRole('group', { name: 'Tier 1' })).getByLabelText('Stable tier ID'),
    ).toHaveProperty('value', 'two');
    expect(p.requests.filter((request) => request.options?.method)).toHaveLength(0);

    submit();
    await waitFor(() => expect(p.refresh).toHaveBeenCalledOnce());
    expect(
      p.requests.find((request) => request.options?.method === 'PUT')?.options?.body,
    ).toMatchObject({
      path_mappings: [
        { source: '/source/movies', target: '/media/movies' },
        { source: '/source/shows', target: '/media/shows' },
      ],
      membership_tiers: [
        { id: 'two', name: 'Two', plan_name: 'Two plan', account_limit: 2 },
        { id: 'three', name: 'Three', plan_name: 'Three plan', account_limit: 3 },
      ],
    });
  });

  it('acknowledges failed saved connections without exposing details in the notification', async () => {
    const p = page(
      oldSettings,
      vi.fn(async (path: string) => {
        if (path === '/api/connections/test')
          return {
            connections: {
              emby: { configured: true, connected: false, error: 'Synthetic connection failure.' },
              jellyfin: { configured: true, connected: true },
              discord: { configured: false, connected: false },
            },
          };
        throw new Error(`Unexpected request: ${path}`);
      }) as Api,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Test saved connections' }));
    await waitFor(() =>
      expect(p.notify).toHaveBeenCalledExactlyOnceWith(
        'Connection test finished. Some saved connections need attention.',
        true,
      ),
    );
    expect(p.refresh).not.toHaveBeenCalled();
    expect(p.requests.filter((request) => request.options?.method)).toEqual([
      { path: '/api/connections/test', options: { method: 'POST', body: {} } },
    ]);
  });

  it('tests saved connections without submitting unsaved server details or credentials', async () => {
    const p = page(
      oldSettings,
      vi.fn(async (path: string) => {
        if (path === '/api/connections/test')
          return {
            connections: { emby: { configured: true, connected: true, name: 'Saved source' } },
          };
        if (path === '/api/settings') return {};
        throw new Error(`Unexpected request: ${path}`);
      }) as Api,
    );
    const source = screen.getByRole('region', { name: 'Media servers' });
    const sourceUrl = within(source).getAllByLabelText('Server URL')[0];
    const key = within(source).getAllByLabelText(/API key/)[0];
    fireEvent.change(sourceUrl, { target: { value: 'https://draft.example.test' } });
    fireEvent.change(key, { target: { value: 'synthetic-unsaved-secret' } });
    fireEvent.click(screen.getByRole('button', { name: 'Test saved connections' }));
    await screen.findByText('Saved source');
    expect(p.requests.filter((request) => request.options?.method)).toEqual([
      { path: '/api/connections/test', options: { method: 'POST', body: {} } },
    ]);
    expect(sourceUrl).toHaveProperty('value', 'https://draft.example.test');
    expect(key).toHaveProperty('value', 'synthetic-unsaved-secret');
    expect(p.refresh).not.toHaveBeenCalled();
    expect(p.notify).toHaveBeenCalledExactlyOnceWith(
      'Connection test finished. Saved connections are ready.',
      false,
    );
    submit();
    await waitFor(() => expect(p.refresh).toHaveBeenCalledOnce());
    expect(
      p.requests.find((request) => request.options?.method === 'PUT')?.options?.body,
    ).toMatchObject({
      emby_url: 'https://draft.example.test',
      emby_api_key: 'synthetic-unsaved-secret',
    });
  });

  it('retains edited settings after a rejected save and retries only when requested', async () => {
    let attempts = 0;
    const p = page(
      oldSettings,
      vi.fn(async () => {
        if (++attempts === 1) throw new Error('The source connection could not be verified.');
        return {};
      }) as Api,
    );
    fireEvent.change(screen.getByLabelText('Generated password length'), {
      target: { value: '18' },
    });
    submit();
    await waitFor(() =>
      expect(p.notify).toHaveBeenCalledWith('The source connection could not be verified.', true),
    );
    expect(screen.getByLabelText('Generated password length')).toHaveProperty('value', '18');
    expect(p.refresh).not.toHaveBeenCalled();
    expect(attempts).toBe(1);
    expect(screen.getByRole('button', { name: 'Save settings' })).toHaveProperty('disabled', false);
    submit();
    await waitFor(() => expect(p.refresh).toHaveBeenCalledOnce());
    expect(attempts).toBe(2);
    expect(
      p.requests
        .filter((request) => request.options?.method === 'PUT')
        .map((request) => (request.options?.body as { password_length: number }).password_length),
    ).toEqual([18, 18]);
  });

  it('submits only edited fields with their draft revisions and lets the operator resolve a conflict', async () => {
    let attempts = 0;
    const p = page(
      { ...oldSettings, field_revisions: { password_length: 'first' } },
      vi.fn(async () => {
        if (++attempts === 1)
          throw new Error('Another save changed the same settings.', {
            cause: {
              conflicts: ['password_length'],
              field_revisions: { password_length: 'second' },
            },
          });
        return {};
      }) as Api,
    );
    fireEvent.change(screen.getByLabelText('Generated password length'), {
      target: { value: '18' },
    });
    p.rerender(
      <SettingsPage
        {...p.props}
        settings={{
          ...p.props.settings,
          emby_url: 'https://new-source.example',
          field_revisions: { password_length: 'second', emby_url: 'new-source' },
        }}
      />,
    );
    submit();
    await screen.findByText('Another save changed these settings.');
    expect(screen.getByLabelText('Generated password length')).toHaveProperty('value', '18');
    expect(p.refresh).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Keep my edits' }));
    submit();
    await waitFor(() => expect(p.refresh).toHaveBeenCalledOnce());
    expect(
      p.requests
        .filter(({ options }) => options?.method === 'PUT')
        .map(({ options }) => options?.body),
    ).toEqual(
      ['first', 'second'].map((revision) => ({
        changes: { password_length: 18 },
        expected_revisions: { password_length: revision },
      })),
    );
  });

  it('shows the affected household before submitting a Discord role cutover and keeps the draft on cancel', async () => {
    const settings = {
      ...oldSettings,
      discord_enabled: true,
      discord_bot_token_set: true,
      discord_application_id: '900006',
      discord_guild_id: '200001',
      discord_member_role_id: '200002',
      field_revisions: { discord_member_role_id: 'previous-role' },
    };
    const p = page(
      settings,
      vi.fn(async (path) => {
        if (path === '/api/discord/setup')
          return {
            application_id: '900006',
            guild_id: '200001',
            guilds: [{ id: '200001', name: 'Guild' }],
            roles: [{ id: '200003', name: 'New subscriber role' }],
            channels: [],
            bots: [],
          };
        if (path === '/api/discord/authority/review')
          return {
            current: settings,
            proposed: { ...settings, discord_member_role_id: '200003' },
            affected: [
              {
                discord_user_id: '100001',
                username: 'Household owner',
                slots: 1,
                proposed_slots: 1,
                tier_id: 'sloop',
                customers: 1,
                accounts: [
                  { kind: 'jellyfin', id: 'j-family', username: 'family account', slot: 1 },
                ],
              },
            ],
            review_token: 'reviewed-role-change',
          };
        return {};
      }) as Api,
    );
    settingsTab('Discord');
    fireEvent.click(screen.getByRole('tab', { name: 'Bot connection' }));
    fireEvent.click(screen.getByRole('button', { name: 'Find Discord servers' }));
    await screen.findAllByRole('option', { name: 'New subscriber role' });
    const role = screen.getByLabelText(/Active membership role/);
    fireEvent.change(role, { target: { value: '200003' } });
    submit();
    const review = await screen.findByRole('dialog', { name: 'Review affected households' });
    expect(within(review).getByText(/Jellyfin family account/)).toBeTruthy();
    expect(p.requests.some(({ options }) => options?.method === 'PUT')).toBe(false);
    fireEvent.click(within(review).getByRole('button', { name: 'Keep editing' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Save settings' })).toHaveProperty(
        'disabled',
        false,
      ),
    );
    expect(role).toHaveProperty('value', '200003');
    submit();
    fireEvent.click(await screen.findByRole('button', { name: 'Approve and save settings' }));
    await waitFor(() => expect(p.refresh).toHaveBeenCalledOnce());
    expect(p.requests.find(({ options }) => options?.method === 'PUT')?.options?.body).toEqual({
      changes: { discord_member_role_id: '200003' },
      expected_revisions: { discord_member_role_id: 'previous-role' },
      authority_review_token: 'reviewed-role-change',
    });
  });

  it('shows one focused view and preserves unsaved fields and secrets across every tab', async () => {
    const p = page();
    expect(screen.getByRole('heading', { name: 'Settings', level: 1 })).toBeTruthy();
    expect(screen.getAllByRole('tabpanel')).toHaveLength(2);
    expect(screen.getByRole('heading', { name: 'Emby · source server' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Jellyfin · destination server' })).toBeNull();
    const sourceUrl = screen.getByLabelText('Server URL', { selector: '#setting-emby_url' });
    const key = screen.getByLabelText('API key', { selector: '#setting-emby_api_key' });
    fireEvent.change(sourceUrl, { target: { value: 'https://source.example.test' } });
    fireEvent.change(key, { target: { value: 'synthetic-unsaved-secret' } });
    settingsTab('Account defaults');
    fireEvent.click(screen.getByRole('tab', { name: 'Passwords & messages' }));
    const length = screen.getByLabelText('Generated password length');
    fireEvent.change(length, { target: { value: '18' } });
    expect(screen.queryByRole('heading', { name: 'Emby · source server' })).toBeNull();
    for (const name of ['Discord', 'Automation', 'Saved history', 'Servers']) {
      settingsTab(name);
      expect(screen.getAllByRole('tabpanel')).toHaveLength(2);
    }
    expect(window.location.hash).toBe('#/settings/media/emby');
    expect(sourceUrl.isConnected).toBe(true);
    expect(sourceUrl).toHaveProperty('value', 'https://source.example.test');
    expect(key).toHaveProperty('value', 'synthetic-unsaved-secret');
    expect(length.isConnected).toBe(true);
    expect(length).toHaveProperty('value', '18');
    expect(p.requests.filter((request) => request.options?.method)).toHaveLength(0);
    submit();
    await waitFor(() => expect(p.refresh).toHaveBeenCalledOnce());
    expect(
      p.requests.find((request) => request.options?.method === 'PUT')?.options?.body,
    ).toMatchObject({
      emby_url: 'https://source.example.test',
      emby_api_key: 'synthetic-unsaved-secret',
      password_length: 18,
    });
  });

  it('keeps independent history forms outside settings and displays one backup source at a time', () => {
    page();
    const settingsForm = screen.getByRole('button', { name: 'Save settings' }).closest('form');
    settingsTab('Saved history');
    const schedule = screen.getByRole('form', { name: 'Backup import schedule' });
    expect(settingsForm).toHaveProperty('hidden', true);
    expect(settingsForm?.contains(schedule)).toBe(false);
    expect(screen.getByRole('button', { name: 'Save import schedule' }).closest('form')).toBe(
      schedule,
    );
    expect(screen.queryByRole('button', { name: 'Save settings' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Import Jellyfin backup' })).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'Jellyfin catalog' }));
    expect(screen.getByRole('button', { name: 'Import Jellyfin backup' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Save import schedule' })).toBeNull();
    expect(schedule.isConnected).toBe(true);
    expect(screen.getByText(/Import actions and schedules save independently/)).toBeTruthy();
  });

  it('saves activity retention independently and keeps both retention and server drafts across tabs', async () => {
    const p = page(oldSettings, async <T,>(path: string, options?: ApiOptions) =>
      path === '/api/jobs/retention'
        ? ({
            retention_days: (options?.body as { retention_days: number }).retention_days,
            interval_seconds: 60,
            batch_limit: 100,
            last_run_at: null,
            last_removed: 0,
            last_kept: 0,
            error: null,
          } as T)
        : ({} as T),
    );
    const settingsForm = screen.getByRole('button', { name: 'Save settings' }).closest('form');
    const sourceUrl = screen.getByLabelText('Server URL', { selector: '#setting-emby_url' });
    fireEvent.change(sourceUrl, { target: { value: 'https://draft.example.test' } });
    settingsTab('Activity');
    await screen.findByText('Automatic cleanup off');
    const form = screen.getByRole('form', { name: 'Activity retention' });
    expect(settingsForm).toHaveProperty('hidden', true);
    expect(settingsForm?.contains(form)).toBe(false);
    expect(screen.queryByRole('button', { name: 'Save settings' })).toBeNull();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Enable automatic activity cleanup' }));
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '60' } });
    settingsTab('Servers');
    expect(settingsForm).toHaveProperty('hidden', false);
    expect(sourceUrl).toHaveProperty('value', 'https://draft.example.test');
    settingsTab('Activity');
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Save activity retention' })).toHaveProperty(
        'disabled',
        false,
      ),
    );
    expect(screen.getByRole('spinbutton')).toHaveProperty('value', '60');
    fireEvent.click(screen.getByRole('button', { name: 'Save activity retention' }));
    await waitFor(() => expect(p.notify).toHaveBeenCalledWith('Automatic activity cleanup saved.'));
    expect(p.requests.filter((request) => request.options?.method === 'PUT')).toEqual([
      expect.objectContaining({
        path: '/api/jobs/retention',
        options: expect.objectContaining({ body: { retention_days: 60 } }),
      }),
    ]);
    settingsTab('Servers');
    submit();
    await waitFor(() => expect(p.refresh).toHaveBeenCalledOnce());
    const saved = p.requests.find(
      (request) => request.path === '/api/settings' && request.options?.method === 'PUT',
    );
    expect(saved?.options?.body).toMatchObject({ emby_url: 'https://draft.example.test' });
    expect(saved?.options?.body).not.toHaveProperty('retention_days');
  });

  it.each([
    ['media', 'Servers', 'Emby · source server'],
    ['accounts', 'Account defaults', 'New account permissions'],
    ['discord', 'Discord', 'Discord · optional'],
    ['automation', 'Automation', 'Membership tiers'],
    ['history', 'Saved history', null],
    ['activity', 'Activity', null],
  ])('opens the %s bookmarked tab', (hash, label, heading) => {
    window.history.replaceState(null, '', `#settings-${hash}`);
    page();
    expect(
      within(screen.getByRole('tablist', { name: 'Settings sections' }))
        .getByRole('tab', { name: label })
        .getAttribute('aria-selected'),
    ).toBe('true');
    if (heading) expect(screen.getByRole('heading', { name: heading })).toBeTruthy();
  });

  it.each([
    ['#membership-tier-id-0', '', 'Automation', 'Membership tiers'],
    ['#membership-tier-name-1', '', 'Automation', 'Membership tiers'],
    ['#setting-jellyfin_public_url', 'not-a-url', 'Servers', 'Jellyfin'],
  ])(
    'reveals and focuses the invalid hidden field %s without saving',
    async (selector, value, main, sub) => {
      const p = page();
      const field = p.container.querySelector<HTMLInputElement>(selector)!;
      fireEvent.change(field, { target: { value } });
      submit();
      await waitFor(() => expect(document.activeElement).toBe(field));
      expect(screen.getByRole('tab', { name: main, selected: true })).toBeTruthy();
      expect(screen.getByRole('tab', { name: sub, selected: true })).toBeTruthy();
      expect(p.notify).toHaveBeenCalledWith(expect.any(String), true);
      expect(p.requests.some((request) => request.options?.method === 'PUT')).toBe(false);
      expect(screen.getByRole('button', { name: 'Save settings' })).toHaveProperty(
        'disabled',
        false,
      );
    },
  );

  it('focuses an invalid field on repeated saves even when its tab is already visible', async () => {
    const p = page();
    const field = p.container.querySelector<HTMLInputElement>('#setting-emby_url')!;
    fireEvent.change(field, { target: { value: 'invalid-url' } });
    const save = screen.getByRole('button', { name: 'Save settings' });
    for (let attempt = 0; attempt < 2; attempt++) {
      save.focus();
      submit();
      await waitFor(() => expect(document.activeElement).toBe(field));
    }
    expect(p.notify).toHaveBeenCalledTimes(2);
    expect(p.requests.some((request) => request.options?.method === 'PUT')).toBe(false);
  });
});

describe('New account password and message settings', () => {
  it('defaults older settings to 12 characters, ambiguous-character exclusion, and a fictional preview', async () => {
    const p = passwordPage();
    expect((screen.getByLabelText('Generated password length') as HTMLInputElement).value).toBe(
      '12',
    );
    expect((screen.getByLabelText('Avoid ambiguous characters') as HTMLInputElement).checked).toBe(
      true,
    );
    expect((screen.getByLabelText('New account message') as HTMLTextAreaElement).value).toBe(
      DEFAULT_CREDENTIAL_MESSAGE_TEMPLATE,
    );
    const preview = screen.getByLabelText('New account message preview');
    expect(preview.textContent).toContain('Username: example_user');
    expect(preview.textContent).toContain('Password: B7mQ4rX9sT6v');
    expect(preview.textContent).toContain('https://jellyfin.example.com');
    expect(preview.textContent).not.toContain(oldSettings.jellyfin_public_url);
    expect(p.requests.every((request) => !request.path.includes('credentials'))).toBe(true);

    submit();
    await waitFor(() => expect(p.refresh).toHaveBeenCalledOnce());
    expect(
      p.requests.find((request) => request.options?.method === 'PUT')?.options?.body,
    ).toMatchObject({
      password_length: 12,
      password_exclude_ambiguous: true,
      credential_message_template: DEFAULT_CREDENTIAL_MESSAGE_TEMPLATE,
    });
  });

  it('saves selected values and preserves the exact multiline template through a refreshed response', async () => {
    const p = passwordPage();
    const template =
      'Welcome aboard, {username}!\n\nOpen {server_url}\nYour password: {password}\n';
    fireEvent.change(screen.getByLabelText('Generated password length'), {
      target: { value: '16' },
    });
    fireEvent.click(screen.getByLabelText('Avoid ambiguous characters'));
    fireEvent.change(screen.getByLabelText('New account message'), { target: { value: template } });
    expect(screen.getByLabelText('New account message preview').textContent).toContain(
      'Welcome aboard, example_user!',
    );
    submit();
    await waitFor(() => expect(p.refresh).toHaveBeenCalledOnce());
    expect(
      p.requests.find((request) => request.options?.method === 'PUT')?.options?.body,
    ).toMatchObject({
      password_length: 16,
      password_exclude_ambiguous: false,
      credential_message_template: template,
    });
    const savedSettings = {
      ...oldSettings,
      password_length: 16,
      password_exclude_ambiguous: false,
      credential_message_template: template,
    };
    p.rerender(<SettingsPage {...p.props} settings={savedSettings} />);
    expect((screen.getByLabelText('Generated password length') as HTMLInputElement).value).toBe(
      '16',
    );
    expect((screen.getByLabelText('Avoid ambiguous characters') as HTMLInputElement).checked).toBe(
      false,
    );
    expect((screen.getByLabelText('New account message') as HTMLTextAreaElement).value).toBe(
      template,
    );
  });

  it('adopts a newer saved response and resets only the local message until Save settings is used', () => {
    const p = passwordPage({
      ...oldSettings,
      password_length: 20,
      password_exclude_ambiguous: false,
      credential_message_template: 'Hi {username}\n{password}\n{server_url}',
    });
    p.rerender(
      <SettingsPage
        {...p.props}
        settings={{
          ...oldSettings,
          password_length: 14,
          password_exclude_ambiguous: true,
          credential_message_template: '{server_url}\nUser: {username}\nPass: {password}',
        }}
      />,
    );
    expect((screen.getByLabelText('Generated password length') as HTMLInputElement).value).toBe(
      '14',
    );
    expect((screen.getByLabelText('Avoid ambiguous characters') as HTMLInputElement).checked).toBe(
      true,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Reset message to default' }));
    expect((screen.getByLabelText('New account message') as HTMLTextAreaElement).value).toBe(
      DEFAULT_CREDENTIAL_MESSAGE_TEMPLATE,
    );
    expect((screen.getByLabelText('Generated password length') as HTMLInputElement).value).toBe(
      '14',
    );
    expect(p.requests.some((request) => request.options?.method === 'PUT')).toBe(false);
  });

  it.each(['', '11', '65', '12.5'])(
    'rejects invalid password length %j before saving',
    async (value) => {
      const p = passwordPage();
      fireEvent.change(screen.getByLabelText('Generated password length'), { target: { value } });
      submit();
      await waitFor(() =>
        expect(p.notify).toHaveBeenCalledWith(
          'Password length must be a whole number from 12 to 64.',
          true,
        ),
      );
      expect(p.requests.some((request) => request.options?.method === 'PUT')).toBe(false);
    },
  );

  it.each([
    '{username} {password}',
    '{username} {password} {server_url} {unknown}',
    '{username} {password} {server_url}\u0000',
    '{username} {password} {server_url}' + 'x'.repeat(1200),
  ])('rejects an invalid message and bounds its preview before saving', async (template) => {
    const p = passwordPage();
    fireEvent.change(screen.getByLabelText('New account message'), { target: { value: template } });
    expect(
      within(screen.getByLabelText('New account message preview')).getByRole('alert'),
    ).toBeTruthy();
    expect(screen.getByLabelText('New account message preview').textContent!.length).toBeLessThan(
      500,
    );
    submit();
    await waitFor(() => expect(p.notify).toHaveBeenCalledWith(expect.any(String), true));
    expect(p.requests.some((request) => request.options?.method === 'PUT')).toBe(false);
  });

  it('renders HTML, Markdown, and URLs as plain text without executing or linking them', () => {
    const p = passwordPage();
    const template =
      '<script>alert(1)</script> **{username}**\n{password}\n{server_url}\njavascript:alert(2)';
    fireEvent.change(screen.getByLabelText('New account message'), { target: { value: template } });
    const preview = screen.getByLabelText('New account message preview');
    expect(preview.textContent).toContain('<script>alert(1)</script> **example_user**');
    expect(preview.textContent).toContain('javascript:alert(2)');
    expect(preview.querySelector('script, a')).toBeNull();
    expect(p.requests.every((request) => request.path === '/api/account-roles')).toBe(true);
  });
});

describe('Settings draft and submission safeguards', () => {
  it('saves configurable bot messages, retention and optional trusted formats without sending a message', async () => {
    const p = page();
    settingsTab('Discord');
    fireEvent.click(screen.getByRole('tab', { name: 'Messages' }));
    expect(screen.getByLabelText('Bot message history retention (days)')).toHaveProperty(
      'value',
      '30',
    );
    fireEvent.change(screen.getByLabelText('Message to customize'), {
      target: { value: 'job_status' },
    });
    expect(screen.queryByText('Unsaved changes · save all settings together.')).toBeNull();
    fireEvent.change(screen.getByLabelText('Operation status text'), {
      target: { value: 'Community progress: {job_id} · {status}{progress_summary}' },
    });
    expect(screen.getByLabelText('Bot message preview').textContent).toContain(
      'Community progress: example_job · running',
    );
    fireEvent.change(screen.getByLabelText('Bot message history retention (days)'), {
      target: { value: '0' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add message format' }));
    fireEvent.change(screen.getByLabelText('Text for message format 1'), {
      target: { value: 'Plan active: {user} / {plan}' },
    });
    fireEvent.click(screen.getByText('Test a fictional subscription message'));
    fireEvent.change(screen.getByLabelText('Fictional announcement'), {
      target: { value: 'Plan active: @example.member / Example Plan' },
    });
    expect(screen.getByLabelText('Subscription format preview').textContent).toBe(
      'subscribe · @example.member · Example Plan',
    );
    expect(p.requests.filter((request) => request.options?.method)).toEqual([]);
    submit();
    await waitFor(() => expect(p.refresh).toHaveBeenCalledOnce());
    expect(
      p.requests.find((request) => request.path === '/api/settings')?.options?.body,
    ).toMatchObject({
      bot_message_templates: {
        job_status: 'Community progress: {job_id} · {status}{progress_summary}',
      },
      bot_message_retention_days: 0,
      subscription_message_patterns: [
        { action: 'subscribe', template: 'Plan active: {user} / {plan}' },
      ],
    });
    expect(
      p.requests.some(
        (request) => request.path.includes('/messages') || request.path.includes('/credentials'),
      ),
    ).toBe(false);
  });

  it('keeps edited bot templates and retention across other settings refreshes and resets only the selected template', async () => {
    const p = page();
    settingsTab('Discord');
    fireEvent.click(screen.getByRole('tab', { name: 'Messages' }));
    fireEvent.change(screen.getByLabelText('Account or migration queued text'), {
      target: { value: 'Draft {job_id}: {status}' },
    });
    fireEvent.change(screen.getByLabelText('Bot message history retention (days)'), {
      target: { value: '45' },
    });
    fireEvent.change(screen.getByLabelText('Message to customize'), {
      target: { value: 'command_error' },
    });
    fireEvent.change(screen.getByLabelText('Command error text'), {
      target: { value: 'Help: {message}' },
    });
    p.rerender(
      <SettingsPage
        {...p.props}
        settings={{
          ...oldSettings,
          bot_message_templates: { job_queued: 'Newer {job_id} {status}' },
          bot_message_retention_days: 90,
        }}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Reset selected bot message' }));
    expect(screen.getByLabelText('Command error text')).toHaveProperty('value', '{message}');
    fireEvent.change(screen.getByLabelText('Message to customize'), {
      target: { value: 'job_queued' },
    });
    expect(screen.getByLabelText('Account or migration queued text')).toHaveProperty(
      'value',
      'Draft {job_id}: {status}',
    );
    expect(screen.getByLabelText('Bot message history retention (days)')).toHaveProperty(
      'value',
      '45',
    );
    submit();
    await waitFor(() => expect(p.refresh).toHaveBeenCalledOnce());
    expect(
      p.requests.find((request) => request.path === '/api/settings')?.options?.body,
    ).toMatchObject({
      bot_message_templates: { job_queued: 'Draft {job_id}: {status}' },
      bot_message_retention_days: 45,
    });
  });

  it('rejects unsupported bot placeholders and reveals the invalid message before saving', async () => {
    const p = page();
    settingsTab('Discord');
    fireEvent.click(screen.getByRole('tab', { name: 'Messages' }));
    fireEvent.change(screen.getByLabelText('Account or migration queued text'), {
      target: { value: 'Unsafe {password}' },
    });
    expect(within(screen.getByLabelText('Bot message preview')).getByRole('alert')).toBeTruthy();
    settingsTab('Servers');
    submit();
    await waitFor(() => expect(document.activeElement?.id).toBe('setting-bot_message_templates'));
    expect(screen.getByRole('tab', { name: 'Messages', selected: true })).toBeTruthy();
    expect(p.requests.some((request) => request.options?.method === 'PUT')).toBe(false);
  });

  it('defaults the new-subscriber policy off and explains the automatic provisioning prerequisite', () => {
    window.history.replaceState(null, '', '#/settings/automation/rules');
    const p = page();
    expect(
      screen.getByRole('checkbox', { name: 'Create Jellyfin accounts for new subscribers' }),
    ).toHaveProperty('checked', false);
    expect(screen.getByRole('status').textContent).toContain('Automatic provisioning is paused.');
    expect(
      screen.getByText(/Existing Emby accounts and membership choices remain opt-in/),
    ).toBeTruthy();
    expect(screen.getByText(/No Emby access is created/)).toBeTruthy();

    fireEvent.click(
      screen.getByRole('checkbox', { name: 'Automatically provision subscribed members' }),
    );
    expect(screen.getByRole('status').textContent).toContain('Automatic provisioning is enabled.');
    expect(
      screen.getByRole('checkbox', { name: 'Create Jellyfin accounts for new subscribers' }),
    ).toHaveProperty('checked', false);
    expect(p.requests.filter((request) => request.options?.method)).toEqual([]);
  });

  it('saves the new-subscriber policy independently without silently enabling automatic provisioning', async () => {
    window.history.replaceState(null, '', '#/settings/automation/rules');
    const p = page();
    fireEvent.click(
      screen.getByRole('checkbox', { name: 'Create Jellyfin accounts for new subscribers' }),
    );
    submit();
    await waitFor(() => expect(p.refresh).toHaveBeenCalledOnce());
    expect(
      p.requests.find((request) => request.path === '/api/settings')?.options?.body,
    ).toMatchObject({
      auto_create_new_subscribers: true,
      auto_provision: false,
    });
  });

  it('retains an edited new-subscriber policy and its prerequisite across tabs and settings refreshes', async () => {
    window.history.replaceState(null, '', '#/settings/automation/rules');
    const p = page();
    for (const name of [
      'Automatically provision subscribed members',
      'Create Jellyfin accounts for new subscribers',
    ]) {
      fireEvent.click(screen.getByRole('checkbox', { name }));
    }
    settingsTab('Servers');
    p.rerender(
      <SettingsPage
        {...p.props}
        settings={{ ...oldSettings, auto_create_new_subscribers: false }}
      />,
    );
    settingsTab('Automation');
    for (const name of [
      'Automatically provision subscribed members',
      'Create Jellyfin accounts for new subscribers',
    ]) {
      expect(screen.getByRole('checkbox', { name })).toHaveProperty('checked', true);
    }
    expect(screen.getByRole('status').textContent).toContain('Automatic provisioning is enabled.');
    expect(p.requests.filter((request) => request.options?.method)).toEqual([]);
    submit();
    await waitFor(() => expect(p.refresh).toHaveBeenCalledOnce());
    expect(
      p.requests.find((request) => request.path === '/api/settings')?.options?.body,
    ).toMatchObject({ auto_create_new_subscribers: true, auto_provision: true });
  });

  it('keeps Stripe credentials outside the general settings form and preserves its route', async () => {
    const stripe = {
      configured: false,
      mode: null,
      review_only: true,
      revision: 'synthetic-revision',
      running: false,
      sync_enabled: false,
      last_sync: null,
      last_error: null,
      subscription_count: 0,
      linked_customer_count: 0,
      price_tiers: [],
      hints: [],
    };
    const p = page(oldSettings, (async () => stripe) as Api);
    expect(p.requests.some((request) => request.path.startsWith('/api/stripe'))).toBe(false);
    settingsTab('Stripe');
    await screen.findByText('Not connected');
    expect(window.location.hash).toBe('#/settings/stripe');
    const stripeForm = screen.getByRole('form', { name: 'Stripe connection' });
    expect(stripeForm.closest('#settings-form')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save settings' })).toBeNull();
    const key = screen.getByLabelText('Restricted Stripe API key');
    fireEvent.change(key, { target: { value: 'rk_test_synthetic_only' } });
    fireEvent.submit(stripeForm);
    await waitFor(() => expect(p.notify).toHaveBeenCalledWith('Stripe settings saved.'));
    expect(p.requests.some((request) => request.path === '/api/settings')).toBe(false);
    expect(
      p.requests.find((request) => request.path === '/api/stripe/config')?.options?.body,
    ).toMatchObject({ api_key: 'rk_test_synthetic_only', expected_revision: 'synthetic-revision' });
  });

  it('keeps dirty server/password/message/default drafts when newer settings arrive', () => {
    const p = passwordPage({ ...oldSettings, default_role_id: 'old-role' });
    fireEvent.change(screen.getByLabelText('Generated password length'), {
      target: { value: '22' },
    });
    fireEvent.change(screen.getByLabelText('New account message'), {
      target: { value: 'Draft {username}: {password} {server_url}' },
    });
    settingsTab('Servers');
    fireEvent.change(document.getElementById('setting-emby_url')!, {
      target: { value: 'http://draft-source.example.test' },
    });
    p.rerender(
      <SettingsPage
        {...p.props}
        settings={{
          ...oldSettings,
          emby_url: 'http://newer-source.example.test',
          password_length: 30,
          credential_message_template: 'Newer {username} {password} {server_url}',
          default_role_id: 'new-role',
        }}
      />,
    );
    expect((document.getElementById('setting-emby_url') as HTMLInputElement).value).toBe(
      'http://draft-source.example.test',
    );
    settingsTab('Account defaults');
    expect((screen.getByLabelText('Default account role') as HTMLSelectElement).value).toBe(
      'old-role',
    );
    fireEvent.click(screen.getByRole('tab', { name: 'Passwords & messages' }));
    expect((screen.getByLabelText('Generated password length') as HTMLInputElement).value).toBe(
      '22',
    );
    expect((screen.getByLabelText('New account message') as HTMLTextAreaElement).value).toBe(
      'Draft {username}: {password} {server_url}',
    );
    expect(p.requests.filter((r) => r.options?.method === 'PUT')).toHaveLength(0);
  });
  it('allows one settings submission at a time and protects submitted fields while pending', async () => {
    let finish!: (value: unknown) => void;
    const p = page(oldSettings, (async (path: string, options?: ApiOptions) => {
      if (path === '/api/settings' && options?.method === 'PUT')
        return new Promise<unknown>((resolve) => {
          finish = resolve;
        });
      throw new Error('Unexpected request');
    }) as Api);
    fireEvent.change(document.getElementById('setting-emby_url')!, {
      target: { value: 'http://saved-source.example.test' },
    });
    const form = screen.getByRole('button', { name: 'Save settings' }).closest('form')!;
    fireEvent.submit(form);
    fireEvent.submit(form);
    await waitFor(() =>
      expect(
        p.requests.filter((r) => r.path === '/api/settings' && r.options?.method === 'PUT'),
      ).toHaveLength(1),
    );
    expect(
      (document.getElementById('setting-emby_url') as HTMLInputElement).closest('fieldset')!
        .disabled,
    ).toBe(true);
    finish({});
    await waitFor(() => expect(p.refresh).toHaveBeenCalledOnce());
    expect(screen.getByRole('button', { name: 'Save settings' })).toHaveProperty('disabled', false);
  });
});

it('keeps setup section tabs and connection repairs inside the existing task route', async () => {
  const p = page();
  window.history.replaceState(null, '', '#/users');
  p.rerender(
    <LocalWorkspaceRoute initial={{ page: 'settings', tab: 'accounts', subtab: 'permissions' }}>
      <SettingsPage
        {...p.props}
        users={{ emby: [], jellyfin: [], errors: { emby: 'Synthetic connection outage' } }}
        embedded
      />
    </LocalWorkspaceRoute>,
  );
  expect(screen.getByRole('tab', { name: 'Account defaults' }).getAttribute('aria-selected')).toBe(
    'true',
  );
  fireEvent.click(screen.getByRole('tab', { name: 'Servers' }));
  expect(window.location.hash).toBe('#/users');
  fireEvent.click(screen.getByRole('button', { name: 'Check the saved connection' }));
  expect(screen.getByRole('tab', { name: 'Emby' }).getAttribute('aria-selected')).toBe('true');
  expect(window.location.hash).toBe('#/users');
});
it('opens tiers from an old rules bookmark when MEE6 setup is on the Discord tab', () => {
  window.history.replaceState(null, '', '#/settings/automation/rules');
  page({ ...oldSettings, new_subscriber_source: 'mee6_roles' });
  expect(screen.queryByRole('tab', { name: 'Automation rules' })).toBeNull();
  expect(screen.getByRole('tab', { name: 'Membership tiers', selected: true })).toBeTruthy();
});
