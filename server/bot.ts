import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  Client,
  DiscordAPIError,
  Events,
  GatewayIntentBits,
  MessageFlags,
  PermissionFlagsBits,
  RESTJSONErrorCodes,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
  type ClientOptions,
  type Guild,
  type GuildMember,
  type Message,
  type PartialGuildMember,
  type Role,
} from 'discord.js';
import type { Settings as AppSettings } from './types.js';
import type { Job, SubscriptionInput } from './service.js';
import type { MediaUser } from './media.js';
import type { UserMapping } from './user-mappings.js';
import { DEFAULT_MEMBERSHIP_TIERS } from './memberships.js';
import { sameReviewSettings } from './settings.js';
import { readRoleRoster, parseRoleMember } from './role-roster.js';
import { onboardingRoleIds } from './onboarding-role-settings.js';
import type { OnboardingDelivery } from './role-onboarding.js';
import type { DiscordMemberSearchResult, DiscordMemberSummary } from './discord-members.js';
import type { AdminAlerts } from './admin-alerts.js';
import {
  DEFAULT_CREDENTIAL_MESSAGE_TEMPLATE,
  renderCredentialMessage,
} from './credential-message.js';
import { discordCredentialContent } from './credentials.js';
import { ServiceError } from './errors.js';
import { parseMee6Identity } from './mee6-identity.js';
import { DISCORD_DISCOVERY_PAGE_SIZE, discordAuthority } from './discord-authority.js';
import {
  parseConfiguredSubscriptionMessage,
  type SubscriptionMessagePattern,
} from './subscription-messages.js';
import type { IdentityRoster } from './identity-review-types.js';
import {
  DiscordDeliveryError,
  renderConfiguredBotMessage,
  type BotMessageReceipt,
  type BotMessageTemplateId,
} from './bot-messages.js';

export class BotError extends Error {}
class MissingMember extends BotError {}

/** The bot only calls these service operations; Discord never owns account state. */
export interface BotService {
  createAccount(username: string, discordId?: string): Promise<Job>;
  provisionMembership?(discordId: string, tierId?: string, expectedRevision?: string): Promise<Job>;
  migrateUsers(ids: string[], recipients?: Record<string, string>): Promise<Job>;
  embyUsers(): Promise<MediaUser[]>;
  resolveDiscordMapping?(discordId: string): UserMapping | null;
  resolveDiscordMappings?(discordId: string): UserMapping[];
  recipientRequiresSubscription?(discordId: string): boolean;
  recipientRequiresMembershipRole?(discordId: string): boolean;
  getJob(id: string): Job | null | undefined;
  recordSubscription(event: SubscriptionInput & { guild_id?: string }): Promise<unknown>;
  reconcileRoles?(changed?: Map<string, string>): Promise<unknown>;
  reconcileMemberships?(): Promise<unknown>;
  adminAlerts?: AdminAlerts;
}

type Settings = Partial<AppSettings>;
const botConnectionFields = [
  'discord_enabled',
  'discord_bot_token',
  'discord_guild_id',
  'discord_admin_role_id',
  'discord_member_role_id',
  'discord_role_events',
  'discord_message_events',
  'discord_subscription_channel_id',
  'discord_subscription_bot_id',
  'new_subscriber_source',
  'membership_tiers',
] as const satisfies readonly (keyof AppSettings)[];
const botRuntimeFields = [
  'auto_provision',
  'auto_create_new_subscribers',
  'auto_disable',
  'onboarding_roles',
  'discord_emby_role_id',
  'discord_jellyfin_role_id',
  'discord_auto_role_sync',
  'jellyfin_url',
  'jellyfin_public_url',
  'credential_message_template',
  'bot_message_templates',
  'subscription_message_patterns',
] as const satisfies readonly (keyof AppSettings)[];
type Identity = { id: string; username: string; joined_at?: string };
type Authorization = { administrator: boolean; roleIds: Iterable<unknown>; adminRoleId?: unknown };
type Eligibility = { bot: boolean; roleIds: Iterable<unknown>; memberRoleId?: unknown };

export interface DiscordTagRole {
  id: string;
  name: string;
  manageable: boolean;
}

export type DiscordIdentityRoster = IdentityRoster;

export function snowflake(value: unknown): string | null {
  // Discord IDs cannot pass through JS numbers once they exceed the safe integer range.
  if (typeof value === 'number' && !Number.isSafeInteger(value)) return null;
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'bigint')
    return null;
  const text = String(value);
  if (!/^[0-9]{1,20}$/.test(text)) return null;
  const number = BigInt(text);
  return number > 0n && number < 2n ** 64n ? String(number) : null;
}

export function commandAuthorized(
  guildId: unknown,
  configuredGuildId: unknown,
  options: Authorization,
): boolean {
  const configured = snowflake(configuredGuildId);
  if (!configured || snowflake(guildId) !== configured) return false;
  const role = snowflake(options.adminRoleId);
  return (
    options.administrator || (!!role && [...options.roleIds].some((id) => snowflake(id) === role))
  );
}

export function recipientEligible(
  guildId: unknown,
  configuredGuildId: unknown,
  options: Eligibility,
): boolean {
  const configured = snowflake(configuredGuildId);
  if (options.bot || !configured || snowflake(guildId) !== configured) return false;
  if (options.memberRoleId == null || options.memberRoleId === '') return true;
  const role = snowflake(options.memberRoleId);
  return !!role && [...options.roleIds].some((id) => snowflake(id) === role);
}

const recipientPattern = '(?<recipient><@!?[0-9]{1,20}>|@?[A-Za-z0-9_.]{1,32})';
const subscribed = new RegExp(
  '^Good[ \\t]+news[ \\t]+captain![ \\t]+' +
    recipientPattern +
    '[ \\t]+just[ \\t]+subscribed[ \\t]+to[ \\t]+(?<plan>[^\\r\\n!]{1,100})![ \\t]*$',
  'i',
);
const cancelled = new RegExp(
  '^Bad[ \\t]+news[ \\t]+captain![ \\t]+' +
    recipientPattern +
    '[ \\t]+just[ \\t]+cancel(?:led|ed)[ \\t]+their[ \\t]+subscription\\.[ \\t]*$',
  'i',
);

export function parseSubscriptionMessage(
  content: unknown,
  patterns?: SubscriptionMessagePattern[],
): {
  action: 'subscribe' | 'cancel' | 'expire';
  discord_user_id: string | null;
  username: string | null;
  detail: string;
} | null {
  if (patterns?.length) {
    const parsed = parseConfiguredSubscriptionMessage(content, patterns);
    if (!parsed) return null;
    const mention = /^<@!?([0-9]{1,20})>$/.exec(parsed.user);
    const id = mention ? snowflake(mention[1]) : null;
    if (mention && !id) return null;
    return {
      action: parsed.action,
      discord_user_id: id,
      username: mention ? null : parsed.user.replace(/^@/, ''),
      detail:
        parsed.plan ||
        (parsed.action === 'expire'
          ? 'Expiration announcement.'
          : 'Cancellation announcement; paid access may remain active.'),
    };
  }
  if (typeof content !== 'string' || content.length > 300 || /[\r\n]/.test(content)) return null;
  let match = subscribed.exec(content.trim());
  let action: 'subscribe' | 'cancel' = 'subscribe';
  if (!match) {
    match = cancelled.exec(content.trim());
    action = 'cancel';
  }
  if (!match?.groups) return null;
  const recipient = match.groups.recipient!;
  const mention = /^<@!?([0-9]{1,20})>$/.exec(recipient);
  const id = mention ? snowflake(mention[1]) : null;
  if (mention && !id) return null;
  return {
    action,
    discord_user_id: id,
    username: mention ? null : recipient.replace(/^@/, ''),
    detail:
      action === 'subscribe'
        ? match.groups.plan!.trim()
        : 'Cancellation announcement; paid access may remain active.',
  };
}

export function credentialMessage(
  username: string,
  password: string,
  serverUrl: string,
  template = DEFAULT_CREDENTIAL_MESSAGE_TEMPLATE,
): string {
  let valid = false;
  try {
    const url = new URL(serverUrl);
    valid =
      typeof serverUrl === 'string' &&
      /^https?:\/\//i.test(serverUrl) &&
      ['http:', 'https:'].includes(url.protocol) &&
      !!url.hostname &&
      !url.username &&
      !url.password &&
      serverUrl.length <= 1000 &&
      !/[\s<>\p{C}]/u.test(serverUrl);
  } catch {
    /* Fixed public error below. */
  }
  if (!valid)
    throw new BotError('Configure a valid public Jellyfin URL before sending credentials.');
  try {
    return discordCredentialContent(
      renderCredentialMessage(template, { username, password, server_url: serverUrl }),
    );
  } catch {
    throw new BotError('Credentials could not be formatted for delivery.');
  }
}

