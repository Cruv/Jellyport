import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import {
  defaultMembershipTiers,
  type Api,
  type Settings,
  type OnboardingRoles,
  type MembershipTier,
} from './types';
import OnboardingRolesPanel from './OnboardingRolesPanel';
import {
  AuthorityCutoverDialog,
  cutoverFields,
  type AuthorityCutover,
} from './DiscordAuthorityPanel';
import { useWorkspaceDraftState } from './workspace-drafts';

type Choice = { id: string; name: string };
type Options = {
  application_id: string;
  guilds: Choice[];
  guild_id?: string;
  roles: Choice[];
  channels: Choice[];
  bots: Choice[];
};
const serverFields = [
  'discord_member_role_id',
  'discord_admin_role_id',
  'discord_subscription_channel_id',
  'discord_subscription_bot_id',
] as const;
const initial = (s: Settings) => ({
  discord_guild_id: s.discord_guild_id,
  discord_bot_token: '',
  discord_application_id: s.discord_application_id,
  discord_member_role_id: s.discord_member_role_id,
  discord_admin_role_id: s.discord_admin_role_id,
  discord_subscription_channel_id: s.discord_subscription_channel_id,
  discord_subscription_bot_id: s.discord_subscription_bot_id,
});
type Draft = ReturnType<typeof initial>;

function Picker({
  label,
  name,
  value,
  choices,
  choose,
  required = false,
  showId = false,
}: {
  label: string;
  name: keyof Draft;
  value: string;
  choices: Choice[];
  choose: (value: string) => void;
  required?: boolean;
  showId?: boolean;
}) {
  return (
    <div className="field">
      <label htmlFor={'setting-' + name}>{label}</label>
      <select
        id={'setting-' + name}
        name={name}
        value={value}
        required={required}
        onChange={(e) => choose(e.currentTarget.value)}
      >
        <option value="">{required ? 'Choose a server' : 'None'}</option>
        {value && !choices.some((c) => c.id === value) && (
          <option value={value}>Saved selection</option>
        )}
        {choices.map((c) => (
          <option key={c.id} value={c.id}>
            {c.name}
            {showId || choices.some((d) => c.id !== d.id && c.name === d.name) ? ' · ' + c.id : ''}
          </option>
        ))}
      </select>
    </div>
  );
}

