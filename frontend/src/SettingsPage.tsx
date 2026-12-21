import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from 'react';
import { Callout, Heading, Icon } from './components';
import { Tabs, TabPanel } from './ui-layout';
import AdminAlertsPanel from './AdminAlertsPanel';
import DiscordAuthorityPanel, {
  AuthorityCutoverDialog,
  cutoverFields,
  subscriberSources,
  type AuthorityCutover,
} from './DiscordAuthorityPanel';
import SourceSnapshotsPanel from './SourceSnapshotsPanel';
import DestinationCatalogPanel from './DestinationCatalogPanel';
import ActivityRetentionPanel from './ActivityRetentionPanel';
import StripeIntegrationPanel from './StripeIntegrationPanel';
import AccountNamingPanel from './AccountNamingPanel';
import OnboardingRolesPanel from './OnboardingRolesPanel';
import { validateAccountNaming, type AccountNaming } from '../../server/account-naming';
import BotMessagesSettings from './BotMessagesSettings';
import SubscriptionMessageFormats from './SubscriptionMessageFormats';
import {
  validateSubscriptionMessagePatterns,
  type SubscriptionMessagePattern,
} from '../../server/subscription-messages';
import {
  BOT_MESSAGE_CATALOG,
  validateBotMessageTemplate,
  validateBotMessageTemplates,
  type BotMessageTemplates,
  type BotMessageTemplateId,
} from '../../server/bot-messages';
import { navigateWorkspace, useRouteTab, useWorkspaceNavigator } from './routing';
import { useWorkspaceDraftState } from './workspace-drafts';
import {
  DEFAULT_CREDENTIAL_MESSAGE_TEMPLATE,
  MAX_CREDENTIAL_MESSAGE_TEMPLATE_LENGTH,
  renderCredentialMessage,
  validateCredentialMessageTemplate,
} from '../../server/credential-message';
import {
  safeUrl,
  defaultMembershipTiers,
  type Api,
  type Connections,
  type Notify,
  type Settings,
  type Users,
  type AccountRole,
  type MembershipTier,
  type OnboardingRoles,
} from './types';