export function jobStatusMessage(value: object): string {
  const job = value as Record<string, unknown>;
  const id = String(job.id ?? '');
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(id))
    return 'Job accepted. Check its progress in the Jellyport web page.';
  const proposed = job.status ?? job.state ?? 'queued';
  const state = [
    'queued',
    'running',
    'completed',
    'partial',
    'failed',
    'cancelled',
    'interrupted',
  ].includes(String(proposed))
    ? String(proposed)
    : 'unknown';
  let message = `Job \`${id}\`: ${state}.`;
  const progress =
    job.progress && typeof job.progress === 'object'
      ? (job.progress as Record<string, unknown>)
      : job;
  const { processed, total } = progress;
  if (
    typeof processed === 'number' &&
    typeof total === 'number' &&
    Number.isSafeInteger(processed) &&
    Number.isSafeInteger(total) &&
    processed >= 0 &&
    processed <= total
  ) {
    message += ` ${processed}/${total} users processed.`;
  }
  return message;
}

function configuredJobMessage(
  settings: Settings,
  kind: 'job_queued' | 'job_status',
  job: object,
): string {
  // Reuse the existing allowlisted projection; never interpolate whole jobs or upstream errors.
  const summary = jobStatusMessage(job);
  const parts = /^Job `([A-Za-z0-9_-]{1,80})`: ([a-z]+)\.(.*)$/.exec(summary);
  if (!parts) return summary;
  return renderConfiguredBotMessage(kind, settings.bot_message_templates, {
    job_id: parts[1]!,
    status: parts[2]!,
    progress_summary: parts[3]!,
  });
}

export function botIntents(settings: Settings): GatewayIntentBits[] {
  const intents = [GatewayIntentBits.Guilds];
  if (settings.discord_message_events) {
    intents.push(
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.GuildMembers,
    );
  } else if (
    settings.discord_role_events ||
    settings.new_subscriber_source === 'mee6_roles' ||
    settings.new_subscriber_source === 'stripe' ||
    settings.discord_auto_role_sync
  )
    intents.push(GatewayIntentBits.GuildMembers);
  return intents;
}

export function botCommand(settings: Settings = {}) {
  const tiers = settings.membership_tiers ?? DEFAULT_MEMBERSHIP_TIERS;
  return new SlashCommandBuilder()
    .setName('jellyport')
    .setDescription('Create Jellyfin accounts and migrate Emby users')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .setDMPermission(false)
    .addSubcommand((command) =>
      command
        .setName('create')
        .setDescription('Provision a member’s account allowance and privately send new credentials')
        .addUserOption((option) =>
          option
            .setName('user')
            .setDescription('Current server member receiving the credentials')
            .setRequired(true),
        )
        .addStringOption((option) =>
          option
            .setName('tier')
            .setDescription(
              'Provision every account included in this tier; defaults to their saved tier',
            )
            .addChoices(...tiers.map((tier) => ({ name: tier.name, value: tier.id }))),
        )
        .addStringOption((option) =>
          option
            .setName('username')
            .setDescription("Optional confirmation of the recipient's Discord username"),
        ),
    )
    .addSubcommand((command) =>
      command
        .setName('migrate')
        .setDescription('Migrate an Emby user and privately send new account credentials')
        .addUserOption((option) =>
          option
            .setName('user')
            .setDescription('Current server member receiving the credentials')
            .setRequired(true),
        )
        .addStringOption((option) =>
          option.setName('emby_username').setDescription('Exact Emby username'),
        ),
    )
    .addSubcommand((command) =>
      command
        .setName('status')
        .setDescription('Check the progress of a Jellyport job')
        .addStringOption((option) =>
          option.setName('job_id').setDescription('Jellyport job ID').setRequired(true),
        ),
    )
    .addSubcommand((command) =>
      command
        .setName('alerts')
        .setDescription('Manage private Jellyport admin notifications for yourself')
        .addStringOption((option) =>
          option
            .setName('action')
            .setDescription('Enable, disable, test, or check private admin notifications')
            .setRequired(true)
            .addChoices(
              { name: 'Enable for me', value: 'enable' },
              { name: 'Disable for me', value: 'disable' },
              { name: 'Send me a test', value: 'test' },
              { name: 'Check status', value: 'status' },
            ),
        ),
    );
}

class Stopped extends Error {}
class TimedOut extends Error {}
const discordTimeoutCodes = [
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
];

function credentialSendError(error: unknown): DiscordDeliveryError {
  if (error instanceof Stopped) return new DiscordDeliveryError('interrupted');
  if (
    error instanceof DiscordAPIError &&
    (error.code === RESTJSONErrorCodes.CannotSendMessagesToThisUser ||
      error.code === RESTJSONErrorCodes.CannotSendMessagesToThisUserDueToHavingNoMutualGuilds)
  )
    return new DiscordDeliveryError('rejected');
  if (
    error instanceof TimedOut ||
    (error instanceof Error &&
      (error.name === 'TimeoutError' ||
        error.name === 'AbortError' ||
        discordTimeoutCodes.includes((error as NodeJS.ErrnoException).code ?? '') ||
        discordTimeoutCodes.includes(
          (error.cause as NodeJS.ErrnoException | undefined)?.code ?? '',
        )))
  )
    return new DiscordDeliveryError('timeout');
  return new DiscordDeliveryError('send_error');
}

/** Abort our wait without leaving a continuation that can queue work after shutdown. */
async function bounded<T>(
  promise: PromiseLike<T>,
  milliseconds: number,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) throw new Stopped();
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => finish(false, new TimedOut('Timed out')), milliseconds);
    const aborted = () => finish(false, new Stopped());
    function finish(success: boolean, value: unknown) {
      clearTimeout(timer);
      signal?.removeEventListener('abort', aborted);
      if (success) resolve(value as T);
      else reject(value);
    }
    signal?.addEventListener('abort', aborted, { once: true });
    Promise.resolve(promise).then(
      (value) => finish(true, value),
      (error) => finish(false, error),
    );
  });
}

export class BotManager {
  readonly service: BotService;
  private roleTimer?: ReturnType<typeof setTimeout>;
  private changedMembers = new Map<string, string>();
  private requestRoleScan(client: Client, changed?: { id: string; username: string }) {
    if (
      this.client !== client ||
      this.settings.new_subscriber_source !== 'mee6_roles' ||
      !this.service.reconcileRoles
    )
      return;
    if (changed) this.changedMembers.set(changed.id, changed.username);
    if (this.roleTimer) return;
    this.roleTimer = setTimeout(() => {
      this.roleTimer = undefined;
      const changed = this.changedMembers;
      this.changedMembers = new Map();
      void this.dispatchEvent(client, async () => {
        await this.service.reconcileRoles?.(changed);
      });
    }, 150);
  }

  onIdentityHint?: (hint: {
    id: string;
    username: string;
    tier: string;
    source_event: string;
  }) => void;
  private settings: Settings = {};
  private client: Client | null = null;
  private error: string | null = null;
  private lifecycle: AbortController | null = null;
  private loginTask: Promise<void> | null = null;
  private readonly callbacks = new Map<Promise<void>, AbortController>();
  private readonly eventContext = new AsyncLocalStorage<AbortSignal>();
  private changing: Promise<void> = Promise.resolve();
  private reconciling = false;
  private registered = false;
  private adminAlertTimer: ReturnType<typeof setInterval> | null = null;
  private adminAlertTask: Promise<void> | null = null;
  private identityRosterTask: Promise<DiscordIdentityRoster> | null = null;
  private readonly clientFactory: (options: ClientOptions) => Client;

  constructor(
    service: BotService,
    options: { clientFactory?: (options: ClientOptions) => Client } = {},
  ) {
    this.service = service;
    this.clientFactory = options.clientFactory ?? ((settings) => new Client(settings));
  }

  status() {
    return {
      enabled: !!this.settings.discord_enabled,
      connected: !!this.client?.isReady(),
      error: this.error,
      ...(this.service.adminAlerts
        ? { admin_alerts: this.service.adminAlerts.status(this.settings as AppSettings) }
        : {}),
    };
  }
  authority(): string {
    return discordAuthority(this.settings);
  }

  applySettings(previous: AppSettings, settings: AppSettings): Promise<void> {
    const changed = (field: keyof AppSettings) =>
      !isDeepStrictEqual(previous[field], settings[field]);
    if (
      (previous.discord_enabled || settings.discord_enabled) &&
      (botConnectionFields.some(changed) ||
        !isDeepStrictEqual(botIntents(previous), botIntents(settings)))
    )
      return this.restart(settings);
    // First-run Discord can precede Emby pairing and template selection.
    // Reconcile the held names against the new provisioning inputs without
    // reconnecting the gateway or waiting for the next periodic pass.
    const refreshReview =
      settings.discord_enabled &&
      settings.new_subscriber_source === 'mee6_roles' &&
      !sameReviewSettings(previous, settings);
    if (!botRuntimeFields.some(changed) && !refreshReview) return Promise.resolve();
    const operation = this.changing.then(() => {
      this.settings = { ...settings };
      if (this.adminAlertTimer) clearInterval(this.adminAlertTimer);
      this.adminAlertTimer = null;
      if (this.client?.isReady()) {
        this.startAdminAlerts(this.client);
        this.requestRoleScan(this.client);
      }
    });
    this.changing = operation.catch(() => {});
    return operation;
  }