function suggestedRoles(choices: Options, tiers: MembershipTier[]): OnboardingRoles | undefined {
  if (!choices.guild_id) return;
  const unique = (name: string) => {
    const found = choices.roles.filter(
      (r) => r.name.trim().toLowerCase() === name.trim().toLowerCase(),
    );
    return found.length === 1 ? found[0]!.id : '';
  };
  const verified_role_id = unique('Verified Crewmember');
  const tos_role_id = unique('Blackbeard ToS');
  const paid = tiers
    .map((t) => ({ tier_id: t.id, role_id: unique(t.name) }))
    .filter((t) => t.role_id);
  if (!verified_role_id && !tos_role_id && !paid.length) return;
  return { guild_id: choices.guild_id, verified_role_id, tos_role_id, tiers: paid };
}
export function DiscordConnectionFields({
  api,
  settings,
  dirty,
  first = false,
  setup,
}: {
  api: Api;
  settings: Settings;
  dirty: boolean;
  first?: boolean;
  setup?: {
    active: boolean;
    mee6: boolean;
    tiers: MembershipTier[];
    roles?: OnboardingRoles;
    change: (roles?: OnboardingRoles) => void;
    suggest: (roles: OnboardingRoles) => void;
  };
}) {
  const [draft, setDraft] = useWorkspaceDraftState(
    first ? 'setup.discord' : 'settings.discord.connection',
    () => initial(settings),
  );
  const [options, setOptions] = useState<Options>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const guild = draft.discord_guild_id;
  const selected = options?.guild_id === guild ? options : undefined;
  useLayoutEffect(() => {
    if (!dirty) {
      pending.current?.abort();
      setDraft(initial(settings));
      setOptions(undefined);
      setError('');
      setLoading(false);
    }
  }, [settings, dirty, setDraft]);
  useEffect(() => () => pending.current?.abort(), []);
  async function load(id: string) {
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setLoading(true);
    setError('');
    try {
      const token = draft.discord_bot_token.trim();
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(25_000)]);
      const discover = async (guildId: string) => {
        const value = await api<Options>('/api/discord/setup', {
          method: 'POST',
          body: { ...(token ? { token } : {}), ...(guildId ? { guild_id: guildId } : {}) },
          signal,
        });
        if (
          !/^[1-9][0-9]{4,19}$/.test(value.application_id) ||
          !Array.isArray(value.guilds) ||
          (guildId && (value.guild_id !== guildId || !value.guilds.some((g) => g.id === guildId)))
        )
          throw new Error();
        return value;
      };
      let result: Options;
      try {
        result = await discover(id);
      } catch (error) {
        if (!id || signal.aborted) throw error;
        // A removed bot may no longer see its saved guild. Preserve the previous
        // selections until the operator chooses a replacement explicitly.
        result = await discover('');
        if (controller.signal.aborted) return;
        setError(
          'Could not load the selected server. Choose another server or refresh its invitation.',
        );
      }
      if (controller.signal.aborted) return;
      setOptions(result);
      if (setup && result.guild_id && (setup.roles?.guild_id !== result.guild_id || !setup.roles)) {
        const choices = suggestedRoles(result, setup.tiers);
        if (choices) setup.suggest(choices);
      }
      setDraft((previous) => ({ ...previous, discord_application_id: result.application_id }));
    } catch {
      if (!controller.signal.aborted) {
        setError(
          'Could not load Discord. Verify the bot token and server invitation, then try again.',
        );
        setOptions(undefined);
      }
    } finally {
      if (pending.current === controller) setLoading(false);
    }
  }
  const changeServer = (discord_guild_id: string) => {
    pending.current?.abort();
    setLoading(false);
    setError('');
    setDraft((previous) => ({
      ...previous,
      discord_guild_id,
      ...Object.fromEntries(serverFields.map((name) => [name, ''])),
    }));
    if (discord_guild_id) void load(discord_guild_id);
  };
  const application = options?.application_id || draft.discord_application_id;
  const invite =
    application && /^\d+$/.test(application)
      ? 'https://discord.com/oauth2/authorize?' +
        new URLSearchParams({
          client_id: application,
          scope: 'bot applications.commands',
          permissions:
            settings.discord_emby_role_id || settings.discord_jellyfin_role_id
              ? '268504064'
              : '68608',
          ...(guild ? { guild_id: guild, disable_guild_select: 'true' } : {}),
        })
      : '';
  const field = (name: (typeof serverFields)[number], label: string, choices?: Choice[]) => (
    <Picker
      name={name}
      label={label}
      value={draft[name]}
      choices={choices ?? []}
      showId={name === 'discord_subscription_bot_id'}
      choose={(value) => setDraft((prior) => ({ ...prior, [name]: value }))}
    />
  );
  const canRead = !!(settings.discord_bot_token_set || draft.discord_bot_token.trim());
  return (
    <>
      <div className="field">
        <label htmlFor="setting-discord_bot_token">Bot token</label>
        <input
          id="setting-discord_bot_token"
          name="discord_bot_token"
          type="password"
          autoComplete="new-password"
          value={draft.discord_bot_token}
          placeholder={settings.discord_bot_token_set ? 'Saved · leave blank to keep' : ''}
          onChange={(e) => {
            pending.current?.abort();
            setLoading(false);
            setError('');
            setOptions(undefined);
            setDraft({ ...draft, discord_bot_token: e.currentTarget.value });
          }}
        />
        <input name="discord_application_id" type="hidden" value={draft.discord_application_id} />
      </div>
      <div className="button-row">
        <button
          className="btn btn-quiet"
          type="button"
          disabled={!canRead || loading}
          onClick={() =>
            void load(
              options?.guilds.some((g) => g.id === guild) || (!options && !draft.discord_bot_token)
                ? guild
                : '',
            )
          }
        >
          {loading
            ? 'Loading Discord…'
            : options
              ? 'Refresh Discord choices'
              : 'Find Discord servers'}
        </button>
        {invite && (
          <a className="btn btn-quiet" target="_blank" rel="noopener noreferrer" href={invite}>
            Invite bot to your server
          </a>
        )}
      </div>
      {error && <p role="alert">{error}</p>}
      {options && !options.guilds.length && (
        <p role="status">Invite the bot to a server, then refresh the list.</p>
      )}
      <Picker
        name="discord_guild_id"
        label="Discord server"
        value={guild}
        choices={options?.guilds ?? []}
        choose={changeServer}
        required={first}
      />
      <div className="field-row">
        {field('discord_admin_role_id', 'Authorized admin role', selected?.roles)}
        {(!setup?.mee6 || draft.discord_member_role_id) &&
          field('discord_member_role_id', 'Active membership role', selected?.roles)}
      </div>
      {setup?.active && (setup.mee6 || (first && selected)) && (
        <OnboardingRolesPanel
          api={api}
          settings={{
            ...settings,
            discord_enabled: !!selected || settings.discord_enabled,
            discord_admin_role_id: draft.discord_admin_role_id,
            discord_guild_id: guild,
          }}
          choices={selected?.roles}
          tiers={setup.tiers}
          value={setup.roles}
          onChange={setup.change}
        />
      )}
      <details className="help-disclosure" hidden={setup?.mee6}>
        <summary>Trusted subscription announcements · optional</summary>
        <div className="field-row">
          {field('discord_subscription_channel_id', 'Subscription channel', selected?.channels)}
          {field('discord_subscription_bot_id', 'Subscription bot', selected?.bots)}
        </div>
      </details>
      {first && selected && (
        <>
          <label className="check-label">
            <input className="checkbox" type="checkbox" name="mee6_delivery" /> Create Jellyfin
            accounts and DM login details
          </label>
          <label className="check-label">
            <input
              className="checkbox"
              type="checkbox"
              name="auto_disable"
              defaultChecked={settings.auto_disable}
            />{' '}
            Automatically disable expired memberships
          </label>
          {!settings.jellyfin_public_url && (
            <div className="field">
              <label htmlFor="first-join-url">Member sign-in URL</label>
              <input
                name="jellyfin_public_url"
                id="first-join-url"
                type="url"
                placeholder="https://jellyfin.example.com"
              />
            </div>
          )}
        </>
      )}
      {first && (
        <button
          type="submit"
          className="btn btn-primary"
          disabled={loading || !guild || !canRead || !selected}
        >
          Connect Discord
        </button>
      )}
    </>
  );
}