const settingsTabs = [
  { id: 'media', label: 'Servers' },
  { id: 'accounts', label: 'Account defaults' },
  { id: 'discord', label: 'Discord' },
  { id: 'stripe', label: 'Stripe' },
  { id: 'automation', label: 'Automation' },
  { id: 'history', label: 'Saved history' },
  { id: 'activity', label: 'Activity' },
];
const toggleNames = [
  'discord_enabled',
  'discord_role_events',
  'discord_message_events',
  'auto_provision',
  'auto_create_new_subscribers',
  'auto_disable',
  'disable_on_cancel',
] as const;
const SettingsDraftDirty = createContext({ dirty: false, latest: { current: false } });
function Field({
  name,
  label,
  value = '',
  secret = false,
  saved = false,
  type = 'text',
  placeholder,
  hint,
  optional = false,
  numeric = false,
  readOnly = false,
}: {
  name: string;
  label: string;
  value?: string;
  secret?: boolean;
  saved?: boolean;
  type?: string;
  placeholder?: string;
  hint?: string;
  optional?: boolean;
  numeric?: boolean;
  readOnly?: boolean;
}) {
  const { dirty, latest } = useContext(SettingsDraftDirty);
  const [draft, setDraft] = useWorkspaceDraftState(`settings.field.${name}`, secret ? '' : value);
  useLayoutEffect(() => {
    if (!latest.current) setDraft(secret ? '' : value);
  }, [dirty, latest, value, secret, setDraft]);
  return (
    <div className="field">
      <label htmlFor={`setting-${name}`}>
        {label}
        {optional && <span className="optional">optional</span>}
        {secret && saved && <span className="optional mint">saved</span>}
      </label>
      <input
        id={`setting-${name}`}
        name={name}
        type={type}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        placeholder={placeholder || (secret && saved ? 'Saved · leave blank to keep' : '')}
        inputMode={numeric ? 'numeric' : undefined}
        pattern={numeric ? '[0-9]*' : undefined}
        autoComplete={secret ? 'new-password' : 'off'}
        readOnly={readOnly}
      />
      {hint && <small>{hint}</small>}
    </div>
  );
}
function Toggle({
  name,
  label,
  description,
  checked,
  onDraftChange,
}: {
  name: string;
  label: string;
  description: string;
  checked: boolean;
  onDraftChange?: (checked: boolean) => void;
}) {
  const { dirty, latest } = useContext(SettingsDraftDirty);
  const [draft, setDraft] = useWorkspaceDraftState(`settings.toggle.${name}`, checked);
  useLayoutEffect(() => {
    if (!latest.current) setDraft(checked);
  }, [dirty, latest, checked, setDraft]);
  useEffect(() => {
    onDraftChange?.(draft);
  }, [draft, onDraftChange]);
  return (
    <div className="toggle-row">
      <div>
        <label htmlFor={`setting-${name}`} className="switch-label">
          {label}
        </label>
        <p className="muted text-tiny mt-4">{description}</p>
      </div>
      <label className="toggle">
        <input
          id={`setting-${name}`}
          name={name}
          type="checkbox"
          checked={draft}
          onChange={(event) => setDraft(event.target.checked)}
        />
        <span className="toggle-track" />
      </label>
    </div>
  );
}
function Section({
  icon,
  title,
  description,
  children,
}: {
  icon?: string;
  title: string;
  description: string;
  children: ReactNode;
}) {
  return (
    <section className="panel">
      <div className="panel-header">
        <div className="setting-heading">
          {icon && (
            <span className={`server-icon ${icon}`}>
              <Icon name={icon} />
            </span>
          )}
          <div>
            <h3>{title}</h3>
            <p>{description}</p>
          </div>
        </div>
      </div>
      <div className="panel-body">{children}</div>
    </section>
  );
}
export function ConnectionRows({ connections }: { connections: Partial<Connections> }) {
  const navigate = useWorkspaceNavigator();
  return (
    <div className="server-list">
      {(['emby', 'jellyfin', 'discord'] as const).map((key) => {
        const conn = connections[key] || {};
        const configured = key === 'discord' ? conn.enabled : conn.configured;
        const detail = conn.connected
          ? [conn.name || (key === 'discord' ? 'Bot online' : 'Server connected'), conn.version]
              .filter(Boolean)
              .join(' · ')
          : conn.error ||
            (configured
              ? 'Connection needs attention'
              : key === 'discord'
                ? 'Optional account delivery'
                : 'Add server details in Settings');
        return (
          <div className="server-row" key={key}>
            <span className={`server-icon ${key}`}>
              <Icon name={key} />
            </span>
            <div className="server-name">
              <strong>{{ emby: 'Emby', jellyfin: 'Jellyfin', discord: 'Discord' }[key]}</strong>
              <small title={detail}>{detail}</small>
              {!conn.connected && (
                <button
                  type="button"
                  className="text-button"
                  aria-label={`Configure ${key === 'emby' ? 'Emby' : key === 'jellyfin' ? 'Jellyfin' : 'Discord'} connection`}
                  onClick={() =>
                    navigate({
                      page: 'settings',
                      tab: key === 'discord' ? 'discord' : 'media',
                      subtab: key === 'discord' ? 'connection' : key,
                    })
                  }
                >
                  Configure
                </button>
              )}
            </div>
            <span className={`status ${conn.connected ? 'good' : configured ? 'warn' : ''}`}>
              {conn.connected
                ? 'Connected'
                : configured
                  ? 'Offline'
                  : key === 'discord'
                    ? 'Optional'
                    : 'Not set up'}
            </span>
          </div>
        );
      })}
    </div>
  );
}
export function UserWarnings({ users }: { users: Users }) {
  const navigate = useWorkspaceNavigator();
  return (
    <>
      {Object.entries(users.errors || {}).map(([server, message]) => (
        <Callout
          key={server}
          icon="warning"
          warning
          title={`${server === 'jellyfin' ? 'Jellyfin' : 'Emby'} users could not be loaded.`}
        >
          {message}{' '}
          <button
            type="button"
            className="text-button"
            onClick={() =>
              navigate({
                page: 'settings',
                tab: 'media',
                subtab: server === 'jellyfin' ? 'jellyfin' : 'emby',
              })
            }
          >
            Check the saved connection
          </button>{' '}
          and try again.
        </Callout>
      ))}
    </>
  );
}
export default function SettingsPage({
  settings: s,
  users,
  demo,
  api,
  notify,
  refresh,
  pendingSave = false,
  embedded = false,
}: {
  settings: Settings;
  users: Users;
  demo: boolean;
  api: Api;
  notify: Notify;
  refresh: () => Promise<void>;
  pendingSave?: boolean;
  embedded?: boolean;
}) {
  const [activeTab] = useRouteTab('settings');
  const navigateSettings = useWorkspaceNavigator();
  const [serverTab, setServerTab] = useRouteTab('settings', 'media');
  const [accountTab, setAccountTab] = useRouteTab('settings', 'accounts');
  const [discordTab, setDiscordTab] = useRouteTab('settings', 'discord');
  const [automationTab, setAutomationTab] = useRouteTab('settings', 'automation');
  const [automaticProvisioning, setAutomaticProvisioning] = useState(s.auto_provision);
  const [source, setSource] = useWorkspaceDraftState<
    NonNullable<Settings['new_subscriber_source']>
  >('settings.new-subscriber-source', s.new_subscriber_source ?? 'trusted_messages');
  const [onboarding, setOnboarding] = useWorkspaceDraftState<OnboardingRoles | undefined>(
    'settings.onboarding-roles',
    s.onboarding_roles,
  );
  const mee6 = source === 'mee6_roles';
  const [selectedTier, setSelectedTier] = useState(0);
  const [historyTab, setHistoryTab] = useRouteTab('settings', 'history');
  const [dirty, setDirtyDraft] = useWorkspaceDraftState('settings.dirty', false);
  const [draftBase, setDraftBase] = useWorkspaceDraftState<Settings | null>('settings.base', null);
  const [conflictingRevisions, setConflictingRevisions] = useState<Record<string, string>>({});
  const latestDirty = useRef(dirty);
  const setDirty = useCallback(
    (value: boolean) => {
      // Effects must inspect this live guard, not an earlier render's snapshot.
      if (value && !latestDirty.current) setDraftBase(s);
      if (!value) setDraftBase(null);
      latestDirty.current = value;
      setDirtyDraft(value);
    },
    [s, setDirtyDraft, setDraftBase],
  );
  const [validationRevision, setValidationRevision] = useState(0);
  const pendingFocus = useRef<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | null>(
    null,
  );
  useEffect(() => {
    const element = pendingFocus.current;
    if (!element) return;
    pendingFocus.current = null;
    element.focus();
    element.reportValidity();
  }, [validationRevision]);
  function selectTab(value: string, subsection?: string) {
    const remembered: Record<string, string> = {
      media: serverTab,
      accounts: accountTab,
      discord: discordTab,
      automation: automationTab,
      history: historyTab,
    };
    navigateSettings({ page: 'settings', tab: value, subtab: subsection ?? remembered[value] });
  }
  function revealField(element: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | null) {
    if (!element) return;
    const group = element.closest<HTMLElement>('[data-settings-main]')?.dataset.settingsMain;
    const subsection = element.closest<HTMLElement>('[data-settings-sub]')?.dataset.settingsSub;
    const tier = element.closest<HTMLElement>('[data-settings-tier]')?.dataset.settingsTier;
    if (group) selectTab(group, subsection);
    if (tier !== undefined) setSelectedTier(Number(tier));
    pendingFocus.current = element;
    setValidationRevision((value) => value + 1);
  }
  const [mappings, setMappings] = useWorkspaceDraftState(
    'settings.path-mappings',
    s.path_mappings || [],
  );
  const [membershipTiers, setMembershipTiers] = useWorkspaceDraftState<MembershipTier[]>(
    'settings.membership-tiers',
    (s.membership_tiers || defaultMembershipTiers).map((tier) => ({ ...tier })),
  );
  const [busy, setBusy] = useState('');
  const [cutover, setCutover] = useState<AuthorityCutover | null>(null);
  const cutoverDecision = useRef<((approved: boolean) => void) | null>(null);
  function finishCutover(approved: boolean) {
    cutoverDecision.current?.(approved);
    cutoverDecision.current = null;
    setCutover(null);
  }
  const changing = useRef(false);
  const mounted = useRef(false);
  const requestVersion = useRef(0);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      requestVersion.current++;
      cutoverDecision.current?.(false);
      cutoverDecision.current = null;
    };
  }, []);

  const [tested, setTested] = useState<Partial<Connections> | null>(null);
  const [roles, setRoles] = useState<AccountRole[]>([]);
  const [rolesError, setRolesError] = useState('');
  const [defaultRoleId, setDefaultRoleId] = useWorkspaceDraftState(
    'settings.default-role',
    s.default_role_id || '',
  );
  const [templateUserId, setTemplateUserId] = useWorkspaceDraftState(
    'settings.template-user',
    s.template_user_id || '',
  );
  const [passwordLength, setPasswordLength] = useWorkspaceDraftState(
    'settings.password-length',
    String(s.password_length ?? 12),
  );
  const [excludeAmbiguous, setExcludeAmbiguous] = useWorkspaceDraftState(
    'settings.password-ambiguous',
    s.password_exclude_ambiguous ?? true,
  );
  const [credentialTemplate, setCredentialTemplate] = useWorkspaceDraftState(
    'settings.credential-template',
    s.credential_message_template ?? DEFAULT_CREDENTIAL_MESSAGE_TEMPLATE,
  );
  const namingSettings = (value: Settings): AccountNaming => ({
    account_name_primary: value.account_name_primary ?? '{username}',
    account_name_additional: value.account_name_additional ?? '{username}_{slot}',
    account_name_aliases: value.account_name_aliases ?? [],
  });
  const [accountNaming, setAccountNaming] = useWorkspaceDraftState<AccountNaming>(
    'settings.account-naming',
    namingSettings(s),
  );
  useLayoutEffect(() => {
    if (!latestDirty.current) setAccountNaming(namingSettings(s));
  }, [
    dirty,
    s.account_name_primary,
    s.account_name_additional,
    s.account_name_aliases,
    setAccountNaming,
  ]);
  const [botTemplates, setBotTemplates] = useWorkspaceDraftState<BotMessageTemplates>(
    'settings.bot-message-templates',
    s.bot_message_templates ?? {},
  );
  const [botMessageKind, setBotMessageKind] = useState<BotMessageTemplateId>('job_queued');
  const [subscriptionFormats, setSubscriptionFormats] = useWorkspaceDraftState<
    SubscriptionMessagePattern[]
  >('settings.subscription-message-patterns', s.subscription_message_patterns ?? []);
  const [botMessageRetention, setBotMessageRetention] = useWorkspaceDraftState(
    'settings.bot-message-retention',
    String(s.bot_message_retention_days ?? 30),
  );
  const replacementKey = useRef<HTMLInputElement | null>(null);
  const serviceKeyRequest = useRef<AbortController | null>(null);
  useEffect(() => {
    const keyField = replacementKey.current;
    return () => {
      if (keyField) keyField.value = '';
      serviceKeyRequest.current?.abort();
    };
  }, []);
  // Reconcile a clean workspace cache before the first interaction can freeze it
  // as a draft. Dirty remounts keep their edits, including intentionally empty values.
  useLayoutEffect(() => {
    if (!latestDirty.current) setDefaultRoleId(s.default_role_id || '');
  }, [dirty, s.default_role_id, setDefaultRoleId]);
  useLayoutEffect(() => {
    if (!latestDirty.current) setTemplateUserId(s.template_user_id || '');
  }, [dirty, s.template_user_id, setTemplateUserId]);
  useLayoutEffect(() => {
    if (!latestDirty.current) setPasswordLength(String(s.password_length ?? 12));
  }, [dirty, s.password_length, setPasswordLength]);
  useLayoutEffect(() => {
    if (!latestDirty.current) setExcludeAmbiguous(s.password_exclude_ambiguous ?? true);
  }, [dirty, s.password_exclude_ambiguous, setExcludeAmbiguous]);
  useLayoutEffect(() => {
    if (!latestDirty.current)
      setCredentialTemplate(s.credential_message_template ?? DEFAULT_CREDENTIAL_MESSAGE_TEMPLATE);
  }, [dirty, s.credential_message_template, setCredentialTemplate]);
  useLayoutEffect(() => {
    if (!latestDirty.current) {
      setBotTemplates(s.bot_message_templates ?? {});
      setBotMessageRetention(String(s.bot_message_retention_days ?? 30));
      setSubscriptionFormats(s.subscription_message_patterns ?? []);
    }
  }, [
    dirty,
    s.bot_message_templates,
    s.bot_message_retention_days,
    setBotTemplates,
    setBotMessageRetention,
    s.subscription_message_patterns,
    setSubscriptionFormats,
  ]);
  useLayoutEffect(() => {
    if (latestDirty.current) return;
    setMappings(s.path_mappings || []);
    setMembershipTiers((s.membership_tiers || defaultMembershipTiers).map((tier) => ({ ...tier })));
  }, [dirty, s.path_mappings, s.membership_tiers, setMappings, setMembershipTiers]);
  useLayoutEffect(() => {
    if (latestDirty.current) return;
    setSource(s.new_subscriber_source ?? 'trusted_messages');
    setOnboarding(s.onboarding_roles);
  }, [dirty, s.new_subscriber_source, s.onboarding_roles, setSource, setOnboarding]);
  useEffect(() => {
    const controller = new AbortController();
    void api<{ roles: AccountRole[] }>('/api/account-roles', { signal: controller.signal })
      .then((value) => {
        if (!controller.signal.aborted) setRoles(value.roles);
      })
      .catch(() => {
        if (!controller.signal.aborted)
          setRolesError('Account roles could not be loaded. Refresh before changing the default.');
      });
    return () => controller.abort();
  }, [api]);
  const jfUsers = users.jellyfin.filter(
    (user) => !user.Policy?.IsAdministrator && !user.Policy?.IsDisabled,
  );
  const invite = safeUrl(s.bot_invite_url);
  let credentialPreview = '';
  let credentialPreviewError = '';
  try {
    credentialPreview = renderCredentialMessage(credentialTemplate, {
      username: 'example_user',
      password: 'B7mQ4rX9sT6v',
      server_url: 'https://jellyfin.example.com',
    });
  } catch (error) {
    credentialPreviewError =
      error instanceof Error ? error.message : 'Enter a valid credential message template.';
  }
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pendingSave || changing.current || serviceKeyRequest.current) return;
    changing.current = true;
    const version = ++requestVersion.current;
    const form = event.currentTarget;
    if (replacementKey.current) replacementKey.current.value = '';
    setBusy('save');
    try {
      const data: Record<string, unknown> = {};
      new FormData(form).forEach((value, key) => {
        data[key] = String(value).trim();
      });
      toggleNames.forEach((key) => {
        data[key] = (form.elements.namedItem(key) as HTMLInputElement).checked;
      });
      const base = draftBase ?? s;
      if (mee6) {
        const enabled = data.mee6_delivery === 'on';
        // Preserve independent flags on unrelated saves, including configurations set by API.
        const untouched =
          base.new_subscriber_source === 'mee6_roles' &&
          enabled === (base.auto_provision && !!base.auto_create_new_subscribers);
        data.auto_provision = untouched ? base.auto_provision : enabled;
        data.auto_create_new_subscribers = untouched ? !!base.auto_create_new_subscribers : enabled;
      }
      delete data.mee6_delivery;
      if (mee6 && onboarding) {
        const tiers = onboarding.tiers.filter((row) =>
          membershipTiers.some((tier) => tier.id === row.tier_id),
        );
        if (onboarding.guild_id !== data.discord_guild_id) {
          selectTab('automation', 'rules');
          throw new Error('Clear role choices and pause delivery before changing Discord servers.');
        }
        if (!onboarding.verified_role_id || !onboarding.tos_role_id || !tiers.length) {
          selectTab('automation', 'rules');
          throw new Error('Choose both required Discord roles and at least one paid tier role.');
        }
        data.onboarding_roles = { ...onboarding, tiers };
      } else if (
        mee6 &&
        (data.auto_provision || data.auto_create_new_subscribers || data.auto_disable)
      ) {
        selectTab('automation', 'rules');
        throw new Error('Choose both required Discord roles and at least one paid tier role.');
      } else if (!onboarding && base.onboarding_roles) {
        data.onboarding_roles = null;
      }
      if (!/^\d+$/.test(passwordLength)) {
        revealField(form.querySelector('#setting-password_length'));
        throw new Error('Password length must be a whole number from 12 to 64.');
      }
      data.password_length = Number(passwordLength);
      if (Number(passwordLength) < 12 || Number(passwordLength) > 64) {
        revealField(form.querySelector('#setting-password_length'));
        throw new Error('Password length must be a whole number from 12 to 64.');
      }
      data.password_exclude_ambiguous = excludeAmbiguous;
      try {
        validateCredentialMessageTemplate(credentialTemplate);
      } catch (error) {
        revealField(form.querySelector('#setting-credential_message_template'));
        throw error;
      }
      data.credential_message_template = credentialTemplate;
      const cleanNaming = {
        ...accountNaming,
        account_name_aliases: (accountNaming.account_name_aliases ?? [])
          .map((line) => line.trim())
          .filter(Boolean),
      };
      try {
        validateAccountNaming(cleanNaming);
      } catch (error) {
        selectTab('accounts', 'naming');
        throw error;
      }
      Object.assign(data, cleanNaming);
      try {
        validateBotMessageTemplates(botTemplates);
      } catch (error) {
        for (const [id, value] of Object.entries(botTemplates)) {
          if (!Object.hasOwn(BOT_MESSAGE_CATALOG, id)) continue;
          try {
            validateBotMessageTemplate(id as BotMessageTemplateId, value);
          } catch {
            setBotMessageKind(id as BotMessageTemplateId);
            break;
          }
        }
        selectTab('discord', 'messages');
        revealField(form.querySelector('#setting-bot_message_templates'));
        throw error;
      }
      data.bot_message_templates = botTemplates;
      try {
        validateSubscriptionMessagePatterns(subscriptionFormats);
      } catch (error) {
        selectTab('discord', 'messages');
        const invalid = subscriptionFormats.findIndex((row) => {
          try {
            validateSubscriptionMessagePatterns([row]);
            return false;
          } catch {
            return true;
          }
        });
        revealField(form.querySelector(`#subscription-format-text-${Math.max(0, invalid)}`));
        throw error;
      }
      data.subscription_message_patterns = subscriptionFormats;
      if (!/^\d+$/.test(botMessageRetention) || Number(botMessageRetention) > 3650) {
        revealField(form.querySelector('#setting-bot_message_retention_days'));
        throw new Error('Bot message retention must be a whole number from 0 to 3650 days.');
      }
      data.bot_message_retention_days = Number(botMessageRetention);
      data.path_mappings = mappings
        .map((row) => ({ source: row.source.trim(), target: row.target.trim() }))
        .filter((row) => row.source || row.target);
      if ((data.path_mappings as typeof mappings).some((row) => !row.source || !row.target)) {
        const index = mappings.findIndex((row) => !!row.source.trim() !== !!row.target.trim());
        revealField(
          form.querySelectorAll<HTMLInputElement>('[aria-label="Emby path prefix"]')[index] || null,
        );
        throw new Error('Each path mapping needs both an Emby prefix and a Jellyfin prefix.');
      }
      data.membership_tiers = membershipTiers.map((tier) => ({
        id: tier.id.trim(),
        name: tier.name.trim(),
        plan_name: tier.plan_name.trim(),
        account_limit: tier.account_limit,
      }));
      if (!membershipTiers.length) {
        selectTab('automation', 'tiers');
        throw new Error('Configure at least one membership tier.');
      }
      if (
        new Set(membershipTiers.map((tier) => tier.id.trim().toLowerCase())).size !==
        membershipTiers.length
      ) {
        revealField(form.querySelector('#membership-tier-id-0'));
        throw new Error('Each membership tier needs a unique stable ID.');
      }
      if (
        new Set(membershipTiers.map((tier) => tier.plan_name.trim().toLowerCase())).size !==
        membershipTiers.length
      ) {
        revealField(form.querySelector('#membership-tier-plan-0'));
        throw new Error('Each membership tier needs a unique subscription plan name.');
      }
      const invalid = [
        ...form.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(
          'input, select, textarea',
        ),
      ].find((element) => element.willValidate && !element.checkValidity());
      if (invalid) {
        revealField(invalid);
        notify(invalid.validationMessage || 'Check the highlighted setting.', true);
        return;
      }
      const revisions = base.field_revisions;
      const originalValues: Record<string, unknown> = {
        default_role_id: '',
        password_length: 12,
        password_exclude_ambiguous: true,
        credential_message_template: DEFAULT_CREDENTIAL_MESSAGE_TEMPLATE,
        bot_message_templates: {},
        bot_message_retention_days: 30,
        subscription_message_patterns: [],
        membership_tiers: defaultMembershipTiers,
        auto_create_new_subscribers: false,
        new_subscriber_source: 'trusted_messages',
        ...namingSettings(base),
        ...base,
        emby_api_key: '',
        jellyfin_api_key: '',
        discord_bot_token: '',
      };
      const changes = Object.fromEntries(
        Object.entries(data).filter(
          ([key, value]) => JSON.stringify(value) !== JSON.stringify(originalValues[key]),
        ),
      );
      const expectedRevisions = Object.fromEntries(
        Object.keys(changes).map((key) => [key, revisions?.[key] ?? '0']),
      );
      const authorityChanges = Object.fromEntries(
        cutoverFields
          .filter((field) => Object.hasOwn(changes, field))
          .map((field) => [field, changes[field]]),
      );
      let authorityToken: string | undefined;
      if (revisions && Object.keys(authorityChanges).length) {
        const review = await api<AuthorityCutover>('/api/discord/authority/review', {
          method: 'POST',
          body: authorityChanges,
          signal: AbortSignal.timeout(15_000),
        });
        if (!mounted.current || requestVersion.current !== version) return;
        if (review.affected.length) {
          const approved = await new Promise<boolean>((resolve) => {
            cutoverDecision.current = resolve;
            setCutover(review);
          });
          if (!approved || !mounted.current || requestVersion.current !== version) return;
          authorityToken = review.review_token;
        }
      }
      await api('/api/settings', {
        method: 'PUT',
        body: revisions
          ? {
              changes,
              expected_revisions: expectedRevisions,
              ...(authorityToken ? { authority_review_token: authorityToken } : {}),
            }
          : data,
        signal: AbortSignal.timeout(30_000),
      });
      if (!mounted.current || requestVersion.current !== version) return;
      setConflictingRevisions({});
      setDirty(false);
      notify('Settings saved. Your connections are ready to test.');
      await refresh();
    } catch (error) {
      if (mounted.current && requestVersion.current === version) {
        const conflict =
          error instanceof Error
            ? (error.cause as
                { conflicts?: string[]; field_revisions?: Record<string, string> } | undefined)
            : undefined;
        if (conflict?.conflicts?.length && conflict.field_revisions)
          setConflictingRevisions(conflict.field_revisions);
        notify(error instanceof Error ? error.message : 'Settings could not be saved.', true);
      }
    } finally {
      if (requestVersion.current === version) {
        changing.current = false;
        if (mounted.current) setBusy('');
      }
    }
  }
  async function test() {
    if (pendingSave || changing.current || serviceKeyRequest.current) return;
    changing.current = true;
    const version = ++requestVersion.current;
    setBusy('test');
    try {
      const result = await api<Connections | { connections: Connections }>(
        '/api/connections/test',
        { method: 'POST', body: {} },
      );
      if (!mounted.current || requestVersion.current !== version) return;
      const connections = 'connections' in result ? result.connections : result;
      setTested(connections);
      const failed = Object.values(connections).some(
        (connection) =>
          !!connection.error ||
          (!!(connection.configured || connection.enabled) && !connection.connected),
      );
      notify(
        failed
          ? 'Connection test finished. Some saved connections need attention.'
          : 'Connection test finished. Saved connections are ready.',
        failed,
      );
    } catch (error) {
      if (mounted.current && requestVersion.current === version)
        notify(error instanceof Error ? error.message : 'Connection test failed.', true);
    } finally {
      if (requestVersion.current === version) {
        changing.current = false;
        if (mounted.current) setBusy('');
      }
    }
  }
  async function replaceServiceKey() {
    if (pendingSave || serviceKeyRequest.current || changing.current) return;
    const apiKey = replacementKey.current?.value.trim() || '';
    if (replacementKey.current) replacementKey.current.value = '';
    if (!apiKey) {
      notify('Enter a new Jellyfin API key first.', true);
      return;
    }
    const controller = new AbortController();
    serviceKeyRequest.current = controller;
    setBusy('service-key');
    try {
      await api<Settings>('/api/auth/service-key', {
        method: 'POST',
        body: { api_key: apiKey },
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      notify('Jellyfin API key replaced.');
      await refresh();
    } catch (error) {
      if (controller.signal.aborted) return;
      notify(
        error instanceof Error ? error.message : 'The Jellyfin API key could not be replaced.',
        true,
      );
    } finally {
      if (serviceKeyRequest.current === controller) serviceKeyRequest.current = null;
      if (!controller.signal.aborted) setBusy('');
    }
  }
  return (
    <div className="page-stack settings-focus">
      {cutover && <AuthorityCutoverDialog review={cutover} finish={finishCutover} />}
      {!embedded && (
        <Heading
          title="Settings"
          description="Manage connections, account defaults, and automation one section at a time."
        />
      )}
      <UserWarnings users={users} />
      {pendingSave && busy !== 'save' && (
        <Callout title="A settings save is still in progress.">
          You can keep editing this draft. Wait for the earlier request to finish before saving
          another change; this draft has not been submitted.
        </Callout>
      )}
      {!!Object.keys(conflictingRevisions).length && (
        <Callout warning title="Another save changed these settings.">
          <p>
            {Object.keys(conflictingRevisions)
              .map((field) => field.replaceAll('_', ' '))
              .join(', ')}
          </p>
          <div className="button-row">
            <button
              type="button"
              className="btn btn-quiet"
              disabled={!!busy || pendingSave}
              onClick={() => {
                setDirty(false);
                setConflictingRevisions({});
                void refresh();
              }}
            >
              Discard settings draft
            </button>
            <button
              type="button"
              className="btn btn-quiet"
              disabled={!!busy || pendingSave}
              onClick={() => {
                setDraftBase({
                  ...(draftBase ?? s),
                  field_revisions: {
                    ...(draftBase ?? s).field_revisions,
                    ...conflictingRevisions,
                  },
                });
                setConflictingRevisions({});
              }}
            >
              Keep my edits
            </button>
          </div>
        </Callout>
      )}

      <Tabs
        id="settings"
        label="Settings sections"
        tabs={settingsTabs}
        value={activeTab}
        onChange={selectTab}
      />
      <SettingsDraftDirty.Provider value={{ dirty, latest: latestDirty }}>
        <form
          id="settings-form"
          hidden={activeTab === 'activity' || activeTab === 'history' || activeTab === 'stripe'}
          noValidate
          onSubmit={save}
          onChangeCapture={(event) => {
            if (
              ![
                'replacement-jellyfin-api-key',
                'membership-tier-editor',
                'bot-message-kind',
                'subscription-format-example',
              ].includes(event.target.id)
            )
              setDirty(true);
          }}
        >
          <fieldset className="settings-fields" disabled={busy === 'save'}>
            <div
              className="view-toolbar settings-save-bar"
              hidden={activeTab === 'history' || activeTab === 'activity'}
            >
              <p className="section-note">
                {dirty
                  ? 'Unsaved changes · save all settings together.'
                  : 'Changes across tabs save together. Secrets stay private.'}
              </p>
              <div className="button-row">
                <button
                  className="btn btn-quiet"
                  type="button"
                  onClick={test}
                  aria-busy={busy === 'test'}
                  disabled={!!busy || pendingSave}
                >
                  {busy === 'test' ? <span className="spinner" /> : <Icon name="refresh" />}
                  {busy === 'test' ? 'Testing…' : 'Test saved connections'}
                </button>
                <button
                  className="btn btn-primary"
                  type="submit"
                  disabled={demo || !!busy || pendingSave}
                >
                  {busy === 'save' ? <span className="spinner" /> : <Icon name="check" />}
                  {busy === 'save' ? 'Saving…' : 'Save settings'}
                </button>
              </div>
            </div>
            {tested && activeTab !== 'history' && activeTab !== 'activity' && (
              <section className="panel connection-test-results">
                <div className="panel-header">
                  <h2>Saved connection test</h2>
                </div>
                <ConnectionRows connections={tested} />
              </section>
            )}
            <TabPanel id="settings" tabId="media" active={activeTab === 'media'}>
              <section
                className="settings-group"
                data-settings-main="media"
                aria-label="Media servers"
              >
                <Tabs
                  id="settings-servers"
                  label="Media server settings"
                  tabs={[
                    { id: 'emby', label: 'Emby' },
                    { id: 'jellyfin', label: 'Jellyfin' },
                    { id: 'paths', label: 'Path mapping' },
                  ]}
                  value={serverTab}
                  onChange={setServerTab}
                />
                <TabPanel id="settings-servers" tabId="emby" active={serverTab === 'emby'}>
                  <section
                    className="settings-group"
                    data-settings-main="media"
                    data-settings-sub="emby"
                  >
                    <Section
                      icon="emby"
                      title="Emby · source server"
                      description="Where your existing users and watch history live."
                    >
                      <div className="field-row">
                        <Field
                          name="emby_url"
                          label="Server URL"
                          value={s.emby_url}
                          type="url"
                          placeholder="http://emby:8096"
                          hint="Use a URL reachable from the Jellyport container."
                        />
                        <Field
                          name="emby_api_key"
                          label="API key"
                          type="password"
                          secret
                          saved={s.emby_api_key_set}
                          hint="Generate a key in Emby Dashboard → API Keys."
                        />
                      </div>
                    </Section>
                  </section>
                </TabPanel>
                <TabPanel id="settings-servers" tabId="jellyfin" active={serverTab === 'jellyfin'}>
                  <section
                    className="settings-group"
                    data-settings-main="media"
                    data-settings-sub="jellyfin"
                  >
                    <Section
                      icon="jellyfin"
                      title="Jellyfin · destination server"
                      description="The new home for your community."
                    >
                      <div className="form-stack">
                        <div className="field-row">
                          <Field
                            name="jellyfin_url"
                            label="Server URL"
                            value={s.jellyfin_url}
                            type="url"
                            placeholder="http://jellyfin:8096"
                            readOnly={s.jellyfin_auth_managed}
                            hint={
                              s.jellyfin_auth_managed
                                ? 'Linked during setup. Jellyfin also verifies administrator sign-in.'
                                : 'Used by Jellyport to reach the Jellyfin API.'
                            }
                          />
                          {s.jellyfin_auth_managed ? (
                            <div className="field">
                              <label htmlFor="replacement-jellyfin-api-key">
                                Replacement Jellyfin API key
                              </label>
                              <input
                                ref={replacementKey}
                                id="replacement-jellyfin-api-key"
                                type="password"
                                autoComplete="new-password"
                                spellCheck={false}
                                placeholder="Paste a newly created API key"
                                disabled={!!busy || demo || pendingSave}
                              />
                              <button
                                className="btn btn-small btn-quiet"
                                type="button"
                                onClick={() => void replaceServiceKey()}
                                disabled={!!busy || demo || pendingSave}
                              >
                                <Icon name="refresh" />
                                {busy === 'service-key'
                                  ? 'Replacing key…'
                                  : 'Replace Jellyfin API key'}
                              </button>
                              <small>
                                Create a key in Jellyfin Dashboard → Advanced → API Keys. We
                                recommend naming it Jellyport; any name works. The saved key is
                                never displayed.
                              </small>
                            </div>
                          ) : (
                            <Field
                              name="jellyfin_api_key"
                              label="API key"
                              type="password"
                              secret
                              saved={s.jellyfin_api_key_set}
                              hint="Generate a key in Jellyfin Dashboard → Advanced → API Keys."
                            />
                          )}
                        </div>
                        <Field
                          name="jellyfin_public_url"
                          label="Public sign-in URL"
                          value={s.jellyfin_public_url}
                          type="url"
                          optional
                          placeholder="https://jellyfin.example.com"
                          hint="Include this address in the user’s credential message."
                        />
                      </div>
                    </Section>
                  </section>
                </TabPanel>
                <TabPanel id="settings-servers" tabId="paths" active={serverTab === 'paths'}>
                  <section
                    className="settings-group"
                    data-settings-main="media"
                    data-settings-sub="paths"
                  >
                    <Section
                      title="Media path mapping"
                      description="Help Jellyport match media when your servers use different root paths."
                    >
                      <div className="path-header">
                        <div>
                          <h4>Path prefixes</h4>
                          <p>
                            Map an Emby prefix to the equivalent Jellyfin prefix. Provider IDs are
                            matched first.
                          </p>
                        </div>
                        <button
                          className="btn btn-small btn-quiet"
                          type="button"
                          onClick={() => {
                            setDirty(true);
                            setMappings((rows) => [...rows, { source: '', target: '' }]);
                          }}
                        >
                          <Icon name="plus" />
                          Add mapping
                        </button>
                      </div>
                      <div id="path-mappings">
                        {mappings.map((mapping, index) => (
                          <div className="path-map" key={index}>
                            <input
                              aria-label="Emby path prefix"
                              value={mapping.source}
                              onChange={(event) =>
                                setMappings((rows) =>
                                  rows.map((row, i) =>
                                    i === index ? { ...row, source: event.target.value } : row,
                                  ),
                                )
                              }
                              placeholder="Emby: /mnt/media"
                            />
                            <Icon name="arrow" />
                            <input
                              aria-label="Jellyfin path prefix"
                              value={mapping.target}
                              onChange={(event) =>
                                setMappings((rows) =>
                                  rows.map((row, i) =>
                                    i === index ? { ...row, target: event.target.value } : row,
                                  ),
                                )
                              }
                              placeholder="Jellyfin: /media"
                            />
                            <button
                              className="icon-button"
                              type="button"
                              onClick={() => {
                                setDirty(true);
                                setMappings((rows) => rows.filter((_, i) => i !== index));
                              }}
                              aria-label="Remove path mapping"
                            >
                              <Icon name="trash" />
                            </button>
                          </div>
                        ))}
                      </div>
                      <p className="subtle text-tiny mt-13">
                        Example: /mnt/emby/media → /media. Leave empty when paths already match.
                      </p>
                    </Section>
                  </section>
                </TabPanel>
              </section>
            </TabPanel>
            <TabPanel id="settings" tabId="accounts" active={activeTab === 'accounts'}>
              <section
                className="settings-group"
                data-settings-main="accounts"
                aria-label="Account defaults"
              >
                <Tabs
                  id="settings-account-defaults"
                  label="Account default settings"
                  tabs={[
                    { id: 'permissions', label: 'Permissions' },
                    { id: 'passwords', label: 'Passwords & messages' },
                    { id: 'naming', label: 'Account naming' },
                  ]}
                  value={accountTab}
                  onChange={setAccountTab}
                />
                <TabPanel
                  id="settings-account-defaults"
                  tabId="naming"
                  active={accountTab === 'naming'}
                >
                  <section data-settings-main="accounts" data-settings-sub="naming">
                    <AccountNamingPanel
                      value={accountNaming}
                      onChange={(value) => {
                        setDirty(true);
                        setAccountNaming(value);
                      }}
                    />
                  </section>
                </TabPanel>
                <TabPanel
                  id="settings-account-defaults"
                  tabId="permissions"
                  active={accountTab === 'permissions'}
                >
                  <section
                    className="settings-group"
                    data-settings-main="accounts"
                    data-settings-sub="permissions"
                  >
                    <Section
                      title="New account permissions"
                      description="Choose the role or fallback account used to configure new Jellyfin users."
                    >
                      <div className="form-stack">
                        <div className="field-row">
                          <div className="field">
                            <label htmlFor="setting-default_role_id">Default account role</label>
                            <select
                              id="setting-default_role_id"
                              name="default_role_id"
                              value={defaultRoleId}
                              onChange={(event) => setDefaultRoleId(event.target.value)}
                            >
                              <option value="">Use fallback template</option>
                              {roles.map((role) => (
                                <option key={role.id} value={role.id}>
                                  {role.name}
                                </option>
                              ))}
                              {defaultRoleId &&
                                !roles.some((role) => role.id === defaultRoleId) && (
                                  <option value={defaultRoleId}>
                                    {defaultRoleId === s.default_role_id
                                      ? 'Saved default role'
                                      : 'Draft role · refresh to verify'}
                                  </option>
                                )}
                            </select>
                            <small>
                              {!embedded && (
                                <button
                                  type="button"
                                  className="text-button"
                                  onClick={() => navigateWorkspace({ page: 'roles' })}
                                >
                                  Create and update account roles
                                </button>
                              )}{' '}
                              The default applies only to new accounts and inspected
                              incomplete-account recovery. Existing migrations keep current
                              permissions and preferences.
                            </small>
                            {rolesError && <small role="alert">{rolesError}</small>}
                          </div>
                          <div className="field">
                            <label htmlFor="setting-template_user_id">Fallback template user</label>
                            <select
                              id="setting-template_user_id"
                              name="template_user_id"
                              value={templateUserId}
                              onChange={(event) => setTemplateUserId(event.target.value)}
                            >
                              <option value="">No fallback template</option>
                              {jfUsers.map((user) => (
                                <option key={user.Id} value={user.Id}>
                                  {user.Name}
                                </option>
                              ))}
                              {templateUserId &&
                                !jfUsers.some((user) => user.Id === templateUserId) && (
                                  <option value={templateUserId}>
                                    Saved template · reconnect to view name
                                  </option>
                                )}
                            </select>
                            <small>
                              New accounts copy this user’s permissions. Existing Jellyfin accounts
                              keep their current policy.
                            </small>
                          </div>
                        </div>
                        <div className="support-note">
                          A default account role takes priority over the fallback template. Role
                          settings are saved in Jellyport and do not depend on the source account
                          remaining available.
                        </div>
                      </div>
                    </Section>
                  </section>
                </TabPanel>
                <TabPanel
                  id="settings-account-defaults"
                  tabId="passwords"
                  active={accountTab === 'passwords'}
                >
                  <section
                    className="settings-group"
                    data-settings-main="accounts"
                    data-settings-sub="passwords"
                  >
                    <Section
                      title="New account passwords and messages"
                      description="Choose easy-to-type passwords and the message you copy or send privately to new users."
                    >
                      <div className="form-stack">
                        <div className="field-row">
                          <div className="field">
                            <label htmlFor="setting-password_length">
                              Generated password length
                            </label>
                            <input
                              id="setting-password_length"
                              name="password_length"
                              type="number"
                              min={12}
                              max={64}
                              step={1}
                              inputMode="numeric"
                              value={passwordLength}
                              onChange={(event) => setPasswordLength(event.target.value)}
                            />
                            <small>
                              12–64 characters, using uppercase letters, lowercase letters, and
                              numbers. No special characters. Changes apply to new passwords;
                              existing accounts keep theirs.
                            </small>
                          </div>
                          <div className="toggle-row">
                            <div>
                              <label
                                htmlFor="setting-password_exclude_ambiguous"
                                className="switch-label"
                              >
                                Avoid ambiguous characters
                              </label>
                              <p className="muted text-tiny mt-4">
                                Exclude 0, O, o, 1, I, i, l, and L to make passwords easier to read
                                and type.
                              </p>
                            </div>
                            <label className="toggle">
                              <input
                                id="setting-password_exclude_ambiguous"
                                name="password_exclude_ambiguous"
                                type="checkbox"
                                checked={excludeAmbiguous}
                                onChange={(event) => setExcludeAmbiguous(event.target.checked)}
                              />
                              <span className="toggle-track" />
                            </label>
                          </div>
                        </div>
                        <div className="form-stack">
                          <div className="field">
                            <label htmlFor="setting-credential_message_template">
                              New account message
                            </label>
                            <textarea
                              id="setting-credential_message_template"
                              name="credential_message_template"
                              rows={9}
                              maxLength={MAX_CREDENTIAL_MESSAGE_TEMPLATE_LENGTH}
                              value={credentialTemplate}
                              onChange={(event) => setCredentialTemplate(event.target.value)}
                              aria-describedby="credential-template-help"
                            />
                            <small id="credential-template-help">
                              Plain text, up to{' '}
                              {MAX_CREDENTIAL_MESSAGE_TEMPLATE_LENGTH.toLocaleString()} characters.
                              Include each placeholder: <code>{'{username}'}</code>,{' '}
                              <code>{'{password}'}</code>, and <code>{'{server_url}'}</code>. Use
                              this message when copying credentials and for private Discord
                              delivery.
                            </small>
                            <button
                              className="btn btn-small btn-quiet"
                              type="button"
                              onClick={() => {
                                setDirty(true);
                                setCredentialTemplate(DEFAULT_CREDENTIAL_MESSAGE_TEMPLATE);
                              }}
                            >
                              Reset message to default
                            </button>
                          </div>
                          <details className="help-disclosure">
                            <summary>Preview new account message</summary>
                            <div
                              className="inline-panel form-stack"
                              aria-label="New account message preview"
                            >
                              <strong>Message preview · fictional example</strong>
                              <p className="text-tiny">
                                This preview uses example credentials only.
                              </p>
                              {credentialPreviewError ? (
                                <p role="alert">{credentialPreviewError}</p>
                              ) : (
                                <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                                  {credentialPreview}
                                </div>
                              )}
                            </div>
                          </details>
                        </div>
                      </div>
                    </Section>
                  </section>
                </TabPanel>
              </section>
            </TabPanel>
            <TabPanel id="settings" tabId="discord" active={activeTab === 'discord'}>
              <section
                className="settings-group"
                data-settings-main="discord"
                aria-label="Discord & access"
              >
                <Tabs
                  id="settings-bot"
                  label="Discord settings"
                  tabs={[
                    { id: 'connection', label: 'Bot connection' },
                    { id: 'alerts', label: 'Private alerts & commands' },
                    { id: 'messages', label: 'Messages' },
                  ]}
                  value={discordTab}
                  onChange={setDiscordTab}
                />
                <TabPanel id="settings-bot" tabId="connection" active={discordTab === 'connection'}>
                  <section
                    className="settings-group"
                    data-settings-main="discord"
                    data-settings-sub="connection"
                  >
                    <Section
                      icon="discord"
                      title="Discord · optional"
                      description="Create accounts by command and deliver credentials privately."
                    >
                      <div className="form-stack">
                        <Toggle
                          name="discord_enabled"
                          label="Enable Discord bot"
                          description="The bot needs a token, a server, and an authorized admin role."
                          checked={s.discord_enabled}
                        />
                        <div className="field-row">
                          <Field
                            name="discord_bot_token"
                            label="Bot token"
                            type="password"
                            secret
                            saved={s.discord_bot_token_set}
                            hint="Stored on the server. Leaving this blank keeps your existing token."
                          />
                          <Field
                            name="discord_application_id"
                            label="Application ID"
                            value={s.discord_application_id}
                            numeric
                            placeholder="Discord application ID"
                            hint="Used to generate the bot invite link."
                          />
                        </div>
                        <div className="field-row">
                          <Field
                            name="discord_guild_id"
                            label="Discord server ID"
                            value={s.discord_guild_id}
                            numeric
                            placeholder="Server ID"
                          />
                          <Field
                            name="discord_admin_role_id"
                            label="Authorized admin role ID"
                            value={s.discord_admin_role_id}
                            numeric
                            placeholder="Role ID"
                            hint="Only this role and server administrators can run admin commands."
                          />
                        </div>
                        <Field
                          name="discord_member_role_id"
                          label="Active membership role ID"
                          value={s.discord_member_role_id}
                          numeric
                          optional
                          placeholder="Role granted to active subscribers"
                          hint="Links subscription access to a Discord role. Its removal can be treated as expiration when role events are enabled."
                        />
                        {invite ? (
                          <div>
                            <a
                              className="btn btn-quiet"
                              href={invite}
                              target="_blank"
                              rel="noopener noreferrer"
                            >
                              <Icon name="discord" />
                              Invite bot to your server
                            </a>
                          </div>
                        ) : (
                          <p className="subtle text-tiny">
                            Save your application ID to generate an invite link.
                          </p>
                        )}
                        <details className="help-disclosure">
                          <summary>Bot setup instructions</summary>
                          <div className="support-note">
                            Enable Developer Mode in Discord to copy user, server, channel, and role
                            IDs. Create your bot in the{' '}
                            <a
                              href="https://discord.com/developers/applications"
                              target="_blank"
                              rel="noopener noreferrer"
                            >
                              Discord Developer Portal
                            </a>
                            . Enable Server Members intent for role events, Stripe membership, or
                            automatic organization roles. Message Content intent is needed only for
                            optional trusted message events.
                          </div>
                        </details>
                      </div>
                    </Section>
                    {!demo && s.discord_enabled && (
                      <DiscordAuthorityPanel api={api} notify={notify} />
                    )}
                  </section>
                </TabPanel>
                <TabPanel id="settings-bot" tabId="alerts" active={discordTab === 'alerts'}>
                  <section
                    className="settings-group"
                    data-settings-main="discord"
                    data-settings-sub="alerts"
                  >
                    <AdminAlertsPanel api={api} notify={notify} demo={demo} />
                    <details className="help-disclosure">
                      <summary>Account and migration commands</summary>
                      <div className="discord-commands">
                        <h4>Bot commands</h4>
                        <div className="command-row">
                          <code>/jellyport create user:@member tier:brigantine</code>
                          <p>
                            Provision every account included in the selected tier and deliver new
                            credentials privately. Omit tier to use the member’s saved tier or
                            Sloop.
                          </p>
                        </div>
                        <div className="command-row">
                          <code>/jellyport migrate user:@member emby_username:alex</code>
                          <p>
                            Migrate an Emby account and link the member. New links require matching
                            usernames.
                          </p>
                        </div>
                        <div className="command-row">
                          <code>/jellyport status job_id:…</code>
                          <p>Check the result of an account or migration operation.</p>
                        </div>
                      </div>
                    </details>
                  </section>
                </TabPanel>
                <TabPanel id="settings-bot" tabId="messages" active={discordTab === 'messages'}>
                  <section
                    className="settings-group"
                    data-settings-main="discord"
                    data-settings-sub="messages"
                  >
                    <BotMessagesSettings
                      templates={botTemplates}
                      change={setBotTemplates}
                      selected={botMessageKind}
                      select={setBotMessageKind}
                      retention={botMessageRetention}
                      changeRetention={setBotMessageRetention}
                      reset={() => {
                        setDirty(true);
                        setBotTemplates((current) => {
                          const next = { ...current };
                          delete next[botMessageKind];
                          return next;
                        });
                      }}
                    />
                    <SubscriptionMessageFormats
                      formats={subscriptionFormats}
                      change={(value) => {
                        setDirty(true);
                        setSubscriptionFormats(value);
                      }}
                    />
                  </section>
                </TabPanel>
              </section>
            </TabPanel>
            <TabPanel id="settings" tabId="automation" active={activeTab === 'automation'}>
              <section
                className="settings-group"
                data-settings-main="automation"
                aria-label="Membership automation"
              >
                <Tabs
                  id="settings-membership"
                  label="Membership automation settings"
                  tabs={[
                    { id: 'tiers', label: 'Membership tiers' },
                    { id: 'rules', label: 'Automation rules' },
                  ]}
                  value={automationTab}
                  onChange={setAutomationTab}
                />
                <TabPanel id="settings-membership" tabId="tiers" active={automationTab === 'tiers'}>
                  <section
                    className="settings-group"
                    data-settings-main="automation"
                    data-settings-sub="tiers"
                  >
                    <Section
                      title="Membership tiers"
                      description="Set the number of accounts included in each subscription plan."
                    >
                      <div className="form-stack">
                        <details className="help-disclosure">
                          <summary>How tier matching and allowances work</summary>
                          <p className="muted text-small">
                            All account slots belong to one Discord member. Trusted subscription
                            messages match the plan name exactly. Keep saved tier IDs stable so
                            existing memberships remain associated with their plan.
                          </p>
                        </details>
                        <div className="view-toolbar">
                          <div className="field">
                            <label htmlFor="membership-tier-editor">Edit membership tier</label>
                            <select
                              id="membership-tier-editor"
                              value={selectedTier}
                              onChange={(event) => setSelectedTier(Number(event.target.value))}
                            >
                              {membershipTiers.map((tier, index) => (
                                <option key={index} value={index}>
                                  {tier.name || `New tier ${index + 1}`}
                                </option>
                              ))}
                            </select>
                          </div>
                          <button
                            className="btn btn-small btn-quiet"
                            type="button"
                            disabled={membershipTiers.length >= 20}
                            onClick={() => {
                              setDirty(true);
                              setSelectedTier(membershipTiers.length);
                              setMembershipTiers((rows) => [
                                ...rows,
                                { id: '', name: '', plan_name: '', account_limit: 1 },
                              ]);
                            }}
                          >
                            <Icon name="plus" /> Add tier
                          </button>
                        </div>
                        {membershipTiers.map((tier, index) => (
                          <fieldset
                            className="membership-tier-fields"
                            key={index}
                            data-settings-tier={index}
                            hidden={selectedTier !== index}
                          >
                            <legend>Tier {index + 1}</legend>
                            <div className="field-row">
                              <div className="field">
                                <label htmlFor={`membership-tier-id-${index}`}>
                                  Stable tier ID
                                </label>
                                <input
                                  id={`membership-tier-id-${index}`}
                                  value={tier.id}
                                  required
                                  maxLength={64}
                                  pattern="[A-Za-z0-9][A-Za-z0-9_-]{0,63}"
                                  autoComplete="off"
                                  onChange={(event) =>
                                    setMembershipTiers((rows) =>
                                      rows.map((row, i) =>
                                        i === index ? { ...row, id: event.target.value } : row,
                                      ),
                                    )
                                  }
                                />
                              </div>
                              <div className="field">
                                <label htmlFor={`membership-tier-name-${index}`}>Tier name</label>
                                <input
                                  id={`membership-tier-name-${index}`}
                                  value={tier.name}
                                  required
                                  maxLength={64}
                                  autoComplete="off"
                                  onChange={(event) =>
                                    setMembershipTiers((rows) =>
                                      rows.map((row, i) =>
                                        i === index ? { ...row, name: event.target.value } : row,
                                      ),
                                    )
                                  }
                                />
                              </div>
                            </div>
                            <div className="field-row">
                              <div className="field">
                                <label htmlFor={`membership-tier-plan-${index}`}>
                                  Subscription plan name
                                </label>
                                <input
                                  id={`membership-tier-plan-${index}`}
                                  value={tier.plan_name}
                                  required
                                  maxLength={100}
                                  autoComplete="off"
                                  onChange={(event) =>
                                    setMembershipTiers((rows) =>
                                      rows.map((row, i) =>
                                        i === index
                                          ? { ...row, plan_name: event.target.value }
                                          : row,
                                      ),
                                    )
                                  }
                                />
                              </div>
                              <div className="field">
                                <label htmlFor={`membership-tier-limit-${index}`}>
                                  Account allowance
                                </label>
                                <select
                                  id={`membership-tier-limit-${index}`}
                                  value={tier.account_limit}
                                  onChange={(event) =>
                                    setMembershipTiers((rows) =>
                                      rows.map((row, i) =>
                                        i === index
                                          ? { ...row, account_limit: Number(event.target.value) }
                                          : row,
                                      ),
                                    )
                                  }
                                >
                                  <option value={1}>1 account</option>
                                  <option value={2}>2 accounts</option>
                                  <option value={3}>3 accounts</option>
                                </select>
                              </div>
                            </div>
                            <button
                              className="btn btn-small btn-quiet"
                              type="button"
                              disabled={membershipTiers.length === 1}
                              aria-label={`Remove tier ${tier.name || index + 1}`}
                              onClick={() => {
                                setDirty(true);
                                setMembershipTiers((rows) => rows.filter((_, i) => i !== index));
                                setSelectedTier(Math.max(0, index - 1));
                              }}
                            >
                              Remove tier
                            </button>
                          </fieldset>
                        ))}
                        <div className="support-note">
                          Saving tier definitions does not change existing accounts. Review and
                          apply a member’s tier on Memberships. A downgrade disables extras and
                          keeps their data; a later upgrade restores the same Jellyport-disabled
                          accounts.
                        </div>
                      </div>
                    </Section>
                  </section>
                </TabPanel>
                <TabPanel id="settings-membership" tabId="rules" active={automationTab === 'rules'}>
                  <section
                    className="settings-group"
                    data-settings-main="automation"
                    data-settings-sub="rules"
                  >
                    <Section
                      title="Membership automation"
                      description="Opt in to automatic changes, or keep membership events in your review queue."
                    >
                      <div className="form-stack">
                        <div className="field">
                          <label htmlFor="setting-new_subscriber_source">
                            Subscription authority
                          </label>
                          <select
                            id="setting-new_subscriber_source"
                            name="new_subscriber_source"
                            value={source}
                            onChange={(event) => setSource(event.target.value as typeof source)}
                          >
                            {Object.entries(subscriberSources).map(([value, label]) => (
                              <option key={value} value={value}>
                                {label}
                              </option>
                            ))}
                          </select>
                          {!mee6 && (
                            <small>
                              Stripe requires an approved customer-to-Discord link, mapped prices
                              and billing automation enabled in Settings → Stripe. Discord messages
                              are optional when Stripe is selected.
                            </small>
                          )}
                        </div>
                        <div className="form-stack" hidden={!mee6}>
                          {mee6 && activeTab === 'automation' && automationTab === 'rules' && (
                            <OnboardingRolesPanel
                              api={api}
                              settings={s}
                              tiers={membershipTiers}
                              value={onboarding}
                              onChange={(value) => {
                                setDirty(true);
                                setOnboarding(value);
                              }}
                            />
                          )}
                          <Toggle
                            name="mee6_delivery"
                            label="Create Jellyfin accounts and DM login details"
                            description="Jellyport creates accounts for new paid members and privately sends each new password."
                            checked={
                              s.new_subscriber_source === 'mee6_roles' &&
                              s.auto_provision &&
                              !!s.auto_create_new_subscribers
                            }
                          />
                        </div>
                        <div className="form-stack" hidden={mee6}>
                          <Toggle
                            name="discord_role_events"
                            label="Watch membership role changes"
                            description="Adding the active role is a subscription event; removing it is an expiration event."
                            checked={s.discord_role_events}
                          />
                          <Toggle
                            name="discord_message_events"
                            label="Watch trusted subscription messages"
                            description="Only messages from the configured bot and channel are considered."
                            checked={s.discord_message_events}
                          />
                          <div className="field-row">
                            <Field
                              name="discord_subscription_channel_id"
                              label="Subscription channel ID"
                              value={s.discord_subscription_channel_id}
                              numeric
                              optional
                              placeholder="Trusted announcement channel"
                            />
                            <Field
                              name="discord_subscription_bot_id"
                              label="Subscription bot user ID"
                              value={s.discord_subscription_bot_id}
                              numeric
                              optional
                              placeholder="Your membership bot’s user ID"
                            />
                          </div>
                          <hr className="m-0" />
                          <Toggle
                            name="auto_provision"
                            label="Automatically provision subscribed members"
                            description="Apply membership changes automatically. Create Jellyfin accounts only when the member or new-subscriber policy allows it, then deliver new credentials. Automatic downgrades also require automatic disabling. With role events enabled, active members are scanned on startup and every five minutes."
                            checked={s.new_subscriber_source !== 'mee6_roles' && s.auto_provision}
                            onDraftChange={setAutomaticProvisioning}
                          />
                          <Toggle
                            name="auto_create_new_subscribers"
                            label="Create Jellyfin accounts for new subscribers"
                            description="Verified future signups can create the tier’s 1–3 Jellyfin accounts and privately deliver login details. Stripe uses approved customer links and verified payments; trusted messages require a fresh recognized plan and new Discord join. Existing Emby accounts and membership choices remain opt-in. No Emby access is created."
                            checked={
                              s.new_subscriber_source !== 'mee6_roles' &&
                              !!s.auto_create_new_subscribers
                            }
                          />
                          <p className="support-note" role="status">
                            {automaticProvisioning
                              ? 'Automatic provisioning is enabled. Only verified future signups under the selected authority can use the new-subscriber policy; enabling it does not enroll an existing population.'
                              : 'Automatic provisioning is paused. Enable “Automatically provision subscribed members” as well as the new-subscriber policy for unattended account creation and DMs.'}
                          </p>
                        </div>
                        <Toggle
                          name="auto_disable"
                          label="Automatically disable expired memberships"
                          description="Disable all linked accounts when paid access expires. Also required for automatic tier downgrades. Accounts and their data are retained."
                          checked={s.auto_disable}
                        />
                        <Toggle
                          name="disable_on_cancel"
                          label="Disable access when a subscription is canceled"
                          description="Enable only if access should end at cancellation rather than at the end of the paid period."
                          checked={s.disable_on_cancel}
                        />
                        {!mee6 && (
                          <Callout warning title="Start with the review queue." className="mb-0">
                            Keep automatic creation and disabling off until your membership events
                            are working as expected. Discord IDs keep links stable when usernames
                            change.
                          </Callout>
                        )}
                      </div>
                    </Section>
                  </section>
                </TabPanel>
              </section>
            </TabPanel>
          </fieldset>
        </form>
      </SettingsDraftDirty.Provider>
      <TabPanel id="settings" tabId="stripe" active={activeTab === 'stripe'}>
        <StripeIntegrationPanel
          api={api}
          notify={notify}
          demo={demo}
          tiers={s.membership_tiers || defaultMembershipTiers}
          active={activeTab === 'stripe'}
        />
      </TabPanel>
      <TabPanel id="settings" tabId="history" active={activeTab === 'history'}>
        <section className="settings-group" data-settings-main="history" aria-label="Saved history">
          <p className="section-note">
            Import actions and schedules save independently from account and connection settings.
          </p>
          <Tabs
            id="settings-backups"
            label="Saved history source"
            tabs={[
              { id: 'emby', label: 'Emby backup' },
              { id: 'jellyfin', label: 'Jellyfin catalog' },
            ]}
            value={historyTab}
            onChange={setHistoryTab}
          />
          <TabPanel id="settings-backups" tabId="emby" active={historyTab === 'emby'}>
            <section
              className="settings-group"
              data-settings-main="history"
              data-settings-sub="emby"
            >
              <SourceSnapshotsPanel
                api={api}
                notify={notify}
                demo={demo}
                active={activeTab === 'history' && historyTab === 'emby'}
              />
            </section>
          </TabPanel>
          <TabPanel id="settings-backups" tabId="jellyfin" active={historyTab === 'jellyfin'}>
            <section
              className="settings-group"
              data-settings-main="history"
              data-settings-sub="jellyfin"
            >
              <DestinationCatalogPanel
                api={api}
                notify={notify}
                demo={demo}
                active={activeTab === 'history' && historyTab === 'jellyfin'}
              />
            </section>
          </TabPanel>
        </section>
      </TabPanel>
      <TabPanel id="settings" tabId="activity" active={activeTab === 'activity'}>
        <ActivityRetentionPanel
          api={api}
          notify={notify}
          demo={demo}
          active={activeTab === 'activity'}
        />
      </TabPanel>
    </div>
  );
}