  restart(settings: Settings): Promise<void> {
    const operation = this.changing.then(async () => {
      await this.stopUnlocked();
      this.settings = { ...settings };
      this.error = null;
      const token = settings.discord_bot_token;
      if (!settings.discord_enabled) return;
      if (typeof token !== 'string' || !token.trim() || !snowflake(settings.discord_guild_id)) {
        this.error = 'Configure a Discord bot token and valid server ID.';
        return;
      }
      for (const field of [
        'discord_admin_role_id',
        'discord_member_role_id',
        'discord_emby_role_id',
        'discord_jellyfin_role_id',
      ] as const) {
        if (settings[field] != null && settings[field] !== '' && !snowflake(settings[field])) {
          this.error = 'Configure valid Discord role IDs.';
          return;
        }
      }
      if (
        settings.discord_message_events &&
        (['discord_subscription_channel_id', 'discord_subscription_bot_id'] as const).some(
          (field) => !snowflake(settings[field]),
        )
      ) {
        this.error = 'Configure the trusted subscription channel and MEE6 bot IDs.';
        return;
      }
      if (settings.discord_role_events && !snowflake(settings.discord_member_role_id)) {
        this.error = 'Configure a membership role before enabling role events.';
        return;
      }
      const client = this.clientFactory({
        intents: botIntents(settings),
        allowedMentions: { parse: [], repliedUser: false },
        rest: { timeout: 20_000 },
      });
      this.client = client;
      this.lifecycle = new AbortController();
      this.registered = false;
      this.bindEvents(client);
      this.loginTask = this.run(client, token, this.lifecycle.signal);
    });
    this.changing = operation.catch(() => {});
    return operation;
  }

  stop(): Promise<void> {
    const operation = this.changing.then(() => this.stopUnlocked());
    this.changing = operation.catch(() => {});
    return operation;
  }

  private async stopUnlocked(): Promise<void> {
    clearTimeout(this.roleTimer);
    this.roleTimer = undefined;
    this.changedMembers.clear();
    if (this.adminAlertTimer) clearInterval(this.adminAlertTimer);
    this.adminAlertTimer = null;
    const client = this.client;
    this.client = null;
    this.lifecycle?.abort();
    this.lifecycle = null;
    for (const controller of this.callbacks.values()) controller.abort();
    // Finish callbacks already inside service operations before the caller closes SQLite.
    await Promise.allSettled([...this.callbacks.keys()]);
    await this.adminAlertTask;
    this.adminAlertTask = null;
    if (client) {
      client.removeAllListeners();
      try {
        await bounded(Promise.resolve(client.destroy()), 10_000);
      } catch {
        /* No secret-bearing errors. */
      }
    }
    await this.loginTask;
    this.loginTask = null;
    this.reconciling = false;
  }

  private async run(client: Client, token: string, signal: AbortSignal): Promise<void> {
    try {
      await bounded(client.login(token), 30_000, signal);
    } catch {
      if (this.client === client) {
        this.error = 'Discord connection failed. Check the bot token, server ID, and installation.';
        try {
          await client.destroy();
        } catch {
          /* Fixed error only. */
        }
      }
    }
  }

  private bindEvents(client: Client): void {
    const dispatch = (callback: () => Promise<void>) => {
      void this.dispatchEvent(client, callback);
    };
    client.on(Events.ClientReady, () => dispatch(() => this.handleReady(client)));
    client.on(Events.ShardReady, () => this.requestRoleScan(client));
    client.on(Events.ShardResume, () => dispatch(() => this.handleReady(client)));
    client.on(Events.MessageCreate, (message) =>
      dispatch(() => this.handleSubscriptionMessage(message)),
    );
    // Discord.js suppresses GuildMemberUpdate when its previous member is
    // uncached. A raw notification only wakes the reader, never grants access.
    client.on(Events.Raw, (packet) => {
      if (packet.t === 'GUILD_CREATE' && packet.d?.id === this.settings.discord_guild_id) {
        this.requestRoleScan(client);
        return;
      }
      if (
        !['GUILD_MEMBER_ADD', 'GUILD_MEMBER_UPDATE', 'GUILD_MEMBER_REMOVE'].includes(packet.t) ||
        packet.d?.guild_id !== this.settings.discord_guild_id
      )
        return;
      const user = packet.d.user;
      if (user?.bot || !snowflake(user?.id)) return;
      this.requestRoleScan(client, {
        id: user.id,
        username: typeof user.username === 'string' ? user.username : 'Discord member',
      });
    });
    client.on(Events.GuildMemberUpdate, (before, after) =>
      dispatch(() => this.handleMemberUpdate(before, after)),
    );
    client.on(Events.GuildMemberRemove, (member) =>
      dispatch(() => this.handleMemberRemove(member)),
    );
    client.on(Events.InteractionCreate, (interaction) => {
      if (!interaction.isChatInputCommand() || interaction.commandName !== 'jellyport') return;
      dispatch(async () => {
        const command = interaction.options.getSubcommand();
        if (command === 'create')
          await this.handleCreate(
            interaction,
            interaction.options.getUser('user', true),
            interaction.options.getString('username'),
            interaction.options.getString('tier'),
          );
        if (command === 'migrate')
          await this.handleMigrate(
            interaction,
            interaction.options.getUser('user', true),
            interaction.options.getString('emby_username'),
          );
        if (command === 'status')
          await this.handleStatus(interaction, interaction.options.getString('job_id', true));
        if (command === 'alerts')
          await this.handleAdminAlerts(interaction, interaction.options.getString('action', true));
      });
    });
    client.on(Events.Error, () => {
      if (this.client === client) this.error = 'A Discord event could not be processed.';
    });
    client.on(Events.ShardError, () => {
      if (this.client === client) this.error = 'A Discord event could not be processed.';
    });
  }

  async dispatchEvent(client: Client, callback: () => Promise<void>): Promise<void> {
    if (this.client !== client) return;
    const controller = new AbortController();
    // Start on the next microtask so the task is registered before any callback can finish.
    const task = Promise.resolve()
      .then(() => {
        if (controller.signal.aborted || this.client !== client) return;
        return this.eventContext.run(controller.signal, callback);
      })
      .catch((error) => {
        if (!(error instanceof Stopped) && this.client === client)
          this.error = 'A Discord event could not be processed.';
      });
    this.callbacks.set(task, controller);
    try {
      await task;
    } finally {
      this.callbacks.delete(task);
    }
  }

  private checkActive(): void {
    if (this.eventContext.getStore()?.aborted) throw new Stopped();
  }

  private wait<T>(
    promise: PromiseLike<T>,
    milliseconds: number,
    deadline?: AbortSignal,
  ): Promise<T> {
    const signals = [this.eventContext.getStore(), this.lifecycle?.signal, deadline].filter(
      (signal): signal is AbortSignal => !!signal,
    );
    return bounded(promise, milliseconds, signals.length ? AbortSignal.any(signals) : undefined);
  }

  async handleReady(client: Client): Promise<void> {
    if (this.client !== client) return;
    this.error = null;
    this.startAdminAlerts(client);
    this.requestRoleScan(client);
    try {
      if (!this.registered) {
        await this.wait(this.guild().commands.set([botCommand(this.settings).toJSON()]), 20_000);
        this.checkActive();
        this.registered = true;
      }
      if (
        this.settings.discord_role_events &&
        this.service.reconcileMemberships &&
        !this.reconciling
      ) {
        this.reconciling = true;
        try {
          await this.service.reconcileMemberships();
        } finally {
          this.reconciling = false;
        }
      }
    } catch (error) {
      if (error instanceof Stopped) throw error;
      if (this.client === client)
        this.error =
          'Membership reconciliation or command registration could not complete. Check the Jellyport web page.';
    }
  }

  private startAdminAlerts(client: Client): void {
    if (!this.service.adminAlerts || this.adminAlertTimer || this.client !== client) return;
    const settings = this.settings;
    const tick = () => {
      if (this.adminAlertTask || this.client !== client || this.settings !== settings) return;
      const task = this.dispatchEvent(client, async () => {
        await this.service.adminAlerts!.flush(
          settings as AppSettings,
          async (id, content, current) => {
            await this.sendAdminPrivate(
              id,
              content,
              () => current() && this.client === client && this.settings === settings,
            );
          },
        );
      });
      this.adminAlertTask = task;
      void task.finally(() => {
        if (this.adminAlertTask === task) this.adminAlertTask = null;
      });
    };
    this.adminAlertTimer = setInterval(tick, 30_000);
    this.adminAlertTimer.unref();
    tick();
  }

  private guild(): Guild {
    this.checkActive();
    if (!this.client?.isReady())
      throw new BotError(
        'The Discord bot is offline. Connect it before searching members or delivering account credentials.',
      );
    const id = snowflake(this.settings.discord_guild_id);
    const guild = id ? this.client.guilds.cache.get(id) : undefined;
    if (!guild || !guild.available)
      throw new BotError('The configured Discord server is unavailable to the bot.');
    return guild;
  }

  private async fetchMember(userId: unknown): Promise<GuildMember> {
    const guild = this.guild();
    const client = this.client;
    const id = snowflake(userId);
    if (!id) throw new BotError('Select a valid Discord server member.');
    try {
      // force bypasses the cached roles; cache:false avoids changing the gateway snapshot.
      const member = await this.wait(
        guild.members.fetch({ user: id, force: true, cache: false }),
        20_000,
      );
      this.checkActive();
      if (this.client !== client) throw new Stopped();
      return member;
    } catch (error) {
      if (error instanceof Stopped) throw error;
      if (isMissingMember(error))
        throw new MissingMember(
          'The recipient is no longer a member of the configured Discord server.',
        );
      throw new BotError(
        'Discord membership could not be verified. Check bot access and the configured server.',
      );
    }
  }