export function DiscordSetupPanel({
  api,
  settings,
  onSaved,
}: {
  api: Api;
  settings: Settings;
  onSaved: () => Promise<void>;
}) {
  const [dirty, setDirty] = useState(false);
  const [roles, setRoles] = useState<OnboardingRoles | undefined>(settings.onboarding_roles);
  const [paid, setPaid] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [review, setReview] = useState<AuthorityCutover>();
  const resolve = useRef<(approved: boolean) => void>(undefined);
  const base = useRef(settings);
  if (!dirty) base.current = settings;
  const pending = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      pending.current?.abort();
      resolve.current?.(false);
    },
    [],
  );
  async function connect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending.current) return;
    const data = new FormData(event.currentTarget);
    const previous = base.current;
    const original = initial(previous);
    const changes: Record<string, unknown> = { discord_enabled: true };
    if (data.has('mee6_delivery') || data.has('auto_disable')) {
      const address =
        previous.jellyfin_public_url || String(data.get('jellyfin_public_url') ?? '').trim();
      if (!address) {
        setError('Enter the Jellyfin sign-in address members use.');
        return;
      }
      if (
        !roles?.verified_role_id ||
        !roles.tos_role_id ||
        !roles.tiers.length ||
        roles.guild_id !== data.get('discord_guild_id')
      ) {
        setError('Select the two required roles and a paid tier.');
        return;
      }
      const enabled = data.has('mee6_delivery');
      Object.assign(changes, {
        onboarding_roles: roles,
        new_subscriber_source: 'mee6_roles',
        auto_provision: enabled,
        auto_create_new_subscribers: enabled,
        auto_disable: data.has('auto_disable'),
      });
      if (!previous.jellyfin_public_url) changes.jellyfin_public_url = address;
    }
    for (const field of Object.keys(original) as (keyof Draft)[]) {
      const value = String(data.get(field) ?? '').trim();
      if (value !== original[field]) changes[field] = value;
    }
    setBusy(true);
    setError('');
    const controller = new AbortController();
    pending.current = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]);
    try {
      const authority = Object.fromEntries(
        Object.entries(changes).filter(([key]) => cutoverFields.some((field) => field === key)),
      );
      let token: string | undefined;
      if (Object.keys(authority).length) {
        const impact = await api<AuthorityCutover>('/api/discord/authority/review', {
          method: 'POST',
          body: authority,
          signal,
        });
        if (controller.signal.aborted) return;
        if (impact.affected.length) {
          const approved = await new Promise<boolean>((done) => {
            resolve.current = done;
            setReview(impact);
          });
          if (!approved) return;
          token = impact.review_token;
        }
      }
      await api('/api/settings', {
        method: 'PUT',
        body: {
          changes,
          expected_revisions: Object.fromEntries(
            Object.keys(changes).map((k) => [k, previous.field_revisions?.[k] ?? '0']),
          ),
          ...(token ? { authority_review_token: token } : {}),
        },
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]),
      });
      if (!controller.signal.aborted) {
        setDirty(false);
        await onSaved();
      }
    } catch {
      if (!controller.signal.aborted)
        setError('Discord setup could not be confirmed. Refresh the connection and try again.');
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  if (settings.discord_enabled) return <p>Discord connected</p>;
  return (
    <>
      <form onSubmit={connect} onChange={() => setDirty(true)} aria-label="Connect Discord">
        <fieldset disabled={busy} className="settings-fields form-stack">
          <DiscordConnectionFields
            first
            settings={settings}
            api={api}
            dirty={dirty}
            setup={{
              active: true,
              mee6: paid,
              tiers: settings.membership_tiers ?? defaultMembershipTiers,
              roles,
              change: setRoles,
              suggest: (r) => {
                if (!settings.discord_bot_token_set && !settings.discord_enabled) {
                  setPaid(true);
                  setRoles(r);
                }
              },
            }}
          />
          {error && <p role="alert">{error}</p>}
        </fieldset>
      </form>
      {review && (
        <AuthorityCutoverDialog
          review={review}
          finish={(ok) => {
            resolve.current?.(ok);
            setReview(undefined);
          }}
        />
      )}
    </>
  );
}