  async recipientIdentity(userId: string, requireMembership = true): Promise<Identity> {
    const member = await this.fetchMember(userId);
    if (
      member.partial ||
      member.id !== snowflake(userId) ||
      member.user.id !== member.id ||
      !recipientEligible(member.guild.id, this.settings.discord_guild_id, {
        bot: member.user.bot,
        roleIds: member.roles.cache.keys(),
        memberRoleId: requireMembership ? this.settings.discord_member_role_id : undefined,
      })
    )
      throw new BotError(
        'The recipient must be a human server member with the configured membership role.',
      );
    return {
      id: member.id,
      username: member.user.username,
      ...(member.joinedAt ? { joined_at: member.joinedAt.toISOString() } : {}),
    };
  }

  async resolveUsername(userId: string): Promise<string> {
    return (await this.recipientIdentity(userId)).username;
  }
  async validateRecipient(userId: string, requireMembership = true): Promise<void> {
    await this.recipientIdentity(userId, requireMembership);
  }

  /** Read-only. Paid roles are assigned by MEE6, so Manage Roles is unnecessary. */
  async onboardingRoles(): Promise<{ guild_id: string; roles: { id: string; name: string }[] }> {
    const guild = this.guild();
    const settings = this.settings;
    const client = this.client;
    try {
      // Refresh definitions in the cache too. Discord.js resolves a fetched member's role
      // IDs through it, so missing definitions could otherwise hide a second paid tier.
      const roles = await this.wait(guild.roles.fetch(), 20_000);
      this.checkActive();
      if (
        client !== this.client ||
        settings !== this.settings ||
        guild.id !== settings.discord_guild_id
      )
        throw new Stopped();
      const excluded = [
        guild.id,
        settings.discord_admin_role_id,
        settings.discord_emby_role_id,
        settings.discord_jellyfin_role_id,
        settings.discord_role_events ? settings.discord_member_role_id : undefined,
      ];
      return {
        guild_id: guild.id,
        roles: [...roles]
          .filter(
            ([id, role]) =>
              snowflake(id) === id &&
              role.id === id &&
              role.guild.id === guild.id &&
              typeof role.name === 'string' &&
              !excluded.includes(id) &&
              role.managed === false &&
              typeof role.permissions.bitfield === 'bigint' &&
              (role.permissions.bitfield & PermissionFlagsBits.Administrator) === 0n,
          )
          .map(([id, role]) => ({ id, name: role.name }))
          .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)),
      };
    } catch (error) {
      if (error instanceof Stopped) throw error;
      throw new BotError('Discord roles could not be verified. Check bot access and try again.');
    }
  }

  async roleRoster() {
    const client = this.client,
      settings = this.settings,
      guild = this.guild();
    if (!client) throw new Stopped();
    const roles = await this.onboardingRoles();
    if (
      roles.guild_id !== guild.id ||
      onboardingRoleIds(settings).some((id) => !roles.roles.some((r) => r.id === id))
    )
      throw new BotError('Review the configured Discord roles.');
    const deadline = AbortSignal.timeout(60000);
    const members = await readRoleRoster(
      () => guild.memberCount,
      (after, limit) =>
        this.wait(
          client.rest.get(`/guilds/${guild.id}/members`, {
            query: new URLSearchParams({ after, limit: String(limit) }),
          }),
          20000,
          deadline,
        ),
    );
    if (settings !== this.settings || client !== this.client || this.guild() !== guild)
      throw new Stopped();
    return members;
  }
  async verifyRoleLoss(id: string) {
    const client = this.client,
      guild = this.guild();
    if (!client || snowflake(id) !== id) throw new Stopped();
    let member;
    try {
      member = parseRoleMember(
        await this.wait(client.rest.get(`/guilds/${guild.id}/members/${id}`), 20000),
      );
      if (member.bot || member.id !== id) throw new Stopped();
    } catch (error) {
      if (!isMissingMember(error)) throw error;
    }
    if (client !== this.client || this.guild() !== guild) throw new Stopped();
    return member ?? null;
  }

  private async fetchOnboardingMember(userId: string): Promise<GuildMember> {
    const settings = this.settings;
    const { guild_id, roles } = await this.onboardingRoles();
    const required = onboardingRoleIds(settings);
    if (
      settings !== this.settings ||
      snowflake(userId) !== userId ||
      settings.onboarding_roles?.guild_id !== guild_id ||
      required.length < 3 ||
      new Set(required).size !== required.length ||
      required.some((id) => !roles.some((role) => role.id === id))
    )
      throw new BotError('Review the configured onboarding roles for this Discord server.');
    const member = await this.fetchMember(userId);
    if (
      settings !== this.settings ||
      member.guild.id !== guild_id ||
      member.partial !== false ||
      member.id !== userId ||
      member.user.id !== userId ||
      member.user.partial ||
      member.user.bot !== false ||
      !member.user.username?.trim() ||
      [...member.roles.cache.keys()].some((id) => snowflake(id) !== id)
    )
      throw new BotError('The Discord member could not be verified for onboarding.');
    return member;
  }

  async onboardingMember(id: string): Promise<{ id: string; username: string; roles: string[] }> {
    const member = await this.fetchOnboardingMember(id);
    return { id, username: member.user.username, roles: [...member.roles.cache.keys()] };
  }

  private guardOnboardingDelivery(member: GuildMember, approval: OnboardingDelivery): void {
    const rules = this.settings.onboarding_roles;
    const roles = member.roles.cache;
    const paid = rules?.tiers.filter((tier) => roles.has(tier.role_id));
    const required = new Set(approval.role_ids);
    if (
      this.settings.new_subscriber_source !== 'mee6_roles' ||
      rules?.guild_id !== member.guild.id ||
      approval.guild_id !== member.guild.id ||
      approval.role_ids.length !== 3 ||
      required.size !== 3 ||
      paid?.length !== 1 ||
      !required.has(paid[0]!.role_id) ||
      !required.has(rules.verified_role_id) ||
      !required.has(rules.tos_role_id) ||
      approval.role_ids.some((id) => !roles.has(id))
    )
      throw new BotError('The member no longer meets the required onboarding roles.');
    approval.guard();
  }

  /** Fetch role permissions and our own role hierarchy immediately before use. */
  private async tagRoleContext() {
    const guild = this.guild();
    const client = this.client;
    const settings = this.settings;
    const botId = snowflake(client?.user?.id);
    if (!botId) throw new BotError('The Discord bot identity is unavailable. Reconnect the bot.');
    try {
      const roles = await this.wait(guild.roles.fetch(), 20_000);
      const bot = await this.fetchMember(botId);
      this.checkActive();
      if (client !== this.client || settings !== this.settings) throw new Stopped();
      return {
        guild,
        client,
        settings,
        roles,
        bot,
        canManageRoles: bot.permissions.has(PermissionFlagsBits.ManageRoles),
      };
    } catch (error) {
      if (error instanceof Stopped || error instanceof BotError) throw error;
      throw new BotError('Discord roles could not be verified. Check bot access and try again.');
    }
  }

  private manageableTagRole(
    role: Role,
    context: Awaited<ReturnType<BotManager['tagRoleContext']>>,
  ): boolean {
    const { guild, bot, settings, canManageRoles } = context;
    return (
      canManageRoles &&
      role.guild.id === guild.id &&
      role.id !== guild.id &&
      role.id !== snowflake(settings.discord_admin_role_id) &&
      role.id !== snowflake(settings.discord_member_role_id) &&
      !onboardingRoleIds(settings).includes(role.id) &&
      !role.managed &&
      role.permissions.bitfield === 0n &&
      !!bot.roles.highest &&
      role.comparePositionTo(bot.roles.highest) < 0
    );
  }

  async listTagRoles(): Promise<{ roles: DiscordTagRole[]; can_manage_roles: boolean }> {
    const context = await this.tagRoleContext();
    return {
      roles: [...context.roles.values()]
        .filter((role) => snowflake(role.id) && typeof role.name === 'string')
        .map((role) => ({
          id: role.id,
          name: role.name,
          manageable: this.manageableTagRole(role, context),
        }))
        .sort(
          (left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id),
        ),
      can_manage_roles: context.canManageRoles,
    };
  }

  /** Subscriber roles may grant normal channel access, but never delegate
   * administrative/moderation privileges to the billing cleanup worker. */
  private manageableSubscriberRole(
    role: Role,
    context: Awaited<ReturnType<BotManager['tagRoleContext']>>,
  ): boolean {
    const { guild, bot, settings, canManageRoles } = context;
    // Explicit normal-member bits also reject newly introduced permissions
    // until their meaning is reviewed, rather than trusting an incomplete denylist.
    const ordinary =
      PermissionFlagsBits.CreateInstantInvite |
      PermissionFlagsBits.AddReactions |
      PermissionFlagsBits.PrioritySpeaker |
      PermissionFlagsBits.Stream |
      PermissionFlagsBits.ViewChannel |
      PermissionFlagsBits.SendMessages |
      PermissionFlagsBits.SendTTSMessages |
      PermissionFlagsBits.EmbedLinks |
      PermissionFlagsBits.AttachFiles |
      PermissionFlagsBits.ReadMessageHistory |
      PermissionFlagsBits.UseExternalEmojis |
      PermissionFlagsBits.Connect |
      PermissionFlagsBits.Speak |
      PermissionFlagsBits.UseVAD |
      PermissionFlagsBits.ChangeNickname |
      PermissionFlagsBits.UseApplicationCommands |
      PermissionFlagsBits.RequestToSpeak |
      PermissionFlagsBits.CreatePublicThreads |
      PermissionFlagsBits.CreatePrivateThreads |
      PermissionFlagsBits.UseExternalStickers |
      PermissionFlagsBits.SendMessagesInThreads |
      PermissionFlagsBits.UseEmbeddedActivities |
      PermissionFlagsBits.UseSoundboard |
      PermissionFlagsBits.UseExternalSounds |
      PermissionFlagsBits.SendVoiceMessages |
      PermissionFlagsBits.SendPolls |
      PermissionFlagsBits.UseExternalApps;
    return (
      canManageRoles &&
      role.guild.id === guild.id &&
      role.id !== guild.id &&
      ![
        settings.discord_admin_role_id,
        settings.discord_emby_role_id,
        settings.discord_jellyfin_role_id,
        ...onboardingRoleIds(settings),
      ].includes(role.id) &&
      !role.managed &&
      (role.permissions.bitfield & ~ordinary) === 0n &&
      !!bot.roles.highest &&
      role.comparePositionTo(bot.roles.highest) < 0
    );
  }

  async listSubscriberRoles(): Promise<{
    roles: DiscordTagRole[];
    can_manage_roles: boolean;
  }> {
    const context = await this.tagRoleContext();
    return {
      roles: [...context.roles.values()]
        .filter((role) => snowflake(role.id) && typeof role.name === 'string')
        .map((role) => ({
          id: role.id,
          name: role.name,
          manageable: this.manageableSubscriberRole(role, context),
        }))
        .sort(
          (left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id),
        ),
      can_manage_roles: context.canManageRoles,
    };
  }

  /** Called only by the Stripe cleanup worker with a current authority guard.
   * One individual DELETE preserves every role outside the explicit allowlist. */
  async removeSubscriberRole(
    userId: string,
    roleId: string,
    allowedRoleIds: string[],
    guard: () => void,
  ): Promise<void> {
    if (
      snowflake(userId) !== userId ||
      !Array.isArray(allowedRoleIds) ||
      !allowedRoleIds.length ||
      allowedRoleIds.length > 20 ||
      new Set(allowedRoleIds).size !== allowedRoleIds.length ||
      allowedRoleIds.some((id) => snowflake(id) !== id) ||
      !allowedRoleIds.includes(roleId) ||
      typeof guard !== 'function'
    )
      throw new BotError('Select distinct subscriber roles for Stripe cleanup.');
    guard();
    const context = await this.tagRoleContext();
    guard();
    if (context.settings.new_subscriber_source !== 'stripe')
      throw new BotError('Select Stripe as the subscription authority before cleaning up roles.');
    for (const id of allowedRoleIds) {
      const role = context.roles.get(id);
      if (!role || !this.manageableSubscriberRole(role, context))
        throw new BotError(
          'Subscriber cleanup roles must be below the bot, unmanaged, distinct from administrator and media organization roles, and have no administrative permissions. The bot needs Manage Roles.',
        );
    }
    const member = await this.fetchMember(userId);
    guard();
    if (
      member.id !== userId ||
      !recipientEligible(member.guild.id, context.guild.id, {
        bot: member.user.bot,
        roleIds: member.roles.cache.keys(),
      })
    )
      throw new BotError('Subscriber cleanup requires the exact human Discord server member.');
    this.checkActive();
    if (this.client !== context.client || this.settings !== context.settings) throw new Stopped();
    guard();
    if (!member.roles.cache.has(roleId)) return;
    try {
      await this.wait(
        member.roles.remove(roleId, 'Jellyport verified Stripe subscription expiry'),
        20_000,
      );
      this.checkActive();
      if (this.client !== context.client || this.settings !== context.settings) throw new Stopped();
      guard();
    } catch (error) {
      if (error instanceof Stopped) throw error;
      throw new BotError(
        'Discord subscriber role removal could not be confirmed. Check the cleanup report and bot permissions.',
      );
    }
  }

  async memberTagState(
    userId: string,
  ): Promise<{ id: string; username: string; roles: string[] } | null> {
    let member: GuildMember;
    try {
      member = await this.fetchMember(userId);
    } catch (error) {
      // Only a confirmed missing-member REST response is safe to skip. An outage
      // or permission error must still stop a review instead of implying absence.
      if (error instanceof MissingMember) return null;
      throw error;
    }
    if (
      !recipientEligible(member.guild.id, this.settings.discord_guild_id, {
        bot: member.user.bot,
        roleIds: member.roles.cache.keys(),
      })
    )
      throw new BotError('Organizational roles can only be applied to human server members.');
    return { id: member.id, username: member.user.username, roles: [...member.roles.cache.keys()] };
  }

  async updateTagRoles(
    userId: string,
    add: string[],
    remove: string[],
    guard?: () => void,
  ): Promise<void> {
    if (
      !Array.isArray(add) ||
      !Array.isArray(remove) ||
      add.length > 2 ||
      remove.length > 2 ||
      [...add, ...remove].some((id) => typeof id !== 'string' || snowflake(id) !== id) ||
      new Set([...add, ...remove]).size !== add.length + remove.length
    )
      throw new BotError('Select distinct configured organizational roles.');
    const context = await this.tagRoleContext();
    const configured = [
      context.settings.discord_emby_role_id,
      context.settings.discord_jellyfin_role_id,
    ].filter((id): id is string => typeof id === 'string' && id !== '');
    if (
      !configured.length ||
      new Set(configured).size !== configured.length ||
      [...add, ...remove].some((id) => !configured.includes(id))
    )
      throw new BotError(
        'Only the distinct Emby and Jellyfin organizational roles can be updated.',
      );
    // Validate every configured role before writing, including removals. An unsafe role
    // configuration must never repurpose a subscription or administrator role.
    for (const id of configured) {
      const role = context.roles.get(id);
      if (!role || !this.manageableTagRole(role, context))
        throw new BotError(
          'Organizational roles must have no server permissions, be below the bot’s highest role, and differ from admin and subscription roles. The bot needs Manage Roles permission.',
        );
    }
    const member = await this.fetchMember(userId);
    if (
      !recipientEligible(member.guild.id, context.guild.id, {
        bot: member.user.bot,
        roleIds: member.roles.cache.keys(),
      })
    )
      throw new BotError('Organizational roles can only be applied to human server members.');
    try {
      // Use Discord's individual role endpoints, never a replacement member role list.
      // This leaves subscription, family, and every other unrelated role untouched.
      for (const id of add) {
        this.checkActive();
        if (this.client !== context.client || this.settings !== context.settings)
          throw new Stopped();
        guard?.();
        if (!member.roles.cache.has(id))
          await this.wait(member.roles.add(id, 'Jellyport media account organization'), 20_000);
      }
      for (const id of remove) {
        this.checkActive();
        if (this.client !== context.client || this.settings !== context.settings)
          throw new Stopped();
        guard?.();
        if (member.roles.cache.has(id))
          await this.wait(member.roles.remove(id, 'Jellyport media account organization'), 20_000);
      }
    } catch (error) {
      if (error instanceof Stopped) throw error;
      throw new BotError(
        'Discord organizational roles could not be updated. Preview again before retrying.',
      );
    }
  }

  async searchMembers(query: string): Promise<DiscordMemberSearchResult> {
    const normalized = typeof query === 'string' ? query.trim().replace(/^@/, '') : '';
    if (normalized.length < 2 || normalized.length > 64 || /\p{C}/u.test(normalized))
      throw new BotError('Enter 2–64 characters from a Discord username or server nickname.');
    const guild = this.guild();
    const client = this.client;
    try {
      // Search is a fresh, bounded REST query, without enumerating the full guild or
      // requiring the privileged gateway members intent used by role reconciliation.
      const candidates = [
        ...(
          await this.wait(
            guild.members.search({ query: normalized, limit: 26, cache: false }),
            20_000,
          )
        ).values(),
      ];
      this.checkActive();
      if (this.client !== client) throw new Stopped();
      const summaries = new Map<string, DiscordMemberSummary>();
      for (const member of candidates) {
        const id = snowflake(member.id);
        if (
          !id ||
          snowflake(member.user.id) !== id ||
          typeof member.user.bot !== 'boolean' ||
          member.partial ||
          !recipientEligible(member.guild.id, this.settings.discord_guild_id, {
            bot: member.user.bot,
            roleIds: member.roles.cache.keys(),
          }) ||
          typeof member.user.username !== 'string' ||
          !member.user.username ||
          member.user.username.length > 32 ||
          /\p{C}/u.test(member.user.username)
        )
          continue;
        if (summaries.has(id)) continue;
        const label = (value: unknown): string | null =>
          typeof value === 'string' &&
          value.length > 0 &&
          [...value].length <= 64 &&
          !/\p{C}/u.test(value)
            ? value
            : null;
        summaries.set(id, {
          id,
          username: member.user.username,
          display_name: label(member.user.globalName),
          nickname: label(member.nickname),
          membership_active: recipientEligible(member.guild.id, this.settings.discord_guild_id, {
            bot: member.user.bot,
            roleIds: member.roles.cache.keys(),
            memberRoleId: this.settings.discord_member_role_id,
          }),
        });
      }
      const members = [...summaries.values()].sort(
        (left, right) =>
          Number(right.username === normalized) - Number(left.username === normalized) ||
          left.username.localeCompare(right.username) ||
          left.id.localeCompare(right.id),
      );
      return { members: members.slice(0, 25), truncated: candidates.length > 25 };
    } catch (error) {
      if (error instanceof Stopped)
        throw new BotError(
          'The Discord connection changed. Search again after the bot reconnects.',
        );
      throw new BotError(
        'Discord members could not be searched. Check that the bot is installed in the configured server and has access. If Discord requires it, enable Server Members Intent in the Discord Developer Portal.',
      );
    }
  }

  async membershipActive(userId: string): Promise<boolean | null> {
    try {
      const guild = this.guild();
      const client = this.client;
      const id = snowflake(userId);
      if (!id) return null;
      const member = await this.wait(
        guild.members.fetch({ user: id, force: true, cache: false }),
        20_000,
      );
      if (client !== this.client) return null;
      return recipientEligible(member.guild.id, this.settings.discord_guild_id, {
        bot: member.user.bot,
        roleIds: member.roles.cache.keys(),
        memberRoleId: this.settings.discord_member_role_id,
      });
    } catch (error) {
      return isMissingMember(error) ? false : null;
    }
  }

  /** Explicit read-only refresh; never treats a cached gateway roster as complete. */
  async listIdentityMembers(): Promise<DiscordIdentityRoster> {
    if (!this.identityRosterTask) {
      const task = this.readIdentityMembers();
      this.identityRosterTask = task;
      void task
        .finally(() => {
          if (this.identityRosterTask === task) this.identityRosterTask = null;
        })
        .catch(() => {});
    }
    // Independent callers cannot modify one another's review inputs.
    return structuredClone(await this.identityRosterTask);
  }

  private async readIdentityMembers(): Promise<DiscordIdentityRoster> {
    if (!botIntents(this.settings).includes(GatewayIntentBits.GuildMembers))
      throw new BotError(
        'A full Discord roster requires Server Members Intent. Enable it in the Discord Developer Portal and configure Stripe membership, organization role synchronization, trusted messages, or membership role events in Jellyport before refreshing.',
      );
    const guild = this.guild();
    const client = this.client;
    const settings = this.settings;
    const deadline = AbortSignal.timeout(60_000);
    const members: DiscordIdentityRoster['members'] = [];
    const seen = new Set<string>();
    let after: string | undefined;
    let count = 0;
    const expected = guild.memberCount;
    try {
      if (!Number.isSafeInteger(expected) || expected < 1) throw new Error('Unverified guild size');
      for (;;) {
        // Discord documents limit <=1000 and an `after` cursor containing the
        // highest prior user ID. cache:false bounds client memory independently
        // of the gateway member cache. At the cap, one probe distinguishes an
        // exactly-full roster from an incomplete one without retaining more.
        const limit = count === 10_000 ? 1 : 1000;
        const page = await this.wait(
          guild.members.list({ limit, cache: false, ...(after ? { after } : {}) }),
          20_000,
          deadline,
        );
        this.checkActive();
        if (client !== this.client || settings !== this.settings) throw new Stopped();
        if (guild.memberCount !== expected || page.size > limit || count + page.size > expected)
          throw new Error('Invalid roster page');
        if (count === 10_000) {
          if (!page.size && expected !== count) throw new Error('Incomplete roster');
          return { members, complete: page.size === 0, fetched_at: new Date().toISOString() };
        }
        let last = after ?? '0';
        for (const [key, member] of page) {
          const id = snowflake(member.id);
          if (
            !id ||
            snowflake(key) !== id ||
            snowflake(member.user.id) !== id ||
            (after !== undefined && BigInt(id) <= BigInt(after)) ||
            seen.has(id) ||
            snowflake(member.guild.id) !== snowflake(settings.discord_guild_id) ||
            member.partial ||
            typeof member.user.bot !== 'boolean'
          )
            throw new Error('Invalid roster member');
          seen.add(id);
          count++;
          if (BigInt(id) > BigInt(last)) last = id;
          if (member.user.bot) continue;
          if (
            typeof member.user.username !== 'string' ||
            !member.user.username ||
            member.user.username.length > 32 ||
            /\p{C}/u.test(member.user.username) ||
            member.roles.cache.size > 250
          )
            throw new Error('Invalid roster identity');
          const roles = [...member.roles.cache.keys()].map((role) => snowflake(role));
          if (roles.some((role) => !role)) throw new Error('Invalid roster role');
          const label = (value: unknown): string | undefined =>
            typeof value === 'string' &&
            value.length > 0 &&
            [...value].length <= 64 &&
            !/\p{C}/u.test(value)
              ? value
              : undefined;
          const display = label(member.user.globalName);
          const nickname = label(member.nickname);
          members.push({
            id,
            username: member.user.username,
            joined_at: member.joinedAt?.toISOString() ?? '',
            ...(display ? { display_name: display } : {}),
            ...(nickname ? { nickname } : {}),
            roles: roles as string[],
          });
        }
        if (page.size < limit) {
          if (count !== expected) throw new Error('Incomplete roster');
          return { members, complete: true, fetched_at: new Date().toISOString() };
        }
        if (last === after) throw new Error('Invalid roster cursor');
        after = last;
      }
    } catch (error) {
      if (error instanceof Stopped)
        throw new BotError(
          'The Discord connection changed. Refresh the roster after the bot reconnects.',
        );
      throw new BotError(
        'The full Discord roster could not be read. Check bot access and Server Members Intent in the Discord Developer Portal. No complete roster was adopted.',
      );
    }
  }

  async activeMemberPage(after?: string): Promise<{ members: Identity[]; next?: string } | null> {
    const settings = this.settings;
    const role = snowflake(settings.discord_member_role_id);
    if (
      !settings.discord_role_events ||
      !role ||
      (after !== undefined && snowflake(after) !== after)
    )
      return null;
    try {
      const guild = this.guild();
      const client = this.client;
      // A single fresh REST page advances by the highest raw member ID, even
      // when there are no eligible subscribers in the page.
      const limit = DISCORD_DISCOVERY_PAGE_SIZE;
      const page = await this.wait(
        guild.members.list({ limit, cache: false, ...(after ? { after } : {}) }),
        20_000,
      );
      this.checkActive();
      if (client !== this.client || settings !== this.settings || page.size > limit) return null;
      let last = after ?? '0';
      for (const [key, member] of page) {
        const id = snowflake(member.id);
        if (
          !id ||
          snowflake(key) !== id ||
          snowflake(member.user.id) !== id ||
          (after && BigInt(id) <= BigInt(after))
        )
          return null;
        if (BigInt(id) > BigInt(last)) last = id;
      }
      const members = [...page.values()]
        .filter((member) =>
          recipientEligible(member.guild.id, settings.discord_guild_id, {
            bot: member.user.bot,
            roleIds: member.roles.cache.keys(),
            memberRoleId: role,
          }),
        )
        .map((member) => ({ id: member.id, username: member.user.username }));
      return { members, ...(page.size === limit ? { next: last } : {}) };
    } catch {
      return null;
    }
  }

  async matchingUsername(username: string): Promise<Identity | null> {
    const result = await this.searchMembers(username);
    // Nicknames may collide with usernames, and a truncated prefix query is
    // incomplete. Only a unique complete match to the actual username is safe.
    if (result.truncated) return null;
    const matches = result.members.filter((member) => member.username === username);
    return matches.length === 1 ? { id: matches[0]!.id, username: matches[0]!.username } : null;
  }

  async sendCredentials(
    userId: string,
    username: string,
    password: string,
    serverUrl: string,
    requireMembership = true,
    message?: string,
    onboarding?: OnboardingDelivery,
    checkRecipient?: (id: string, username: string) => void,
  ): Promise<BotMessageReceipt> {
    let member: GuildMember;
    let content: string;
    try {
      member = onboarding
        ? await this.fetchOnboardingMember(userId)
        : await this.fetchMember(userId);
      const recipientId = snowflake(userId);
      if (
        member.partial ||
        member.id !== recipientId ||
        member.user.id !== recipientId ||
        !recipientEligible(member.guild.id, this.settings.discord_guild_id, {
          bot: member.user.bot,
          roleIds: member.roles.cache.keys(),
          memberRoleId: requireMembership ? this.settings.discord_member_role_id : undefined,
        })
      )
        throw new BotError(
          'The recipient must be the selected human server member with the configured membership role.',
        );
      content =
        message === undefined
          ? credentialMessage(
              username,
              password,
              serverUrl || String(this.settings.jellyfin_public_url ?? ''),
              this.settings.credential_message_template ?? DEFAULT_CREDENTIAL_MESSAGE_TEMPLATE,
            )
          : discordCredentialContent(message);
      this.checkActive();
      if (onboarding) this.guardOnboardingDelivery(member, onboarding);
      checkRecipient?.(member.id, member.user.username);
    } catch (error) {
      throw new DiscordDeliveryError(
        'unavailable',
        error instanceof BotError || error instanceof ServiceError ? error.message : undefined,
      );
    }
    let delivered: Message;
    try {
      delivered = await this.wait(
        member.send({
          content,
          allowedMentions: { parse: [], repliedUser: false },
          flags: MessageFlags.SuppressEmbeds,
        }),
        20_000,
      );
    } catch (error) {
      throw credentialSendError(error);
    }
    return {
      content,
      ...(snowflake(delivered.id) ? { message_id: delivered.id } : {}),
      ...(snowflake(delivered.channelId) ? { channel_id: delivered.channelId } : {}),
      sent_at:
        delivered.createdAt instanceof Date && Number.isFinite(delivered.createdAt.getTime())
          ? delivered.createdAt.toISOString()
          : new Date().toISOString(),
    };
  }

  async deliver(
    userId: string,
    username: string,
    password: string,
    serverUrl: string,
    requireMembership = true,
    message?: string,
  ): Promise<BotMessageReceipt> {
    return this.sendCredentials(userId, username, password, serverUrl, requireMembership, message);
  }

  private async adminIdentity(userId: string): Promise<GuildMember> {
    const id = snowflake(userId);
    const guild = this.guild();
    const client = this.client;
    const settings = this.settings;
    const current = () => {
      this.checkActive();
      if (this.client !== client || this.settings !== settings || this.guild().id !== guild.id)
        throw new Stopped();
    };
    let member: GuildMember;
    let administrator = false;
    let adminRoleId: string | null = null;
    try {
      // GuildMember.permissions uses the gateway role cache. Fetch the owner and
      // full role definitions before authorizing so a retained role cannot keep
      // stale Administrator permission after that permission has been revoked.
      const freshGuild = await this.wait(guild.fetch(), 20_000);
      current();
      if (freshGuild.id !== guild.id) throw new Stopped();
      const ownerId = snowflake(freshGuild.ownerId);
      const roles = await this.wait(freshGuild.roles.fetch(undefined, { cache: false }), 20_000);
      current();
      member = await this.fetchMember(userId);
      current();
      const roleIds = new Set([guild.id, ...member.roles.cache.keys()]);
      administrator =
        ownerId === id ||
        [...roleIds].some((roleId) => {
          const role = roles.get(roleId);
          return (
            role?.guild.id === guild.id &&
            typeof role.permissions.bitfield === 'bigint' &&
            (role.permissions.bitfield & PermissionFlagsBits.Administrator) !== 0n
          );
        });
      const configuredRole = snowflake(settings.discord_admin_role_id);
      if (configuredRole && roles.get(configuredRole)?.guild.id === guild.id)
        adminRoleId = configuredRole;
    } catch (error) {
      if (error instanceof Stopped || error instanceof BotError) throw error;
      throw new BotError(
        'Discord administrator access could not be verified. Check bot access and try again.',
      );
    }
    if (
      !id ||
      member.id !== id ||
      member.user.id !== id ||
      member.partial ||
      member.user.bot ||
      !commandAuthorized(member.guild.id, settings.discord_guild_id, {
        administrator,
        roleIds: member.roles.cache.keys(),
        adminRoleId,
      })
    )
      throw new BotError(
        'This command requires server Administrator permission or the configured admin role.',
      );
    return member;
  }

  private async sendAdminPrivate(
    userId: string,
    content: string,
    current: () => boolean = () => true,
  ): Promise<Identity> {
    const client = this.client;
    const settings = this.settings;
    this.checkActive();
    if (!current()) throw new Stopped();
    const member = await this.adminIdentity(userId);
    this.checkActive();
    // Recipient configuration may change while Discord verifies this member. No
    // cached role snapshot or stale alert generation can authorize the send.
    if (this.client !== client || this.settings !== settings || !current()) throw new Stopped();
    this.guild();
    try {
      await this.wait(
        member.send({
          content,
          allowedMentions: { parse: [], repliedUser: false },
          flags: MessageFlags.SuppressEmbeds,
        }),
        20_000,
      );
    } catch (error) {
      if (error instanceof Stopped) throw error;
      throw new BotError(
        'The private admin message could not be delivered. Allow direct messages from this server and try again. Nothing was posted in a server channel.',
      );
    }
    this.checkActive();
    if (this.client !== client || this.settings !== settings || !current()) throw new Stopped();
    return { id: member.id, username: member.user.username };
  }

  private async prepare(interaction: ChatInputCommandInteraction): Promise<Identity> {
    this.checkActive();
    await this.wait(interaction.deferReply({ flags: MessageFlags.Ephemeral }), 20_000);
    this.checkActive();
    if (
      !interaction.guildId ||
      snowflake(interaction.guildId) !== snowflake(this.settings.discord_guild_id)
    ) {
      throw new BotError('This command is restricted to the configured Discord server.');
    }
    const member = await this.adminIdentity(interaction.user.id);
    return { id: member.id, username: member.user.username };
  }

  private async reply(interaction: ChatInputCommandInteraction, content: string): Promise<void> {
    this.checkActive();
    try {
      const options = {
        content,
        allowedMentions: { parse: [] as never[], repliedUser: false },
        flags: MessageFlags.Ephemeral | MessageFlags.SuppressEmbeds,
      };
      if (interaction.deferred || interaction.replied)
        await this.wait(interaction.followUp(options), 20_000);
      else await this.wait(interaction.reply(options), 20_000);
    } catch (error) {
      if (error instanceof Stopped) throw error;
      this.error = 'A Discord command response could not be delivered.';
    }
  }

  private message(kind: BotMessageTemplateId, values: Record<string, string>): string {
    return renderConfiguredBotMessage(kind, this.settings.bot_message_templates, values);
  }

  async handleCreate(
    interaction: ChatInputCommandInteraction,
    user: { id: string },
    username?: string | null,
    tierId?: string | null,
  ): Promise<void> {
    let message: string;
    try {
      await this.prepare(interaction);
      const identity = await this.recipientIdentity(
        user.id,
        this.service.recipientRequiresMembershipRole?.(user.id) ??
          this.service.recipientRequiresSubscription?.(user.id) ??
          true,
      );
      const mapping = !this.service.provisionMembership
        ? this.service.resolveDiscordMapping?.(identity.id)
        : null;
      if (mapping?.discord_user_id === identity.id)
        throw new BotError(
          'This member has a verified Emby migration mapping. Use /jellyport migrate to preserve their data and use the approved Jellyfin destination.',
        );
      if (username != null && username !== identity.username)
        throw new BotError(
          "New account usernames must match the recipient's current Discord username.",
        );
      this.checkActive();
      if (tierId != null && !this.service.provisionMembership)
        throw new BotError('Tier provisioning is unavailable. Use the Jellyport web page.');
      const job = this.service.provisionMembership
        ? await this.service.provisionMembership(identity.id, tierId ?? undefined)
        : await this.service.createAccount(identity.username, identity.id);
      this.checkActive();
      message = configuredJobMessage(this.settings, 'job_queued', job);
    } catch (error) {
      if (error instanceof Stopped) throw error;
      message =
        error instanceof BotError
          ? error.message
          : 'Account creation could not be queued. Check the Jellyport web page.';
      message = this.message('command_error', { message });
    }
    await this.reply(interaction, message);
  }

  async handleMigrate(
    interaction: ChatInputCommandInteraction,
    user: { id: string },
    embyUsername?: string | null,
  ): Promise<void> {
    let message: string;
    try {
      await this.prepare(interaction);
      const identity = await this.recipientIdentity(
        user.id,
        this.service.recipientRequiresMembershipRole?.(user.id) ??
          this.service.recipientRequiresSubscription?.(user.id) ??
          true,
      );
      const proposedMappings = this.service.resolveDiscordMappings
        ? this.service.resolveDiscordMappings(identity.id)
        : [this.service.resolveDiscordMapping?.(identity.id)].filter(
            (mapping): mapping is UserMapping => !!mapping,
          );
      // A saved display label is not an identity. Only an exact verified Discord ID may
      // select a source whose name differs from the live member's username.
      const mappings = proposedMappings.filter(
        (mapping) => mapping.discord_user_id === identity.id,
      );
      if (mappings.length > 1 && embyUsername == null)
        throw new BotError(
          'This member has multiple mapped Emby accounts. Select the exact emby_username to migrate, or review User mappings in the web page.',
        );
      const users = await this.service.embyUsers();
      this.checkActive();
      const matches = users.filter((item) =>
        mappings.length === 1 && embyUsername == null
          ? item.Id === mappings[0]!.source_user_id
          : item.Name === (embyUsername ?? identity.username),
      );
      if (matches.length !== 1 || !matches[0]!.Id)
        throw new BotError(
          'No unique Emby user matches that exact username. Check the Emby user list in the web page.',
        );
      const id = String(matches[0]!.Id);
      if (mappings.length && !mappings.some((mapping) => mapping.source_user_id === id))
        throw new BotError(
          "That Emby account differs from this member's verified mapping. Review User mappings in the web page before migrating.",
        );
      const job = await this.service.migrateUsers([id], { [id]: identity.id });
      this.checkActive();
      message = configuredJobMessage(this.settings, 'job_queued', job);
    } catch (error) {
      if (error instanceof Stopped) throw error;
      message =
        error instanceof BotError
          ? error.message
          : 'Migration could not be queued. Check the Jellyport web page.';
      message = this.message('command_error', { message });
    }
    await this.reply(interaction, message);
  }

  async handleStatus(interaction: ChatInputCommandInteraction, jobId: string): Promise<void> {
    let message: string;
    try {
      await this.prepare(interaction);
      if (!/^[A-Za-z0-9_-]{1,80}$/.test(jobId))
        throw new BotError('Enter a valid Jellyport job ID.');
      const job = this.service.getJob(jobId);
      if (!job) throw new BotError('That Jellyport job could not be found.');
      message = configuredJobMessage(this.settings, 'job_status', job);
    } catch (error) {
      if (error instanceof Stopped) throw error;
      message =
        error instanceof BotError
          ? error.message
          : 'Job status could not be read. Check the Jellyport web page.';
      message = this.message('command_error', { message });
    }
    await this.reply(interaction, message);
  }

  async handleAdminAlerts(interaction: ChatInputCommandInteraction, action: string): Promise<void> {
    let message: string;
    try {
      const identity = await this.prepare(interaction);
      const alerts = this.service.adminAlerts;
      if (!alerts)
        throw new BotError(
          'Private admin notifications are unavailable. Check the Jellyport web page.',
        );
      const settings = this.settings;
      const client = this.client;
      const current = () => this.client === client && this.settings === settings;
      if (action === 'enable' || action === 'test') {
        await this.sendAdminPrivate(
          identity.id,
          this.message('admin_test', {
            username: identity.username,
            server_url: settings.jellyfin_public_url || '',
          }),
          current,
        );
        if (action === 'enable') {
          // Verify authority again after the test DM, before persisting any recipient.
          const verified = await this.adminIdentity(identity.id);
          this.checkActive();
          if (!current()) throw new Stopped();
          alerts.enable(
            {
              guild_id: String(settings.discord_guild_id),
              user_id: verified.id,
              username: verified.user.username,
            },
            settings as AppSettings,
          );
          message =
            'Private admin notifications are enabled for you. Future notices will be sent by direct message; command replies are visible only to you.';
        } else {
          message =
            'A private test message was sent to you. The selected notification recipient was not changed.';
        }
      } else if (action === 'disable') {
        const status = alerts.status(settings as AppSettings);
        if (status.recipient_id && status.recipient_id !== identity.id)
          throw new BotError(
            'You can only disable your own private admin notifications. Use the Jellyport web page to review the selected recipient.',
          );
        alerts.disable(identity.id);
        message = 'Your private admin notifications are disabled.';
      } else if (action === 'status') {
        const status = alerts.status(settings as AppSettings);
        message = status.enabled
          ? status.recipient_id === identity.id
            ? 'Private admin notifications are enabled for you. Notices are sent only by direct message.'
            : 'Private admin notifications are enabled for another verified administrator. Use Enable for me to select yourself.'
          : 'Private admin notifications are disabled. Use Enable for me to receive them by direct message.';
        if (status.last_error)
          message +=
            ' The last private delivery failed. Check the Jellyport web page or send yourself a test.';
      } else {
        throw new BotError(
          'Choose enable, disable, test, or status for private admin notifications.',
        );
      }
      message = this.message('admin_settings', { message });
    } catch (error) {
      if (error instanceof Stopped) throw error;
      // Storage, Discord, and notification state exceptions can contain private
      // identifiers or upstream details. Only our fixed bot errors are displayed.
      message =
        error instanceof BotError
          ? error.message
          : 'Private admin notification settings could not be changed. Check the Jellyport web page.';
      message = this.message('command_error', { message });
    }
    await this.reply(interaction, message);
  }

  async handleSubscriptionMessage(message: Message): Promise<void> {
    const settings = this.settings;
    if (
      !settings.discord_message_events ||
      !message.guild ||
      snowflake(message.guild.id) !== snowflake(settings.discord_guild_id) ||
      snowflake(message.channelId) !== snowflake(settings.discord_subscription_channel_id) ||
      !message.author.bot ||
      snowflake(message.author.id) !== snowflake(settings.discord_subscription_bot_id) ||
      message.webhookId != null
    )
      return;
    const identityId = parseMee6Identity(message.content);
    if (identityId) {
      try {
        const identity = await this.recipientIdentity(identityId, false);
        this.checkActive();
        this.onIdentityHint?.({ ...identity, tier: '', source_event: message.id });
      } catch (error) {
        if (error instanceof Stopped) throw error;
        this.error = 'A MEE6 identity hint could not be verified. Check Discord connectivity.';
      }
      return;
    }
    const parsed = parseSubscriptionMessage(
      message.content,
      settings.subscription_message_patterns,
    );
    if (!parsed) return;
    let identity: Identity | null = null;
    try {
      if (parsed.discord_user_id)
        identity = await this.recipientIdentity(String(parsed.discord_user_id), false);
      else if (parsed.username) identity = await this.matchingUsername(String(parsed.username));
    } catch (error) {
      if (error instanceof Stopped) throw error;
    }
    this.checkActive();
    try {
      if (parsed.action === 'subscribe' && identity)
        this.onIdentityHint?.({
          ...identity,
          tier: parsed.detail,
          source_event: message.id,
        });
      if (settings.new_subscriber_source === 'mee6_roles' && parsed.action === 'subscribe') return;
      await this.service.recordSubscription({
        ...parsed,
        id: message.id,
        guild_id: message.guild.id,
        discord_authority: discordAuthority(settings),
        discord_user_id: identity?.id ?? null,
        username: identity?.username ?? parsed.username,
        source: 'mee6_message',
        emitted_at: message.createdAt.toISOString(),
      });
    } catch (error) {
      if (error instanceof Stopped) throw error;
      this.error = 'A subscription event could not be recorded. Check the Jellyport web page.';
    }
  }

  async handleMemberUpdate(
    before: GuildMember | PartialGuildMember,
    after: GuildMember,
  ): Promise<void> {
    const settings = this.settings;
    const role = snowflake(settings.discord_member_role_id);
    if (
      before.partial !== false ||
      after.partial !== false ||
      before.user.partial ||
      after.user.partial ||
      before.user.bot !== false ||
      after.user.bot !== false ||
      snowflake(after.id) !== after.id ||
      before.user.id !== before.id ||
      after.user.id !== after.id ||
      before.id !== after.id ||
      before.guild.id !== after.guild.id ||
      snowflake(after.guild.id) !== after.guild.id ||
      after.guild.id !== settings.discord_guild_id
    )
      return;
    if (settings.new_subscriber_source === 'mee6_roles' || !settings.discord_role_events || !role)
      return;
    const prior = before.roles.cache;
    const current = after.roles.cache;
    const hadRole = prior.has(role),
      hasRole = current.has(role);
    if (hadRole === hasRole) return;
    this.checkActive();
    try {
      await this.service.recordSubscription({
        id: randomUUID(),
        guild_id: after.guild.id,
        discord_authority: discordAuthority(settings),
        discord_user_id: after.id,
        username: after.user.username,
        action: hasRole ? 'subscribe' : 'expire',
        source: 'discord_role',
        detail: hasRole ? 'Membership role added.' : 'Membership role removed.',
        emitted_at: new Date().toISOString(),
      });
    } catch {
      this.error = 'A membership role event could not be recorded. Check the Jellyport web page.';
    }
  }

  async sendCutover(
    owner: string,
    guildId: string,
    username: string,
    publicUrl: string,
    guard: () => void,
  ): Promise<void> {
    const settings = this.settings;
    if (snowflake(owner) !== owner || guildId !== settings.discord_guild_id)
      throw new BotError('Review the confirmed Discord owner and server.');
    const member = await this.fetchMember(owner);
    if (
      settings !== this.settings ||
      member.guild.id !== guildId ||
      member.id !== owner ||
      member.user.id !== owner ||
      member.user.bot !== false ||
      member.partial ||
      member.user.partial
    )
      throw new BotError('The Discord owner could not be verified for this cutover.');
    const content = discordCredentialContent(
      'Your Emby access is now off. Sign in to Jellyfin as ' +
        username +
        '.' +
        (publicUrl ? '\n' + publicUrl : ''),
    );
    this.checkActive();
    guard();
    try {
      await this.wait(
        member.send({
          content,
          allowedMentions: { parse: [], repliedUser: false },
          flags: MessageFlags.SuppressEmbeds,
        }),
        20_000,
      );
    } catch {
      throw new BotError('Discord did not confirm the cutover message.');
    }
  }

  async handleMemberRemove(member: GuildMember | PartialGuildMember): Promise<void> {
    if (
      this.settings.new_subscriber_source === 'mee6_roles' ||
      !this.settings.discord_role_events ||
      member.user.bot ||
      snowflake(member.guild.id) !== snowflake(this.settings.discord_guild_id)
    )
      return;
    this.checkActive();
    try {
      await this.service.recordSubscription({
        id: randomUUID(),
        guild_id: member.guild.id,
        discord_authority: discordAuthority(this.settings),
        discord_user_id: member.id,
        username: member.user.username,
        action: 'expire',
        source: 'discord_role',
        detail: 'Member left the Discord server.',
        emitted_at: new Date().toISOString(),
      });
    } catch {
      this.error = 'A membership departure could not be recorded. Check the Jellyport web page.';
    }
  }
}

function isMissingMember(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const object = error as { code?: unknown; status?: unknown };
  return object.code === 10007 || object.status === 404;
}
