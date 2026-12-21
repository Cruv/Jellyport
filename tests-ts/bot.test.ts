import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  Collection,
  DiscordAPIError,
  Events,
  GatewayIntentBits,
  MessageFlags,
  PermissionFlagsBits,
  RESTJSONErrorCodes,
  type ChatInputCommandInteraction,
  type Client,
  type ClientOptions,
  type GuildMember,
  type Message,
} from 'discord.js';
import {
  BotError,
  BotManager,
  botCommand,
  botIntents,
  commandAuthorized,
  credentialMessage,
  jobStatusMessage,
  parseSubscriptionMessage,
  recipientEligible,
  snowflake,
  type BotService,
} from '../server/bot.js';
import type { Settings } from '../server/types.js';
import type { UserMapping } from '../server/user-mappings.js';
import { accountCredentialMessage, discordCredentialContent } from '../server/credentials.js';

function member(
  id = '22',
  username = 'jlogan35',
  options: {
    roles?: string[];
    admin?: boolean;
    bot?: boolean;
    guildId?: string;
    displayName?: string;
    nickname?: string | null;
  } = {},
) {
  return {
    id,
    partial: false,
    user: { id, username, globalName: options.displayName ?? null, bot: options.bot ?? false },
    displayName: 'Display alias',
    nickname: options.nickname === undefined ? 'Display alias' : options.nickname,
    guild: { id: options.guildId ?? '123' },
    roles: {
      cache: new Collection((options.roles ?? ['55']).map((role) => [role, { id: role }] as const)),
    },
    permissions: { has: vi.fn(() => options.admin ?? false) },
    send: vi.fn(async (_options: unknown) => ({})),
  };
}

function interaction(guildId: string | null = '123') {
  const request = {
    guildId,
    user: { id: '11' },
    deferred: false,
    replied: false,
    deferReply: vi.fn(async (_options: unknown) => {
      request.deferred = true;
      return {};
    }),
    followUp: vi.fn(async (_options: unknown) => ({})),
    reply: vi.fn(async (_options: unknown) => ({})),
  };
  return request;
}

function asInteraction(value: ReturnType<typeof interaction>) {
  return value as unknown as ChatInputCommandInteraction;
}
function asMember(value: ReturnType<typeof member>) {
  return value as unknown as GuildMember;
}

function subscriptionMessage(overrides: Record<string, unknown> = {}) {
  return {
    id: '1000',
    guild: { id: '123' },
    channelId: '700',
    author: { id: '800', bot: true },
    webhookId: null,
    content: 'Good news captain! <@22> just subscribed to Sloop Crewman Plan!',
    createdAt: new Date('2026-10-07T00:00:00Z'),
    ...overrides,
  } as unknown as Message;
}

const managers: BotManager[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const manager of managers.splice(0)) await manager.stop();
});

async function fixture(extra: Partial<Settings> = {}) {
  const service = {
    createAccount: vi.fn(async () => ({
      id: 'job_1',
      status: 'queued',
      password: 'NEVER-IN-CHANNEL',
    })),
    migrateUsers: vi.fn(async () => ({ id: 'job_2', status: 'queued' })),
    embyUsers: vi.fn(async () => [{ Id: 'emby_1', Name: 'jlogan35' }]),
    resolveDiscordMapping: vi.fn((_discordId: string): UserMapping | null => null),
    getJob: vi.fn(() => ({
      id: 'job_1',
      status: 'running',
      processed: 1,
      total: 2,
      password: 'SECRET',
    })),
    recordSubscription: vi.fn(async (_event: Record<string, unknown>) => ({})),
    reconcileMemberships: vi.fn(async () => {}),
  };
  const admin = member('11', 'server_admin', { roles: ['99'] });
  const recipient = member();
  const guild = {
    memberCount: 1,
    id: '123',
    ownerId: '777',
    available: true,
    roles: {
      fetch: vi.fn(
        async () =>
          new Collection([
            ['123', tagRole('123', '@everyone', { position: 0 })],
            ['99', tagRole('99', 'Jellyport admin')],
            [
              '98',
              tagRole('98', 'Server admin', { permissions: PermissionFlagsBits.Administrator }),
            ],
            ['55', tagRole('55', 'Subscriber')],
          ]),
      ),
    },
    members: {
      fetch: vi.fn(async (options: { user: string; force: boolean; cache: boolean }) =>
        options.user === '11' ? admin : recipient,
      ),
      list: vi.fn(async (_options: unknown) => new Collection([['22', recipient]])),
      search: vi.fn(async (_options: unknown) => new Collection([['22', recipient]])),
    },
    commands: { set: vi.fn(async (_commands: unknown) => new Collection()) },
  };
  Object.assign(guild, { fetch: vi.fn(async () => guild) });
  const client = Object.assign(new EventEmitter(), {
    ready: true,
    isReady: vi.fn(() => client.ready),
    guilds: { cache: new Collection([['123', guild]]) },
    login: vi.fn(async (_token: string) => 'token'),
    destroy: vi.fn(async () => {
      client.ready = false;
    }),
  });
  const factory = vi.fn((_options: ClientOptions) => client as unknown as Client);
  const manager = new BotManager(service as unknown as BotService, { clientFactory: factory });
  managers.push(manager);
  const settings: Partial<Settings> = {
    discord_enabled: true,
    discord_bot_token: 'example-token',
    discord_guild_id: '123',
    discord_admin_role_id: '99',
    discord_member_role_id: '55',
    jellyfin_public_url: 'https://jellyfin.example.test',
    ...extra,
  };
  await manager.restart(settings);
  return { service, admin, recipient, guild, client, manager, settings, factory };
}

function tagRole(
  id: string,
  name: string,
  options: { position?: number; managed?: boolean; permissions?: bigint } = {},
) {
  const position = options.position ?? 2;
  return {
    id,
    name,
    guild: { id: '123' },
    position,
    managed: options.managed ?? false,
    permissions: { bitfield: options.permissions ?? 0n },
    comparePositionTo: vi.fn((other: { position: number }) => position - other.position),
  };
}

async function roleFixture(extra: Partial<Settings> = {}) {
  const base = await fixture({
    discord_emby_role_id: '66',
    discord_jellyfin_role_id: '77',
    ...extra,
  });
  const roles = new Collection([
    ['123', tagRole('123', '@everyone', { position: 0 })],
    ['66', tagRole('66', 'Emby only')],
    ['77', tagRole('77', 'Jellyfin')],
    ['55', tagRole('55', 'Subscriber')],
    ['99', tagRole('99', 'Administrator')],
    ['10', tagRole('10', 'Bot', { position: 10, managed: true })],
  ]);
  const bot = member('10', 'jellyport_bot', { bot: true });
  Object.assign(bot.roles, { highest: roles.get('10') });
  bot.permissions.has.mockImplementation(() => true);
  Object.assign(base.client, { user: { id: '10' } });
  const roleManager = { fetch: vi.fn(async () => roles) };
  Object.assign(base.guild, { roles: roleManager });
  const target = member('22', 'family', { roles: ['66', '55', '44'] });
  const targetRoles = {
    add: vi.fn(async (_id: string, _reason: string) => target),
    remove: vi.fn(async (_id: string, _reason: string) => target),
    set: vi.fn(async () => target),
  };
  Object.assign(target.roles, targetRoles);
  base.guild.members.fetch.mockImplementation(async (options) => {
    if (options.user === '10') return bot;
    if (options.user === '11') return base.admin;
    return target;
  });
  return { ...base, roles, roleManager, bot, target, targetRoles };
}

describe('Discord organizational roles', () => {
  it('lists current roles and marks only harmless roles below the bot as manageable', async () => {
    const { manager, roles, roleManager, guild } = await roleFixture();
    roles.set(
      '88',
      tagRole('88', 'Privileged', { permissions: PermissionFlagsBits.Administrator }),
    );
    roles.set('89', tagRole('89', 'High', { position: 11 }));
    const result = await manager.listTagRoles();
    expect(result.can_manage_roles).toBe(true);
    expect(
      result.roles
        .filter((role) => role.manageable)
        .map((role) => role.id)
        .sort(),
    ).toEqual(['66', '77']);
    expect(
      result.roles.every((role) => Object.keys(role).sort().join(',') === 'id,manageable,name'),
    ).toBe(true);
    expect(roleManager.fetch).toHaveBeenCalledOnce();
    expect(guild.members.fetch).toHaveBeenCalledWith({ user: '10', force: true, cache: false });
  });

  it('reports missing Manage Roles permission without presenting roles as manageable', async () => {
    const { manager, bot, targetRoles } = await roleFixture();
    bot.permissions.has.mockReturnValue(false);
    expect(await manager.listTagRoles()).toMatchObject({ can_manage_roles: false });
    expect((await manager.listTagRoles()).roles.some((role) => role.manageable)).toBe(false);
    await expect(manager.updateTagRoles('22', ['77'], ['66'])).rejects.toThrow('Manage Roles');
    expect(targetRoles.add).not.toHaveBeenCalled();
    expect(targetRoles.remove).not.toHaveBeenCalled();
  });

  it('reads non-paying members and changes individual tags without replacing unrelated roles', async () => {
    const { manager, target, targetRoles } = await roleFixture();
    target.roles.cache.delete('55');
    expect(await manager.memberTagState('22')).toEqual({
      id: '22',
      username: 'family',
      roles: ['66', '44'],
    });
    await manager.updateTagRoles('22', ['77'], ['66']);
    expect(targetRoles.add).toHaveBeenCalledExactlyOnceWith(
      '77',
      'Jellyport media account organization',
    );
    expect(targetRoles.remove).toHaveBeenCalledExactlyOnceWith(
      '66',
      'Jellyport media account organization',
    );
    expect(targetRoles.set).not.toHaveBeenCalled();
    expect(target.roles.cache.has('44')).toBe(true);
  });

  it('skips confirmed departed members while preserving transport and permission failures', async () => {
    const { manager, guild, targetRoles } = await roleFixture();
    guild.members.fetch.mockRejectedValue({ code: 10007, status: 404 });
    expect(await manager.memberTagState('22')).toBeNull();
    guild.members.fetch.mockRejectedValue(new Error('PRIVATE-TOKEN transport outage'));
    await expect(manager.memberTagState('22')).rejects.toThrow('membership could not be verified');
    guild.members.fetch.mockRejectedValue({ code: 50013, status: 403 });
    await expect(manager.memberTagState('22')).rejects.toThrow('membership could not be verified');
    expect(targetRoles.add).not.toHaveBeenCalled();
    expect(targetRoles.remove).not.toHaveBeenCalled();
  });

  it.each([
    'admin',
    'subscriber',
    'everyone',
    'managed',
    'privileged',
    'higher',
    'equal',
    'missing',
    'duplicate',
  ])('rejects unsafe %s role configuration before making any writes', async (unsafe) => {
    const extra: Partial<Settings> = {};
    if (unsafe === 'admin') extra.discord_emby_role_id = '99';
    if (unsafe === 'subscriber') extra.discord_emby_role_id = '55';
    if (unsafe === 'everyone') extra.discord_emby_role_id = '123';
    if (unsafe === 'duplicate') extra.discord_emby_role_id = '77';
    const { manager, roles, targetRoles } = await roleFixture(extra);
    if (unsafe === 'managed') roles.set('66', tagRole('66', 'Managed', { managed: true }));
    if (unsafe === 'privileged')
      roles.set('66', tagRole('66', 'Can send', { permissions: PermissionFlagsBits.SendMessages }));
    if (unsafe === 'higher') roles.set('66', tagRole('66', 'Higher', { position: 11 }));
    if (unsafe === 'equal') roles.set('66', tagRole('66', 'Equal', { position: 10 }));
    if (unsafe === 'missing') roles.delete('66');
    await expect(manager.updateTagRoles('22', ['77'], [])).rejects.toThrow(BotError);
    expect(targetRoles.add).not.toHaveBeenCalled();
    expect(targetRoles.remove).not.toHaveBeenCalled();
  });

  it.each([
    [['55'], []],
    [[], ['99']],
    [['77', '77'], []],
    [['77'], ['77']],
    [['77', '66', '44'], []],
    [['077'], []],
    [['invalid'], []],
  ])('rejects arbitrary or ambiguous role updates (%j %j)', async (add, remove) => {
    const { manager, targetRoles } = await roleFixture();
    await expect(manager.updateTagRoles('22', add, remove)).rejects.toThrow(BotError);
    expect(targetRoles.add).not.toHaveBeenCalled();
    expect(targetRoles.remove).not.toHaveBeenCalled();
  });

  it('skips already satisfied changes and never writes tags for bots or other guilds', async () => {
    const { manager, guild, bot, target, targetRoles } = await roleFixture();
    await manager.updateTagRoles('22', ['66'], ['77']);
    expect(targetRoles.add).not.toHaveBeenCalled();
    expect(targetRoles.remove).not.toHaveBeenCalled();
    target.user.bot = true;
    await expect(manager.memberTagState('22')).rejects.toThrow('human server members');
    await expect(manager.updateTagRoles('22', ['77'], ['66'])).rejects.toThrow(
      'human server members',
    );
    guild.members.fetch.mockImplementation(async (options) =>
      options.user === '10' ? bot : member('22', 'outside', { guildId: '456' }),
    );
    await expect(manager.updateTagRoles('22', ['77'], ['66'])).rejects.toThrow(
      'human server members',
    );
    expect(targetRoles.add).not.toHaveBeenCalled();
    expect(targetRoles.remove).not.toHaveBeenCalled();
  });

  it('redacts role API errors and stops before a later removal after an add failure', async () => {
    const { manager, roleManager, targetRoles } = await roleFixture();
    targetRoles.add.mockRejectedValue(new Error('SECRET-TOKEN'));
    await expect(manager.updateTagRoles('22', ['77'], ['66'])).rejects.toThrow('Preview again');
    expect(targetRoles.remove).not.toHaveBeenCalled();
    roleManager.fetch.mockRejectedValue(new Error('SECRET-TOKEN'));
    await expect(manager.listTagRoles()).rejects.toThrow('roles could not be verified');
    await manager
      .listTagRoles()
      .catch((error) => expect(String(error)).not.toContain('SECRET-TOKEN'));
  });

  it('aborts a stale role update when the bot connection changes during its verification', async () => {
    const { manager, guild, settings, bot, target, targetRoles } = await roleFixture();
    let finish!: (value: ReturnType<typeof member>) => void;
    guild.members.fetch.mockImplementation(async (options) => {
      if (options.user === '10') return bot;
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    const pending = manager.updateTagRoles('22', ['77'], ['66']);
    const assertion = expect(pending).rejects.toThrow();
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    await manager.restart(settings);
    await assertion;
    finish(target);
    await Promise.resolve();
    expect(targetRoles.add).not.toHaveBeenCalled();
    expect(targetRoles.remove).not.toHaveBeenCalled();
  });
});

describe('Stripe subscriber role cleanup transport', () => {
  it('lists subscriber roles separately from informational roles and removes only the allowlisted role', async () => {
    const { manager, target, targetRoles, roles } = await roleFixture({
      new_subscriber_source: 'stripe',
    });
    roles.set(
      '88',
      tagRole('88', 'Subscriber chat', { permissions: PermissionFlagsBits.SendMessages }),
    );
    const available = await manager.listSubscriberRoles();
    expect(
      available.roles
        .filter((role) => role.manageable)
        .map((role) => role.id)
        .sort(),
    ).toEqual(['55', '88']);
    const guard = vi.fn();
    await manager.removeSubscriberRole('22', '55', ['55', '88'], guard);
    expect(targetRoles.remove).toHaveBeenCalledExactlyOnceWith(
      '55',
      'Jellyport verified Stripe subscription expiry',
    );
    expect(targetRoles.add).not.toHaveBeenCalled();
    expect(targetRoles.set).not.toHaveBeenCalled();
    expect(target.roles.cache.has('66')).toBe(true);
    expect(target.roles.cache.has('44')).toBe(true);
    expect(guard).toHaveBeenCalledTimes(5);
  });

  it.each([
    'admin',
    'organization',
    'everyone',
    'managed',
    'privileged',
    'higher',
    'equal',
    'missing',
    'duplicate',
    'unselected',
    'no-permission',
    'wrong-source',
  ])('rejects %s subscriber cleanup without a Discord write', async (unsafe) => {
    const { manager, roles, bot, targetRoles } = await roleFixture({
      new_subscriber_source: unsafe === 'wrong-source' ? 'trusted_messages' : 'stripe',
    });
    let selected = ['55'];
    let roleId = '55';
    if (unsafe === 'admin') selected = [(roleId = '99')];
    if (unsafe === 'organization') selected = [(roleId = '66')];
    if (unsafe === 'everyone') selected = [(roleId = '123')];
    if (unsafe === 'managed') roles.set('55', tagRole('55', 'Managed', { managed: true }));
    if (unsafe === 'privileged')
      roles.set('55', tagRole('55', 'Moderator', { permissions: PermissionFlagsBits.ManageGuild }));
    if (unsafe === 'higher') roles.set('55', tagRole('55', 'High', { position: 11 }));
    if (unsafe === 'equal') roles.set('55', tagRole('55', 'Equal', { position: 10 }));
    if (unsafe === 'missing') roles.delete('55');
    if (unsafe === 'duplicate') selected = ['55', '55'];
    if (unsafe === 'unselected') roleId = '44';
    if (unsafe === 'no-permission') bot.permissions.has.mockReturnValue(false);
    await expect(manager.removeSubscriberRole('22', roleId, selected, () => {})).rejects.toThrow();
    expect(targetRoles.remove).not.toHaveBeenCalled();
    expect(targetRoles.add).not.toHaveBeenCalled();
    expect(targetRoles.set).not.toHaveBeenCalled();
  });

  it('rechecks billing and exemption authority after asynchronous member reads', async () => {
    const { manager, guild, bot, target, targetRoles } = await roleFixture({
      new_subscriber_source: 'stripe',
    });
    let allowed = true;
    guild.members.fetch.mockImplementation(async ({ user }) => {
      if (user === '10') return bot;
      allowed = false;
      return target;
    });
    await expect(
      manager.removeSubscriberRole('22', '55', ['55'], () => {
        if (!allowed) throw new Error('Authority changed');
      }),
    ).rejects.toThrow('Authority changed');
    expect(targetRoles.remove).not.toHaveBeenCalled();
  });

  it.each([
    PermissionFlagsBits.ManageNicknames,
    PermissionFlagsBits.ManageGuildExpressions,
    PermissionFlagsBits.MuteMembers,
    PermissionFlagsBits.DeafenMembers,
    PermissionFlagsBits.MoveMembers,
    PermissionFlagsBits.PinMessages,
    PermissionFlagsBits.BypassSlowmode,
    1n << 62n,
  ])('rejects moderation or unknown subscriber permissions (%s)', async (permission) => {
    const { manager, roles, targetRoles } = await roleFixture({ new_subscriber_source: 'stripe' });
    roles.set('55', tagRole('55', 'Unsafe subscriber', { permissions: permission }));
    expect(
      (await manager.listSubscriberRoles()).roles.find((role) => role.id === '55')?.manageable,
    ).toBe(false);
    await expect(manager.removeSubscriberRole('22', '55', ['55'], () => {})).rejects.toThrow(
      'administrative',
    );
    expect(targetRoles.remove).not.toHaveBeenCalled();
  });

  it('checks exact human guild membership, skips already absent roles, and redacts upstream failures', async () => {
    const { manager, target, targetRoles, guild, bot } = await roleFixture({
      new_subscriber_source: 'stripe',
    });
    target.roles.cache.delete('55');
    await manager.removeSubscriberRole('22', '55', ['55'], () => {});
    expect(targetRoles.remove).not.toHaveBeenCalled();
    target.roles.cache.set('55', { id: '55' });
    target.user.bot = true;
    await expect(manager.removeSubscriberRole('22', '55', ['55'], () => {})).rejects.toThrow(
      'human',
    );
    target.user.bot = false;
    guild.members.fetch.mockImplementation(async ({ user }) =>
      user === '10' ? bot : member('23', 'wrong', { roles: ['55'] }),
    );
    await expect(manager.removeSubscriberRole('22', '55', ['55'], () => {})).rejects.toThrow(
      'exact human',
    );
    expect(targetRoles.remove).not.toHaveBeenCalled();
    guild.members.fetch.mockImplementation(async ({ user }) => (user === '10' ? bot : target));
    targetRoles.remove.mockRejectedValue(new Error('PRIVATE-TOKEN'));
    await expect(manager.removeSubscriberRole('22', '55', ['55'], () => {})).rejects.toThrow(
      'could not be confirmed',
    );
    await manager
      .removeSubscriberRole('22', '55', ['55'], () => {})
      .catch((error) => expect(String(error)).not.toContain('PRIVATE-TOKEN'));
  });

  it('stops a delayed cleanup when the bot connection is replaced', async () => {
    const { manager, guild, settings, bot, target, targetRoles } = await roleFixture({
      new_subscriber_source: 'stripe',
    });
    let finish!: (value: ReturnType<typeof member>) => void;
    guild.members.fetch.mockImplementation(async ({ user }) => {
      if (user === '10') return bot;
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    const pending = manager.removeSubscriberRole('22', '55', ['55'], () => {});
    const assertion = expect(pending).rejects.toThrow();
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    await manager.restart(settings);
    await assertion;
    finish(target);
    await Promise.resolve();
    expect(targetRoles.remove).not.toHaveBeenCalled();
  });
});

describe('Discord authorization and identity', () => {
  it.each([
    ['123', '123', true, [], undefined, true],
    ['123', '123', false, ['99'], '99', true],
    ['123', '123', false, ['55'], '99', false],
    [null, '123', true, ['99'], '99', false],
    ['456', '123', true, ['99'], '99', false],
    ['123', null, true, [], undefined, false],
    ['123', '123', false, ['0'], 'invalid', false],
    [true, '1', true, [], undefined, false],
  ])(
    'checks configured guild and fresh admin role (%s)',
    (guild, configured, admin, roles, role, expected) => {
      expect(
        commandAuthorized(guild, configured, {
          administrator: admin as boolean,
          roleIds: roles as string[],
          adminRoleId: role,
        }),
      ).toBe(expected);
    },
  );

  it.each([
    ['123', false, ['55'], '55', true],
    ['123', true, ['55'], '55', false],
    ['456', false, ['55'], '55', false],
    ['123', false, [], '55', false],
    ['123', false, [], '', true],
    ['123', false, [], 'invalid', false],
  ])('checks human recipient and membership role (%s)', (guild, bot, roles, role, expected) => {
    expect(recipientEligible(guild, '123', { bot, roleIds: roles, memberRoleId: role })).toBe(
      expected,
    );
  });

  it.each([undefined, new Date('2026-10-22T20:00:00.000Z')])(
    'returns only a fresh verified guild join date when available: %s',
    async (joinedAt) => {
      const { manager, recipient, guild } = await fixture();
      Object.assign(recipient, {
        joinedAt,
        username: 'unverified-caller-label',
        displayName: 'Friendly display name',
        nickname: 'Friendly server alias',
      });
      Object.assign(recipient.user, { createdAt: new Date('2020-01-01T00:00:00.000Z') });
      guild.members.fetch.mockClear();

      expect(await manager.recipientIdentity('22')).toEqual({
        id: '22',
        username: 'jlogan35',
        ...(joinedAt ? { joined_at: '2026-10-22T20:00:00.000Z' } : {}),
      });
      expect(guild.members.fetch).toHaveBeenCalledExactlyOnceWith({
        user: '22',
        force: true,
        cache: false,
      });
    },
  );

  it('preserves large Discord IDs and rejects unsafe number conversions', () => {
    expect(snowflake('18446744073709551615')).toBe('18446744073709551615');
    expect(snowflake('18446744073709551616')).toBeNull();
    expect(snowflake(9007199254740992)).toBeNull();
    expect(snowflake(true)).toBeNull();
    expect(snowflake('0')).toBeNull();
  });
});

describe('MEE6 parser and safe messages', () => {
  it.each([
    'Good news captain! @jlogan35 just subscribed to Sloop Crewman Plan!',
    'good NEWS captain!\t@jlogan35   just subscribed to Sloop Crewman Plan!  ',
  ])('recognizes the configured subscribe template', (content) => {
    expect(parseSubscriptionMessage(content)).toEqual({
      action: 'subscribe',
      discord_user_id: null,
      username: 'jlogan35',
      detail: 'Sloop Crewman Plan',
    });
  });

  it('recognizes mentions and keeps cancellation separate from expiry', () => {
    expect(
      parseSubscriptionMessage('Good news captain! <@!22> just subscribed to Sloop Crewman Plan!'),
    ).toMatchObject({ discord_user_id: '22', username: null });
    expect(
      parseSubscriptionMessage('Bad news captain! jlogan35  just cancelled their subscription.'),
    ).toMatchObject({ action: 'cancel', username: 'jlogan35' });
  });

  it.each([
    'create jlogan35',
    'Good news captain! Display Name just subscribed to Plan!',
    'Good news captain! <@0> just subscribed to Plan!',
    'Good news captain! @jlogan35 just subscribed to Plan! then delete everyone',
    'Bad news captain! jlogan35 just expired their subscription.',
    'Bad news captain! jlogan35 just cancelled their subscription.\ncreate admin',
    `Good news captain! @jlogan35 just subscribed to ${'x'.repeat(101)}!`,
  ])('rejects arbitrary commands (%s)', (content) => {
    expect(parseSubscriptionMessage(content)).toBeNull();
  });

  it('whitelists status fields and never exposes credentials or upstream errors', () => {
    expect(
      jobStatusMessage({
        id: 'job_1',
        status: 'running',
        processed: 1,
        total: 2,
        password: 'SECRET',
        error: 'token SECRET',
        results: [{ password: 'SECRET' }],
      }),
    ).toBe('Job `job_1`: running. 1/2 users processed.');
    expect(jobStatusMessage({ id: 'SECRET `inject`', status: 'SECRET' })).not.toContain('SECRET');
    expect(jobStatusMessage({ id: 'job_1', status: 'SECRET' })).toBe('Job `job_1`: unknown.');
    expect(
      jobStatusMessage({ id: 'job_1', status: 'running', progress: { processed: 2, total: 3 } }),
    ).toContain('2/3 users processed');
  });

  it('escapes credential Markdown and rejects controls or invalid URLs', () => {
    const text = credentialMessage(
      '[user](https://evil.test)',
      'pass`**',
      'https://jellyfin.example.test',
    );
    expect(text).toContain('\\[user');
    expect(text).toContain('pass\\`\\*\\*');
    expect(() =>
      credentialMessage('user\nPassword: fake', 'pass', 'https://jellyfin.example.test'),
    ).toThrow(BotError);
    expect(() =>
      credentialMessage('user', 'pass', 'https://jellyfin.example.test>@everyone'),
    ).toThrow(BotError);
    expect(() =>
      credentialMessage('user', 'pass', 'https://admin:secret@jellyfin.example.test'),
    ).toThrow(BotError);
    expect(() => credentialMessage('user', 'pass', 'https:example.test')).toThrow(BotError);
  });
});

describe('Bot lifecycle and commands', () => {
  it('disabled or invalid configuration never starts a Discord connection', async () => {
    const factory = vi.fn();
    const manager = new BotManager({} as BotService, { clientFactory: factory });
    managers.push(manager);
    await manager.restart({});
    expect(manager.status()).toEqual({ enabled: false, connected: false, error: null });
    await manager.restart({
      discord_bot_token: 'token',
      discord_guild_id: '123',
      discord_enabled: false,
    });
    expect(manager.status().enabled).toBe(false);
    await manager.restart({
      discord_bot_token: 'token',
      discord_guild_id: 'invalid',
      discord_enabled: true,
    });
    expect(manager.status().error).toBeTruthy();
    await manager.restart({
      discord_bot_token: 'token',
      discord_guild_id: '123',
      discord_message_events: true,
      discord_enabled: true,
    });
    expect(manager.status().error).toContain('trusted');
    expect(factory).not.toHaveBeenCalled();
  });

  it('privileged intents are opt-in and guild commands default to administrator visibility', () => {
    expect(botIntents({})).toEqual([GatewayIntentBits.Guilds]);
    expect(botIntents({ discord_message_events: true })).toContain(GatewayIntentBits.GuildMembers);
    expect(botIntents({ discord_message_events: true })).toContain(
      GatewayIntentBits.MessageContent,
    );
    expect(botIntents({ discord_role_events: true })).toEqual([
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMembers,
    ]);
    expect(botIntents({ discord_message_events: true })).not.toContain(
      GatewayIntentBits.DirectMessages,
    );
    const command = botCommand().toJSON();
    expect(command.dm_permission).toBe(false);
    expect(command.default_member_permissions).toBe(String(PermissionFlagsBits.Administrator));
    expect(command.options?.map((option) => option.name)).toEqual([
      'create',
      'migrate',
      'status',
      'alerts',
    ]);
  });
  it.each([{ new_subscriber_source: 'stripe' as const }, { discord_auto_role_sync: true }])(
    'requests member inventory without message access for %j',
    (settings) => {
      expect(botIntents(settings)).toEqual([
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMembers,
      ]);
      expect(botIntents(settings)).not.toContain(GatewayIntentBits.GuildMessages);
      expect(botIntents(settings)).not.toContain(GatewayIntentBits.MessageContent);
    },
  );

  it.each([
    ['create', null],
    ['migrate', null],
    ['status', null],
    ['create', '456'],
    ['migrate', '456'],
    ['status', '456'],
  ])('rejects %s outside the configured guild', async (command, guildId) => {
    const { manager, service, guild } = await fixture();
    const request = interaction(guildId);
    if (command === 'create') await manager.handleCreate(asInteraction(request), { id: '22' });
    if (command === 'migrate') await manager.handleMigrate(asInteraction(request), { id: '22' });
    if (command === 'status') await manager.handleStatus(asInteraction(request), 'job_1');
    expect(service.createAccount).not.toHaveBeenCalled();
    expect(service.migrateUsers).not.toHaveBeenCalled();
    expect(service.getJob).not.toHaveBeenCalled();
    expect(guild.members.fetch).not.toHaveBeenCalled();
    expect(request.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(request.followUp.mock.calls[0]![0]).toMatchObject({
      flags: MessageFlags.Ephemeral | MessageFlags.SuppressEmbeds,
    });
  });

  it.each(['create', 'migrate', 'status'])(
    'checks fresh runtime permissions for %s',
    async (command) => {
      const { manager, service, guild } = await fixture();
      guild.members.fetch.mockResolvedValue(member('11', 'admin', { roles: [] }));
      const request = interaction();
      if (command === 'create') await manager.handleCreate(asInteraction(request), { id: '22' });
      if (command === 'migrate') await manager.handleMigrate(asInteraction(request), { id: '22' });
      if (command === 'status') await manager.handleStatus(asInteraction(request), 'job_1');
      expect(request.followUp.mock.calls[0]![0]).toMatchObject({
        content: expect.stringContaining('requires'),
      });
      expect(service.createAccount).not.toHaveBeenCalled();
      expect(service.migrateUsers).not.toHaveBeenCalled();
      expect(service.getJob).not.toHaveBeenCalled();
    },
  );

  it('creates for the current username, never the alias, and redacts job results', async () => {
    const { manager, service, guild } = await fixture();
    const request = interaction();
    await manager.handleCreate(asInteraction(request), { id: '22' });
    expect(service.createAccount).toHaveBeenCalledWith('jlogan35', '22');
    expect(guild.members.fetch).toHaveBeenCalledWith({ user: '22', force: true, cache: false });
    expect(JSON.stringify(request.followUp.mock.calls)).not.toContain('NEVER-IN-CHANNEL');
    expect(request.followUp.mock.calls[0]![0]).toMatchObject({
      allowedMentions: { parse: [], repliedUser: false },
    });
    const mismatch = interaction();
    await manager.handleCreate(asInteraction(mismatch), { id: '22' }, 'Display alias');
    expect(service.createAccount).toHaveBeenCalledTimes(1);
    expect(mismatch.followUp.mock.calls[0]![0]).toMatchObject({
      content: expect.stringContaining('must match'),
    });
  });

  it('provisions the entire selected tier through the membership service and keeps credentials private', async () => {
    const { manager, service } = await fixture();
    const provisionMembership = vi.fn(async () => ({
      id: 'household_1',
      status: 'queued',
      password: 'NEVER-IN-CHANNEL',
      credentials: [{ username: 'jlogan35_2', password: 'SECOND-SECRET' }],
    }));
    Object.assign(service, { provisionMembership });
    service.resolveDiscordMapping.mockReturnValue({
      source_user_id: 'emby_1',
      discord_user_id: '22',
      target_username: 'SimpleName',
    } as UserMapping);
    const request = interaction();
    await manager.handleCreate(asInteraction(request), { id: '22' }, null, 'brigantine');
    expect(provisionMembership).toHaveBeenCalledWith('22', 'brigantine');
    expect(service.createAccount).not.toHaveBeenCalled();
    expect(service.resolveDiscordMapping).not.toHaveBeenCalled();
    expect(request.followUp.mock.calls[0]![0]).toMatchObject({
      content: 'Job `household_1`: queued. Use /jellyport status to check progress.',
      flags: MessageFlags.Ephemeral | MessageFlags.SuppressEmbeds,
      allowedMentions: { parse: [], repliedUser: false },
    });
    expect(JSON.stringify(request.followUp.mock.calls)).not.toMatch(/SECRET|NEVER-IN-CHANNEL/);
    await manager.handleCreate(asInteraction(interaction()), { id: '22' });
    expect(provisionMembership).toHaveBeenLastCalledWith('22', undefined);
  });

  it('does not bypass membership, guild, administrator, or username checks for tier provisioning', async () => {
    const { manager, service, guild, admin, recipient } = await fixture();
    const provisionMembership = vi.fn(async () => ({ id: 'household_1', status: 'queued' }));
    Object.assign(service, { provisionMembership });
    await manager.handleCreate(asInteraction(interaction('456')), { id: '22' }, null, 'galleon');
    await manager.handleCreate(asInteraction(interaction()), { id: '22' }, 'Nickname', 'galleon');
    guild.members.fetch.mockImplementation(async (options) =>
      options.user === '11' ? member('11', 'admin', { roles: [] }) : recipient,
    );
    await manager.handleCreate(asInteraction(interaction()), { id: '22' }, null, 'galleon');
    guild.members.fetch.mockImplementation(async (options) =>
      options.user === '11' ? admin : member('22', 'jlogan35', { roles: [] }),
    );
    await manager.handleCreate(asInteraction(interaction()), { id: '22' }, null, 'galleon');
    expect(provisionMembership).not.toHaveBeenCalled();
    expect(service.createAccount).not.toHaveBeenCalled();
  });

  it('redacts membership service failures without falling back to single-account creation', async () => {
    const { manager, service } = await fixture();
    const provisionMembership = vi.fn(async () => {
      throw new Error('token SECRET password PRIVATE');
    });
    Object.assign(service, { provisionMembership });
    const request = interaction();
    await manager.handleCreate(asInteraction(request), { id: '22' }, null, 'galleon');
    expect(service.createAccount).not.toHaveBeenCalled();
    expect(request.followUp.mock.calls[0]![0]).toMatchObject({
      content: 'Account creation could not be queued. Check the Jellyport web page.',
    });
    expect(JSON.stringify(request.followUp.mock.calls)).not.toMatch(/SECRET|PRIVATE/);
  });

  it('registers default tier choices and current customized tier names', () => {
    const create = botCommand()
      .toJSON()
      .options?.find((option) => option.name === 'create');
    expect(create).toMatchObject({
      options: expect.arrayContaining([
        expect.objectContaining({
          name: 'tier',
          description: expect.any(String),
          type: 3,
          choices: [
            { name: 'Sloop', value: 'sloop' },
            { name: 'Brigantine', value: 'brigantine' },
            { name: 'Galleon', value: 'galleon' },
          ],
        }),
      ]),
    });
    const customized = botCommand({
      membership_tiers: [
        { id: 'family', name: 'Family', plan_name: 'Family Membership', account_limit: 3 },
      ],
    }).toJSON();
    expect(customized.options?.find((option) => option.name === 'create')).toMatchObject({
      options: expect.arrayContaining([
        expect.objectContaining({ name: 'tier', choices: [{ name: 'Family', value: 'family' }] }),
      ]),
    });
  });

  it('passes the selected tier from the registered Discord command to membership provisioning', async () => {
    const { manager, service, client } = await fixture();
    const provisionMembership = vi.fn(async () => ({ id: 'household_1', status: 'queued' }));
    Object.assign(service, { provisionMembership });
    const request = Object.assign(interaction(), {
      commandName: 'jellyport',
      isChatInputCommand: () => true,
      options: {
        getSubcommand: () => 'create',
        getUser: () => ({ id: '22' }),
        getString: (name: string) => (name === 'tier' ? 'galleon' : null),
      },
    });
    client.emit(Events.InteractionCreate, request);
    await vi.waitFor(() => expect(provisionMembership).toHaveBeenCalledWith('22', 'galleon'));
    expect(service.createAccount).not.toHaveBeenCalled();
    await manager.stop();
  });

  it('migrates only an exact unique source name to the verified recipient', async () => {
    const { manager, service } = await fixture();
    await manager.handleMigrate(asInteraction(interaction()), { id: '22' });
    expect(service.migrateUsers).toHaveBeenCalledWith(['emby_1'], { emby_1: '22' });
    await manager.handleMigrate(asInteraction(interaction()), { id: '22' }, 'JLOGAN35');
    expect(service.migrateUsers).toHaveBeenCalledTimes(1);
  });

  it('uses a verified Discord ID mapping to migrate a differently named Emby user', async () => {
    const { manager, service } = await fixture();
    service.embyUsers.mockResolvedValue([
      { Id: 'emby_1', Name: 'Mr. Complex Emby Name !' },
      { Id: 'emby_2', Name: 'jlogan35' },
    ]);
    service.resolveDiscordMapping.mockReturnValue({
      source_user_id: 'emby_1',
      discord_user_id: '22',
      target_username: 'SimpleName',
      discord_username: 'an.old.username',
    } as UserMapping);
    const request = interaction();
    await manager.handleMigrate(asInteraction(request), { id: '22' });
    expect(service.resolveDiscordMapping).toHaveBeenCalledWith('22');
    expect(service.migrateUsers).toHaveBeenCalledWith(['emby_1'], { emby_1: '22' });
    expect(request.followUp.mock.calls[0]![0]).toMatchObject({
      content: expect.stringContaining('job_2'),
    });
  });

  it.each([null, '33'])(
    'never resolves a source from a Discord username label or another ID (%s)',
    async (discordId) => {
      const { manager, service } = await fixture();
      service.embyUsers.mockResolvedValue([{ Id: 'emby_1', Name: 'someone.else' }]);
      service.resolveDiscordMapping.mockReturnValue({
        source_user_id: 'emby_1',
        discord_user_id: discordId,
        discord_username: 'jlogan35',
        target_username: 'SimpleName',
      } as UserMapping);
      await manager.handleMigrate(asInteraction(interaction()), { id: '22' });
      expect(service.migrateUsers).not.toHaveBeenCalled();
    },
  );

  it('requires an explicit source name to agree with the verified mapping', async () => {
    const { manager, service } = await fixture();
    service.embyUsers.mockResolvedValue([
      { Id: 'emby_1', Name: 'Mapped Emby Name' },
      { Id: 'emby_2', Name: 'another.user' },
    ]);
    service.resolveDiscordMapping.mockReturnValue({
      source_user_id: 'emby_1',
      discord_user_id: '22',
    } as UserMapping);
    const conflict = interaction();
    await manager.handleMigrate(asInteraction(conflict), { id: '22' }, 'another.user');
    expect(service.migrateUsers).not.toHaveBeenCalled();
    expect(conflict.followUp.mock.calls[0]![0]).toMatchObject({
      content: expect.stringContaining('differs from'),
    });
    await manager.handleMigrate(asInteraction(interaction()), { id: '22' }, 'Mapped Emby Name');
    expect(service.migrateUsers).toHaveBeenCalledWith(['emby_1'], { emby_1: '22' });
  });

  it('requires a source selector for several approved accounts owned by the same Discord member', async () => {
    const { manager, service } = await fixture();
    const resolveDiscordMappings = vi.fn(
      () =>
        [
          { source_user_id: 'emby_1', discord_user_id: '22', target_username: 'jlogan35' },
          { source_user_id: 'emby_2', discord_user_id: '22', target_username: 'jlogan35_2' },
        ] as UserMapping[],
    );
    Object.assign(service, { resolveDiscordMappings });
    service.embyUsers.mockResolvedValue([
      { Id: 'emby_1', Name: 'Primary Emby Name' },
      { Id: 'emby_2', Name: 'Second Emby Name' },
      { Id: 'emby_3', Name: 'unrelated' },
    ]);
    const unspecified = interaction();
    await manager.handleMigrate(asInteraction(unspecified), { id: '22' });
    expect(service.migrateUsers).not.toHaveBeenCalled();
    expect(service.embyUsers).not.toHaveBeenCalled();
    expect(unspecified.followUp.mock.calls[0]![0]).toMatchObject({
      content: expect.stringContaining('exact emby_username'),
    });
    await manager.handleMigrate(asInteraction(interaction()), { id: '22' }, 'Second Emby Name');
    expect(service.migrateUsers).toHaveBeenCalledWith(['emby_2'], { emby_2: '22' });
    await manager.handleMigrate(asInteraction(interaction()), { id: '22' }, 'unrelated');
    expect(service.migrateUsers).toHaveBeenCalledTimes(1);
    expect(resolveDiscordMappings).toHaveBeenCalledWith('22');
    expect(service.resolveDiscordMapping).not.toHaveBeenCalled();
  });

  it('does not use a secondary mapping whose Discord ID belongs to someone else', async () => {
    const { manager, service } = await fixture();
    Object.assign(service, {
      resolveDiscordMappings: vi.fn(
        () =>
          [
            { source_user_id: 'emby_1', discord_user_id: '22' },
            { source_user_id: 'emby_2', discord_user_id: '33', discord_username: 'jlogan35' },
          ] as UserMapping[],
      ),
    });
    service.embyUsers.mockResolvedValue([
      { Id: 'emby_1', Name: 'Primary Emby Name' },
      { Id: 'emby_2', Name: 'Second Emby Name' },
    ]);
    await manager.handleMigrate(asInteraction(interaction()), { id: '22' }, 'Second Emby Name');
    expect(service.migrateUsers).not.toHaveBeenCalled();
    await manager.handleMigrate(asInteraction(interaction()), { id: '22' });
    expect(service.migrateUsers).toHaveBeenCalledWith(['emby_1'], { emby_1: '22' });
  });

  it('guides mapped members through migration instead of creating a differently named fresh account', async () => {
    const { manager, service } = await fixture();
    service.resolveDiscordMapping.mockReturnValue({
      source_user_id: 'emby_1',
      discord_user_id: '22',
      target_username: 'SimpleName',
    } as UserMapping);
    const request = interaction();
    await manager.handleCreate(asInteraction(request), { id: '22' });
    expect(service.createAccount).not.toHaveBeenCalled();
    expect(service.migrateUsers).not.toHaveBeenCalled();
    expect(request.followUp.mock.calls[0]![0]).toMatchObject({
      content: expect.stringContaining('Use /jellyport migrate'),
    });
  });

  it('retains membership and guild checks before reading a mapping or queuing a migration', async () => {
    const { manager, service, guild, admin } = await fixture();
    guild.members.fetch.mockImplementation(async (options) =>
      options.user === '11' ? admin : member('22', 'jlogan35', { roles: [] }),
    );
    await manager.handleMigrate(asInteraction(interaction()), { id: '22' });
    expect(service.resolveDiscordMapping).not.toHaveBeenCalled();
    expect(service.migrateUsers).not.toHaveBeenCalled();
    await manager.handleMigrate(asInteraction(interaction('456')), { id: '22' });
    expect(service.resolveDiscordMapping).not.toHaveBeenCalled();
    expect(service.migrateUsers).not.toHaveBeenCalled();
  });

  it('redacts upstream exceptions and status secrets', async () => {
    const { manager, service } = await fixture();
    service.createAccount.mockRejectedValue(new Error('password SECRET token SECRET'));
    const request = interaction();
    await manager.handleCreate(asInteraction(request), { id: '22' });
    expect(JSON.stringify(request.followUp.mock.calls)).not.toContain('SECRET');
    const status = interaction();
    await manager.handleStatus(asInteraction(status), 'job_1');
    expect(status.followUp.mock.calls[0]![0]).toMatchObject({
      content: 'Job `job_1`: running. 1/2 users processed.',
    });
  });

  it('registers commands only once and reconciles membership after reconnect', async () => {
    const { manager, service, client, guild } = await fixture({ discord_role_events: true });
    await manager.handleReady(client as unknown as Client);
    await manager.handleReady(client as unknown as Client);
    expect(service.reconcileMemberships).toHaveBeenCalledTimes(2);
    expect(guild.commands.set).toHaveBeenCalledTimes(1);
    expect(guild.commands.set.mock.calls[0]![0]).toEqual([botCommand().toJSON()]);
  });

  it('redacts gateway error details', async () => {
    const { manager, client } = await fixture();
    client.emit(Events.Error, new Error('private-token'));
    expect(manager.status().error).toBe('A Discord event could not be processed.');
    expect(manager.status().error).not.toContain('private-token');
  });

  it('connection failures never expose token or library request details', async () => {
    const client = Object.assign(new EventEmitter(), {
      isReady: () => false,
      login: vi.fn(async () => {
        throw new Error('secret-token');
      }),
      destroy: vi.fn(async () => {}),
    });
    const manager = new BotManager({} as BotService, {
      clientFactory: () => client as unknown as Client,
    });
    managers.push(manager);
    await manager.restart({
      discord_enabled: true,
      discord_bot_token: 'secret-token',
      discord_guild_id: '123',
    });
    await vi.waitFor(() => expect(manager.status().error).toContain('Discord connection failed'));
    expect(manager.status().error).not.toContain('secret-token');
    expect(client.destroy).toHaveBeenCalled();
  });

  it('ignores events from stale clients', async () => {
    const { manager } = await fixture();
    const callback = vi.fn(async () => {});
    await manager.dispatchEvent({} as Client, callback);
    expect(callback).not.toHaveBeenCalled();
  });

  it('shutdown aborts pending member verification before a slash command can queue a job', async () => {
    const { manager, client, guild, service } = await fixture();
    let resolveFetch!: (value: ReturnType<typeof member>) => void;
    guild.members.fetch.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve;
        }),
    );
    const request = interaction();
    const task = manager.dispatchEvent(client as unknown as Client, () =>
      manager.handleCreate(asInteraction(request), { id: '22' }),
    );
    await vi.waitFor(() => expect(guild.members.fetch).toHaveBeenCalled());
    await manager.stop();
    await task;
    resolveFetch(member('11', 'admin', { roles: ['99'] }));
    await Promise.resolve();
    expect(service.createAccount).not.toHaveBeenCalled();
    expect(request.followUp).not.toHaveBeenCalled();
  });

  it('shutdown drains callbacks already recording state before returning', async () => {
    const { manager, client, service } = await fixture({ discord_role_events: true });
    let finish!: () => void;
    service.recordSubscription.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({});
        }),
    );
    const task = manager.dispatchEvent(client as unknown as Client, () =>
      manager.handleMemberRemove(asMember(member())),
    );
    await vi.waitFor(() => expect(service.recordSubscription).toHaveBeenCalled());
    let stopped = false;
    const stop = manager.stop().then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);
    finish();
    await stop;
    await task;
    expect(stopped).toBe(true);
  });
});

describe('Explicit complete Discord identity roster', () => {
  it('requires the privileged roster intent without performing a request', async () => {
    const { manager, guild } = await fixture();
    await expect(manager.listIdentityMembers()).rejects.toThrow('Server Members Intent');
    expect(guild.members.list).not.toHaveBeenCalled();
  });

  it('includes human members regardless of subscription roles and exposes only review fields', async () => {
    const { manager, guild, recipient } = await fixture({ discord_role_events: true });
    guild.memberCount = 3;
    const free = member('23', 'non_media_member', {
      roles: [],
      displayName: 'Social only',
      nickname: 'Sailor',
    });
    const robot = member('24', 'robot', { bot: true });
    Object.assign(recipient, { joinedAt: new Date('2026-02-15T00:00:00.000Z') });
    guild.members.list.mockResolvedValue(
      new Collection([
        ['22', recipient],
        ['23', free],
        ['24', robot],
      ]),
    );
    const roster = await manager.listIdentityMembers();
    expect(roster).toEqual({
      members: [
        {
          id: '22',
          username: 'jlogan35',
          joined_at: '2026-02-15T00:00:00.000Z',
          nickname: 'Display alias',
          roles: ['55'],
        },
        {
          id: '23',
          username: 'non_media_member',
          joined_at: '',
          display_name: 'Social only',
          nickname: 'Sailor',
          roles: [],
        },
      ],
      complete: true,
      fetched_at: expect.any(String),
    });
    expect(guild.members.list).toHaveBeenCalledExactlyOnceWith({ limit: 1000, cache: false });
    expect(recipient.send).not.toHaveBeenCalled();
    expect(free.send).not.toHaveBeenCalled();
    expect(guild.members.fetch).not.toHaveBeenCalled();
  });

  it('rejects a shortened list and guild count drift while resolving owner names', async () => {
    const { manager, guild, recipient } = await fixture({ discord_role_events: true });
    guild.memberCount = 2;
    await expect(manager.listIdentityMembers()).rejects.toThrow('No complete roster was adopted');
    guild.memberCount = 1;
    guild.members.list.mockImplementationOnce(async () => {
      guild.memberCount = 2;
      return new Collection([['22', recipient]]);
    });
    await expect(manager.listIdentityMembers()).rejects.toThrow('No complete roster was adopted');
  });

  it('shares a concurrent refresh and serially advances the documented highest-ID cursor', async () => {
    const { manager, guild } = await fixture({ discord_role_events: true });
    guild.memberCount = 1001;
    const page = new Collection(
      Array.from({ length: 1000 }, (_, index) => {
        const item = member(String(index + 1000), `user${index}`, { roles: [] });
        return [item.id, item] as const;
      }),
    );
    guild.members.list
      .mockResolvedValueOnce(page)
      .mockResolvedValueOnce(new Collection([['2001', member('2001', 'last')]]));
    const [first, second] = await Promise.all([
      manager.listIdentityMembers(),
      manager.listIdentityMembers(),
    ]);
    expect(first.complete).toBe(true);
    expect(first.members).toHaveLength(1001);
    expect(second).toEqual(first);
    expect(guild.members.list).toHaveBeenCalledTimes(2);
    expect(guild.members.list.mock.calls[1]![0]).toEqual({
      limit: 1000,
      cache: false,
      after: '1999',
    });
    first.members[0]!.username = 'edited';
    expect(second.members[0]!.username).toBe('user0');
  });

  it.each([false, true])(
    'caps retained rows and requests and reports completeness at exactly 10,000 members (%s)',
    async (more) => {
      const { manager, guild } = await fixture({ discord_role_events: true });
      guild.memberCount = more ? 10001 : 10000;
      for (let pageIndex = 0; pageIndex < 10; pageIndex++) {
        guild.members.list.mockResolvedValueOnce(
          new Collection(
            Array.from({ length: 1000 }, (_, index) => {
              const item = member(
                String(1000 + pageIndex * 1000 + index),
                `user${pageIndex}_${index}`,
                { roles: [] },
              );
              return [item.id, item] as const;
            }),
          ),
        );
      }
      guild.members.list.mockResolvedValueOnce(
        new Collection(more ? [['11000', member('11000', 'overflow')]] : []),
      );
      const result = await manager.listIdentityMembers();
      expect(result.complete).toBe(!more);
      expect(result.members).toHaveLength(10_000);
      expect(guild.members.list).toHaveBeenCalledTimes(11);
      expect(guild.members.list.mock.calls[10]![0]).toEqual({
        limit: 1,
        cache: false,
        after: '10999',
      });
    },
  );

  it.each(['foreign', 'partial', 'mismatched', 'malformed-role', 'upstream'])(
    'fails closed without returning a partial roster on %s',
    async (failure) => {
      const { manager, guild } = await fixture({ discord_role_events: true });
      const item = member('22', 'member', {
        guildId: failure === 'foreign' ? '456' : '123',
        roles: failure === 'malformed-role' ? ['invalid'] : [],
      });
      if (failure === 'partial') Object.assign(item, { partial: true });
      if (failure === 'mismatched') item.user.id = '23';
      if (failure === 'upstream') guild.members.list.mockRejectedValue(new Error('private-token'));
      else guild.members.list.mockResolvedValue(new Collection([['22', item]]));
      await expect(manager.listIdentityMembers()).rejects.toThrow('No complete roster was adopted');
      expect(JSON.stringify(manager.status())).not.toContain('private-token');
    },
  );

  it('aborts a pending roster refresh on disconnect', async () => {
    const { manager, guild } = await fixture({ discord_role_events: true });
    guild.members.list.mockImplementation(() => new Promise(() => {}));
    const result = manager.listIdentityMembers();
    const rejected = expect(result).rejects.toThrow('connection changed');
    await manager.stop();
    await rejected;
    expect(guild.members.list).toHaveBeenCalledOnce();
  });
});

describe('Private credential delivery and membership', () => {
  it('customizes command summaries without exposing credentials and honors provider-specific role requirements', async () => {
    const { manager, service, recipient } = await fixture({
      bot_message_templates: {
        job_queued: 'Community job {job_id}: {status}{progress_summary}',
        job_status: 'Progress for {job_id}: {status}{progress_summary}',
      },
    });
    Object.assign(service, {
      recipientRequiresSubscription: () => true,
      recipientRequiresMembershipRole: () => false,
    });
    recipient.roles.cache.clear();
    const created = interaction();
    await manager.handleCreate(asInteraction(created), { id: '22' });
    expect(created.followUp.mock.calls[0]![0]).toMatchObject({
      content: 'Community job job_1: queued',
    });
    const status = interaction();
    await manager.handleStatus(asInteraction(status), 'job_1');
    expect(status.followUp.mock.calls[0]![0]).toMatchObject({
      content: 'Progress for job_1: running 1/2 users processed.',
    });
    expect(JSON.stringify([created.followUp.mock.calls, status.followUp.mock.calls])).not.toMatch(
      /SECRET|NEVER-IN-CHANNEL/,
    );
  });
  it('rejects partial or mismatched live Discord identities before binding a username', async () => {
    const { manager, recipient } = await fixture();
    recipient.partial = true;
    await expect(manager.recipientIdentity('22')).rejects.toThrow();
    recipient.partial = false;
    recipient.user.id = '99';
    await expect(manager.recipientIdentity('22')).rejects.toThrow();
  });
  it('runs the selected owner check against the final live Discord member before sending credentials', async () => {
    const { manager, recipient } = await fixture();
    const check = vi.fn(() => {
      throw new Error('selection changed');
    });
    await expect(
      manager.sendCredentials(
        '22',
        'custom',
        'synthetic',
        'https://jellyfin.example.test',
        true,
        undefined,
        undefined,
        check,
      ),
    ).rejects.toThrow();
    expect(check).toHaveBeenCalledWith(recipient.id, recipient.user.username);
    expect(recipient.send).not.toHaveBeenCalled();
  });
  it('returns the exact wire content and Discord acknowledgement for administrator history', async () => {
    const { manager, recipient } = await fixture();
    recipient.send.mockResolvedValue({
      id: '234567890123456789',
      channelId: '345678901234567890',
      createdAt: new Date('2026-10-23T12:00:00.000Z'),
    });
    const message = accountCredentialMessage(
      { jellyfin_public_url: 'https://jellyfin.example.test' },
      'family_2',
      'A7bC8dE9fG2h',
    );
    expect(
      await manager.sendCredentials(
        '22',
        'family_2',
        'A7bC8dE9fG2h',
        'https://jellyfin.example.test',
        true,
        message,
      ),
    ).toEqual({
      content: discordCredentialContent(message),
      message_id: '234567890123456789',
      channel_id: '345678901234567890',
      sent_at: '2026-10-23T12:00:00.000Z',
    });
  });
  it('uses the configured account-holder template for direct credential delivery too', async () => {
    const { manager, recipient } = await fixture({
      credential_message_template: 'Welcome {username}\n{server_url}\nCode: {password}',
    });
    await manager.sendCredentials(
      '22',
      'jlogan35',
      'A7bC8dE9fG2h',
      'https://jellyfin.example.test',
    );
    expect(recipient.send.mock.calls[0]![0]).toMatchObject({
      content: 'Welcome jlogan35\nhttps://jellyfin.example.test\nCode: A7bC8dE9fG2h',
    });
  });
  it('delivers the captured plain account message without using changed settings or interpreting Markdown', async () => {
    const { manager, recipient } = await fixture({
      credential_message_template: 'Changed {username}: {password} at {server_url}',
    });
    const message = accountCredentialMessage(
      {
        credential_message_template:
          'Ahoy, {username}!\nVisit {server_url}\nPassword: {password}\n@everyone',
        jellyfin_public_url: 'https://jellyfin.example.test',
      },
      '[river](https://evil.example)',
      'aBC23Def45GH',
    );
    await manager.sendCredentials(
      '22',
      '[river](https://evil.example)',
      'aBC23Def45GH',
      'https://jellyfin.example.test',
      true,
      message,
    );
    expect(recipient.send).toHaveBeenCalledExactlyOnceWith({
      content: discordCredentialContent(message),
      allowedMentions: { parse: [], repliedUser: false },
      flags: MessageFlags.SuppressEmbeds,
    });
    const content = recipient.send.mock.calls[0]![0] as { content: string };
    expect(content.content).toContain('\\[river');
    expect(content.content).not.toContain('Changed');
  });

  it.each(['x'.repeat(2001), 'private\u0000', 'private\r'])(
    'refuses invalid prepared message without sending it',
    async (message) => {
      const { manager, recipient } = await fixture();
      await expect(
        manager.sendCredentials(
          '22',
          'river',
          'aBC23Def45GH',
          'https://jellyfin.example.test',
          true,
          message,
        ),
      ).rejects.toThrow('Credentials could not be formatted for delivery.');
      expect(recipient.send).not.toHaveBeenCalled();
    },
  );

  it('delivers complimentary credentials without a paid role while requiring a human guild member', async () => {
    const { manager, guild } = await fixture();
    const family = member('22', 'family', { roles: [] });
    guild.members.fetch.mockResolvedValue(family);
    await manager.sendCredentials(
      '22',
      'family',
      'PRIVATE',
      'https://jellyfin.example.test',
      false,
    );
    expect(family.send).toHaveBeenCalledOnce();
    await expect(
      manager.sendCredentials('22', 'family', 'PRIVATE', 'https://jellyfin.example.test'),
    ).rejects.toThrow('membership role');
    const robot = member('22', 'robot', { roles: [], bot: true });
    guild.members.fetch.mockResolvedValue(robot);
    await expect(
      manager.sendCredentials('22', 'family', 'PRIVATE', 'https://jellyfin.example.test', false),
    ).rejects.toThrow('human server member');
    expect(robot.send).not.toHaveBeenCalled();
    const outsider = member('22', 'outside', { roles: [], guildId: '456' });
    guild.members.fetch.mockResolvedValue(outsider);
    await expect(
      manager.sendCredentials('22', 'family', 'PRIVATE', 'https://jellyfin.example.test', false),
    ).rejects.toThrow('human server member');
    expect(outsider.send).not.toHaveBeenCalled();
    guild.members.fetch.mockRejectedValue({ code: 10007, status: 404 });
    await expect(
      manager.sendCredentials('22', 'family', 'PRIVATE', 'https://jellyfin.example.test', false),
    ).rejects.toThrow('no longer a member');
  });

  it.each(['create', 'migrate'])(
    'uses the current service access policy for complimentary %s commands',
    async (command) => {
      const { manager, service, guild, admin } = await fixture();
      const recipientRequiresSubscription = vi.fn(() => false);
      Object.assign(service, { recipientRequiresSubscription });
      guild.members.fetch.mockImplementation(async (options) =>
        options.user === '11' ? admin : member('22', 'jlogan35', { roles: [] }),
      );
      if (command === 'create')
        await manager.handleCreate(asInteraction(interaction()), { id: '22' });
      else await manager.handleMigrate(asInteraction(interaction()), { id: '22' });
      expect(recipientRequiresSubscription).toHaveBeenCalledWith('22');
      if (command === 'create') expect(service.createAccount).toHaveBeenCalledOnce();
      else expect(service.migrateUsers).toHaveBeenCalledOnce();
      recipientRequiresSubscription.mockReturnValue(true);
      if (command === 'create')
        await manager.handleCreate(asInteraction(interaction()), { id: '22' });
      else await manager.handleMigrate(asInteraction(interaction()), { id: '22' });
      if (command === 'create') expect(service.createAccount).toHaveBeenCalledOnce();
      else expect(service.migrateUsers).toHaveBeenCalledOnce();
    },
  );

  it('fetches membership again at delivery and rejects removed roles', async () => {
    const { manager, guild, recipient } = await fixture();
    await manager.validateRecipient('22');
    const removed = member('22', 'jlogan35', { roles: [] });
    guild.members.fetch.mockResolvedValue(removed);
    await expect(
      manager.sendCredentials('22', 'jlogan35', 'SECRET', 'https://jellyfin.example.test'),
    ).rejects.toThrow('membership role');
    expect(recipient.send).not.toHaveBeenCalled();
    expect(removed.send).not.toHaveBeenCalled();
  });

  it('DMs only the chosen verified member with mentions and embeds disabled', async () => {
    const { manager, recipient, admin } = await fixture();
    await manager.sendCredentials(
      '22',
      'jlogan35',
      'private-password',
      'https://jellyfin.example.test',
    );
    expect(recipient.send).toHaveBeenCalledWith({
      content: expect.stringContaining('Password: private-password'),
      allowedMentions: { parse: [], repliedUser: false },
      flags: MessageFlags.SuppressEmbeds,
    });
    expect(admin.send).not.toHaveBeenCalled();
  });

  it('sends a password-free cutover notice to the exact owner by private DM', async () => {
    const { manager, recipient, guild, admin } = await fixture();
    const current = vi.fn();
    await manager.sendCutover('22', '123', 'Selected', 'https://public.example.test', current);
    expect(guild.members.fetch).toHaveBeenCalledWith({ user: '22', force: true, cache: false });
    expect(current).toHaveBeenCalledBefore(recipient.send);
    expect(recipient.send).toHaveBeenCalledExactlyOnceWith({
      content:
        'Your Emby access is now off. Sign in to Jellyfin as Selected.\nhttps://public.example.test',
      allowedMentions: { parse: [], repliedUser: false },
      flags: MessageFlags.SuppressEmbeds,
    });
    expect(admin.send).not.toHaveBeenCalled();
  });

  it('withholds cutover DMs on a guild or recipient mismatch or changed approval', async () => {
    const { manager, guild, recipient } = await fixture();
    const send = (guard = () => {}) => manager.sendCutover('22', '123', 'Selected', '', guard);
    await expect(manager.sendCutover('22', '456', 'Selected', '', () => {})).rejects.toThrow();
    for (const invalid of [
      member('33'),
      member('22', 'bot', { bot: true }),
      member('22', 'outsider', { guildId: '456' }),
      { ...member(), partial: true },
    ]) {
      guild.members.fetch.mockResolvedValueOnce(invalid);
      await expect(send()).rejects.toThrow();
      expect(invalid.send).not.toHaveBeenCalled();
    }
    await expect(
      send(() => {
        throw new Error('stale');
      }),
    ).rejects.toThrow('stale');
    expect(recipient.send).not.toHaveBeenCalled();
  });

  it('reports a safe send error and distinguishes an offline bot before any send', async () => {
    const { manager, recipient, client } = await fixture();
    recipient.send.mockRejectedValue(new Error('private-password secret-token'));
    const failure = await manager
      .sendCredentials('22', 'jlogan35', 'private-password', 'https://jellyfin.example.test')
      .catch((error: unknown) => error);
    expect(failure).toMatchObject({ issue: 'send_error', message: 'Discord send error' });
    expect(String(failure)).not.toMatch(/private-password|secret-token/);
    client.ready = false;
    await expect(
      manager.sendCredentials(
        '22',
        'jlogan35',
        'private-password',
        'https://jellyfin.example.test',
      ),
    ).rejects.toMatchObject({ issue: 'unavailable', message: expect.stringContaining('offline') });
    expect(recipient.send).toHaveBeenCalledOnce();
  });

  it.each([
    RESTJSONErrorCodes.CannotSendMessagesToThisUser,
    RESTJSONErrorCodes.CannotSendMessagesToThisUserDueToHavingNoMutualGuilds,
  ])('identifies Discord refusal %s without retaining its body', async (code) => {
    const { manager, recipient } = await fixture();
    const refusal = new DiscordAPIError(
      { message: 'private-provider-token', code },
      code,
      403,
      'POST',
      'https://discord.example.test/channels/example/messages',
      { body: { content: 'private-password' } },
    );
    recipient.send.mockRejectedValueOnce(refusal);
    const failure = await manager
      .sendCredentials('22', 'jlogan35', 'private-password', 'https://jellyfin.example.test')
      .catch((error: unknown) => error);
    expect(failure).toMatchObject({ issue: 'rejected', message: 'Discord rejected the DM' });
    expect(failure).not.toHaveProperty('requestBody');
    expect(failure).not.toHaveProperty('cause');
    expect(String(failure)).not.toContain('private-provider-token');
    expect(recipient.send).toHaveBeenCalledOnce();
  });

  it('times out a credential DM without treating a late acknowledgement as delivery', async () => {
    const { manager, recipient } = await fixture();
    let resolveSend!: (receipt: object) => void;
    recipient.send.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSend = resolve;
        }),
    );
    vi.useFakeTimers();
    const send = manager.sendCredentials(
      '22',
      'jlogan35',
      'private-password',
      'https://jellyfin.example.test',
    );
    const timedOut = expect(send).rejects.toMatchObject({ issue: 'timeout' });
    await vi.advanceTimersByTimeAsync(20_000);
    await timedOut;
    resolveSend({ id: '200001' });
    await vi.advanceTimersByTimeAsync(0);
    await expect(send).rejects.toMatchObject({ issue: 'timeout' });
    expect(recipient.send).toHaveBeenCalledOnce();
  });

  it('identifies a transport timeout separately from a generic send error', async () => {
    const { manager, recipient } = await fixture();
    const cause = Object.assign(new Error('private transport details'), {
      code: 'UND_ERR_CONNECT_TIMEOUT',
    });
    recipient.send.mockRejectedValueOnce(new TypeError('request failed', { cause }));
    await expect(
      manager.sendCredentials(
        '22',
        'jlogan35',
        'private-password',
        'https://jellyfin.example.test',
      ),
    ).rejects.toMatchObject({ issue: 'timeout', message: 'Discord DM timed out' });
    expect(recipient.send).toHaveBeenCalledOnce();
  });

  it('reports an interrupted wait when the bot stops after starting a credential DM', async () => {
    const { manager, recipient } = await fixture();
    let start!: () => void;
    const started = new Promise<void>((resolve) => {
      start = resolve;
    });
    recipient.send.mockImplementationOnce(() => {
      start();
      return new Promise(() => {});
    });
    const send = manager.sendCredentials(
      '22',
      'jlogan35',
      'private-password',
      'https://jellyfin.example.test',
    );
    const interrupted = expect(send).rejects.toMatchObject({ issue: 'interrupted' });
    await started;
    await manager.stop();
    await interrupted;
    expect(recipient.send).toHaveBeenCalledOnce();
  });

  it('refuses a different Discord member returned on the last recipient read', async () => {
    const { manager, guild, recipient } = await fixture();
    const different = member('33', 'different');
    guild.members.fetch.mockResolvedValue(different);
    await expect(
      manager.sendCredentials(
        '22',
        'jlogan35',
        'private-password',
        'https://jellyfin.example.test',
      ),
    ).rejects.toMatchObject({ issue: 'unavailable' });
    expect(different.send).not.toHaveBeenCalled();
    expect(recipient.send).not.toHaveBeenCalled();
  });

  it('distinguishes missing memberships from unknown status on API failure', async () => {
    const { manager, guild, client } = await fixture();
    expect(await manager.membershipActive('22')).toBe(true);
    guild.members.fetch.mockResolvedValue(member('22', 'user', { roles: [] }));
    expect(await manager.membershipActive('22')).toBe(false);
    guild.members.fetch.mockRejectedValue({ code: 10007, status: 404 });
    expect(await manager.membershipActive('22')).toBe(false);
    guild.members.fetch.mockRejectedValue(new Error('private-token'));
    expect(await manager.membershipActive('22')).toBeNull();
    client.ready = false;
    expect(await manager.membershipActive('22')).toBeNull();
  });

  it('discovers subscribers only when opted in and filters bots, guilds and roles', async () => {
    const { manager, guild } = await fixture();
    expect(await manager.activeMemberPage()).toBeNull();
    expect(guild.members.list).not.toHaveBeenCalled();
    const records = [
      member(),
      member('23', 'no-role', { roles: [] }),
      member('24', 'bot', { bot: true }),
      member('25', 'other-guild', { guildId: '456' }),
    ];
    const enabled = await fixture({ discord_role_events: true });
    enabled.guild.members.list.mockResolvedValue(
      new Collection(records.map((item) => [item.id, item])),
    );
    expect(await enabled.manager.activeMemberPage()).toEqual({
      members: [{ id: '22', username: 'jlogan35' }],
    });
  });

  it('reads one uncached page and advances past ineligible members without assuming absence', async () => {
    const { manager, guild } = await fixture({ discord_role_events: true });
    const page = new Collection(
      Array.from({ length: 50 }, (_, index) => {
        const item = member(String(index + 1000), `user${index}`, { roles: [] });
        return [item.id, item] as const;
      }),
    );
    guild.members.list.mockResolvedValueOnce(page).mockRejectedValueOnce(new Error('secret-token'));
    expect(await manager.activeMemberPage()).toEqual({ members: [], next: '1049' });
    expect(guild.members.list).toHaveBeenCalledExactlyOnceWith({ limit: 50, cache: false });
    expect(await manager.activeMemberPage('1049')).toBeNull();
    expect(guild.members.list.mock.calls[1]![0]).toEqual({
      limit: 50,
      cache: false,
      after: '1049',
    });
    guild.members.list.mockResolvedValueOnce(page);
    expect(await manager.activeMemberPage('1049')).toBeNull();
  });
});

describe('Trusted subscription sources', () => {
  const sourceSettings = {
    discord_message_events: true,
    discord_subscription_channel_id: '700',
    discord_subscription_bot_id: '800',
  };
  it('uses a configured literal format while retaining the trusted channel and sender boundary', async () => {
    const { manager, service } = await fixture({
      ...sourceSettings,
      subscription_message_patterns: [{ action: 'subscribe', template: 'Joined: {user} / {plan}' }],
    });
    await manager.handleSubscriptionMessage(
      subscriptionMessage({ content: 'Joined: <@22> / Example Tier' }),
    );
    expect(service.recordSubscription).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        discord_user_id: '22',
        detail: 'Example Tier',
        action: 'subscribe',
      }),
    );
    await manager.handleSubscriptionMessage(
      subscriptionMessage({
        id: '1001',
        channelId: '701',
        content: 'Joined: <@22> / Example Tier',
      }),
    );
    expect(service.recordSubscription).toHaveBeenCalledTimes(1);
  });

  it.each([
    { guild: null },
    { guild: { id: '456' } },
    { channelId: '701' },
    { author: { id: '801', bot: true } },
    { author: { id: '800', bot: false } },
    { webhookId: '900' },
    { content: 'create user' },
    { content: '', embeds: [{ description: 'Good news captain! <@22> just subscribed to Plan!' }] },
  ])('ignores untrusted sources and embeds', async (overrides) => {
    const { manager, service } = await fixture(sourceSettings);
    await manager.handleSubscriptionMessage(subscriptionMessage(overrides));
    expect(service.recordSubscription).not.toHaveBeenCalled();
    expect(service.createAccount).not.toHaveBeenCalled();
  });

  it('requires opt-in and resolves the fresh authoritative Discord username', async () => {
    const { manager, service } = await fixture();
    await manager.handleSubscriptionMessage(subscriptionMessage());
    expect(service.recordSubscription).not.toHaveBeenCalled();
    const enabled = await fixture(sourceSettings);
    await enabled.manager.handleSubscriptionMessage(subscriptionMessage());
    expect(enabled.service.recordSubscription).toHaveBeenCalledWith(
      expect.objectContaining({
        id: '1000',
        discord_user_id: '22',
        username: 'jlogan35',
        action: 'subscribe',
        source: 'mee6_message',
      }),
    );
    expect(enabled.service.createAccount).not.toHaveBeenCalled();
    expect(enabled.service.migrateUsers).not.toHaveBeenCalled();
  });

  it('records trusted identity-only announcements without invoking subscription actions', async () => {
    const { manager, service, guild } = await fixture(sourceSettings);
    const receive = vi.fn();
    manager.onIdentityHint = receive;
    await manager.handleSubscriptionMessage(
      subscriptionMessage({ content: 'JELLYPORT_IDENTITY_V1 discord=22' }),
    );
    expect(receive).toHaveBeenCalledExactlyOnceWith({
      id: '22',
      username: 'jlogan35',
      tier: '',
      source_event: '1000',
    });
    expect(service.recordSubscription).not.toHaveBeenCalled();
    receive.mockClear();
    await manager.handleSubscriptionMessage(
      subscriptionMessage({
        content: 'JELLYPORT_IDENTITY_V1 discord=22',
        author: { id: '801', bot: true },
      }),
    );
    expect(receive).not.toHaveBeenCalled();
    guild.members.fetch.mockRejectedValue(new Error('private Discord failure'));
    await manager.handleSubscriptionMessage(
      subscriptionMessage({ content: 'JELLYPORT_IDENTITY_V1 discord=22' }),
    );
    expect(receive).not.toHaveBeenCalled();
    expect(JSON.stringify(manager.status())).not.toContain('private Discord failure');
  });

  it.each([
    [['jlogan35'], '22'],
    [['other-user'], null],
    [['jlogan35', 'jlogan35'], null],
  ] as const)('resolves a plain username only when exact and unique', async (names, id) => {
    const { manager, guild, service } = await fixture(sourceSettings);
    const records = names.map((name, index) => member(String(index + 22), name));
    guild.members.search.mockResolvedValue(new Collection(records.map((item) => [item.id, item])));
    await manager.handleSubscriptionMessage(
      subscriptionMessage({
        content: 'Bad news captain! jlogan35 just cancelled their subscription.',
      }),
    );
    expect(service.recordSubscription).toHaveBeenCalledWith(
      expect.objectContaining({ discord_user_id: id, action: 'cancel', username: 'jlogan35' }),
    );
  });

  it('keeps unresolvable mentions as review-only events without leaking errors', async () => {
    const { manager, guild, service } = await fixture(sourceSettings);
    guild.members.fetch.mockRejectedValue(new Error('private-token'));
    await manager.handleSubscriptionMessage(subscriptionMessage());
    expect(service.recordSubscription).toHaveBeenCalledWith(
      expect.objectContaining({ discord_user_id: null }),
    );
    expect(JSON.stringify(service.recordSubscription.mock.calls)).not.toContain('private-token');
  });

  it('emits opt-in role transitions and departures, ignoring unchanged or foreign roles', async () => {
    const { manager, service } = await fixture();
    await manager.handleMemberUpdate(
      asMember(member('22', 'user', { roles: [] })),
      asMember(member()),
    );
    expect(service.recordSubscription).not.toHaveBeenCalled();
    const enabled = await fixture({ discord_role_events: true });
    const before = asMember(member('22', 'jlogan35', { roles: [] })),
      after = asMember(member());
    await enabled.manager.handleMemberUpdate(before, after);
    expect(enabled.service.recordSubscription).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: 'subscribe',
        discord_user_id: '22',
        source: 'discord_role',
      }),
    );
    await enabled.manager.handleMemberUpdate(after, before);
    expect(enabled.service.recordSubscription).toHaveBeenLastCalledWith(
      expect.objectContaining({ action: 'expire' }),
    );
    await enabled.manager.handleMemberUpdate(after, after);
    await enabled.manager.handleMemberUpdate(
      before,
      asMember(member('22', 'user', { guildId: '456' })),
    );
    expect(enabled.service.recordSubscription).toHaveBeenCalledTimes(2);
    await enabled.manager.handleMemberRemove(after);
    expect(enabled.service.recordSubscription).toHaveBeenLastCalledWith(
      expect.objectContaining({ action: 'expire', detail: 'Member left the Discord server.' }),
    );
  });

  it('shutdown prevents pending subscription resolution from recording events later', async () => {
    const { manager, guild, service, client } = await fixture(sourceSettings);
    let resolve!: (value: ReturnType<typeof member>) => void;
    guild.members.fetch.mockImplementation(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const task = manager.dispatchEvent(client as unknown as Client, () =>
      manager.handleSubscriptionMessage(subscriptionMessage()),
    );
    await vi.waitFor(() => expect(guild.members.fetch).toHaveBeenCalled());
    await manager.stop();
    await task;
    resolve(member());
    await Promise.resolve();
    expect(service.recordSubscription).not.toHaveBeenCalled();
  });
});

describe('Discord member discovery', () => {
  it('searches fresh REST members without adding privileged gateway intents', async () => {
    const { manager, guild, factory } = await fixture();
    expect(await manager.searchMembers('  @jlogan  ')).toEqual({
      members: [
        {
          id: '22',
          username: 'jlogan35',
          display_name: null,
          nickname: 'Display alias',
          membership_active: true,
        },
      ],
      truncated: false,
    });
    expect(guild.members.search).toHaveBeenCalledWith({
      query: 'jlogan',
      limit: 26,
      cache: false,
    });
    expect(guild.members.list).not.toHaveBeenCalled();
    expect(factory.mock.calls[0]![0].intents).toEqual([GatewayIntentBits.Guilds]);
  });

  it('keeps real usernames, display names, and server nicknames distinct', async () => {
    const { manager, guild } = await fixture();
    const eligible = member('22', 'actual.user', {
      displayName: 'Global Display Name',
      nickname: 'Captain Nickname',
    });
    const expired = member('23', 'other.user', { roles: [], nickname: null });
    Object.assign(eligible.user, { email: 'private@example.test', avatar: 'private-avatar' });
    Object.assign(eligible, { accessToken: 'private-token', premiumSince: new Date() });
    guild.members.search.mockResolvedValue(
      new Collection([
        ['22', eligible],
        ['23', expired],
      ]),
    );
    const result = await manager.searchMembers('Capt');
    expect(result.members).toEqual([
      {
        id: '22',
        username: 'actual.user',
        display_name: 'Global Display Name',
        nickname: 'Captain Nickname',
        membership_active: true,
      },
      {
        id: '23',
        username: 'other.user',
        display_name: null,
        nickname: null,
        membership_active: false,
      },
    ]);
    expect(JSON.stringify(result)).not.toMatch(/private|roles|premiumSince|accessToken|email/);
  });

  it('marks all human members active when no membership role is configured', async () => {
    const { manager, guild } = await fixture({ discord_member_role_id: '' });
    guild.members.search.mockResolvedValue(
      new Collection([['22', member('22', 'no.role', { roles: [] })]]),
    );
    expect((await manager.searchMembers('no')).members[0]!.membership_active).toBe(true);
  });

  it('excludes bots, foreign guilds, partial members, invalid identities, and duplicates', async () => {
    const { manager, guild } = await fixture();
    const wrongUserId = member('24', 'wrong.id');
    wrongUserId.user.id = '25';
    const partial = member('26', 'partial');
    partial.partial = true;
    guild.members.search.mockResolvedValue(
      new Collection([
        ['22', member('22', 'valid.user')],
        ['duplicate', member('22', 'valid.user')],
        ['23', member('23', 'robot', { bot: true })],
        ['foreign', member('30', 'other.guild', { guildId: '456' })],
        ['invalid', member('not-a-snowflake', 'invalid')],
        ['wrong', wrongUserId],
        ['partial', partial],
        ['control', member('27', 'unsafe\nusername')],
        ['too-long', member('28', 'x'.repeat(33))],
      ]),
    );
    expect((await manager.searchMembers('va')).members.map((item) => item.id)).toEqual(['22']);
  });

  it('puts an exact actual username first and limits incomplete search results to 25', async () => {
    const { manager, guild } = await fixture();
    const members = Array.from({ length: 26 }, (_, index) =>
      member(String(index + 22), `prefix${String(index).padStart(2, '0')}`),
    );
    members[25] = member('99', 'prefix');
    guild.members.search.mockResolvedValue(new Collection(members.map((item) => [item.id, item])));
    const result = await manager.searchMembers('prefix');
    expect(result.members).toHaveLength(25);
    expect(result.members[0]!.username).toBe('prefix');
    expect(result.truncated).toBe(true);
    expect(await manager.matchingUsername('prefix')).toBeNull();
  });

  it('does not auto-match a nickname or display name to an account username', async () => {
    const { manager, guild } = await fixture();
    guild.members.search.mockResolvedValue(
      new Collection([
        ['22', member('22', 'real.account', { nickname: 'nickname', displayName: 'nickname' })],
      ]),
    );
    expect(await manager.matchingUsername('nickname')).toBeNull();
  });

  it('requires exact actual username casing for automatic identity matches', async () => {
    const { manager } = await fixture();
    expect(await manager.matchingUsername('JLOGAN35')).toBeNull();
    expect(await manager.matchingUsername('jlogan35')).toEqual({ id: '22', username: 'jlogan35' });
  });

  it.each(['a', '  ', 'x'.repeat(65), 'bad\nquery', '\u0000username'])(
    'rejects invalid query before calling Discord (%j)',
    async (query) => {
      const { manager, guild } = await fixture();
      await expect(manager.searchMembers(query)).rejects.toThrow('2–64 characters');
      expect(guild.members.search).not.toHaveBeenCalled();
    },
  );

  it.each([{ discord_enabled: false }, { discord_bot_token: '' }])(
    'fails clearly when the bot is disabled or disconnected',
    async (settings) => {
      const { manager, guild } = await fixture(settings);
      await expect(manager.searchMembers('valid')).rejects.toThrow('offline');
      expect(guild.members.search).not.toHaveBeenCalled();
    },
  );

  it('searches only the configured available guild', async () => {
    const { manager, guild } = await fixture();
    guild.available = false;
    await expect(manager.searchMembers('valid')).rejects.toThrow('configured Discord server');
    expect(guild.members.search).not.toHaveBeenCalled();
  });

  it('searches all-numeric usernames as names rather than interpreting them as IDs', async () => {
    const { manager, guild } = await fixture();
    guild.members.search.mockResolvedValue(
      new Collection([['22', member('22', '123456789012345678')]]),
    );
    const result = await manager.searchMembers('123456789012345678');
    expect(result.members[0]!.id).toBe('22');
    expect(result.members[0]!.username).toBe('123456789012345678');
    expect(guild.members.search).toHaveBeenCalledWith({
      query: '123456789012345678',
      limit: 26,
      cache: false,
    });
    expect(guild.members.fetch).not.toHaveBeenCalled();
  });

  it('automatically resolves a complete exact all-numeric username to its real user ID', async () => {
    const { manager, guild } = await fixture();
    guild.members.search.mockResolvedValue(
      new Collection([['22', member('22', '123456789012345678')]]),
    );
    expect(await manager.matchingUsername('123456789012345678')).toEqual({
      id: '22',
      username: '123456789012345678',
    });
    expect(guild.members.fetch).not.toHaveBeenCalled();
  });

  it('returns no matches for a missing username and sanitizes all API errors', async () => {
    const { manager, guild } = await fixture();
    guild.members.search.mockResolvedValue(new Collection());
    expect(await manager.searchMembers('123456789012345678')).toEqual({
      members: [],
      truncated: false,
    });
    guild.members.search.mockRejectedValue({
      code: 50001,
      status: 403,
      message: 'private bot-token server data',
    });
    await expect(manager.searchMembers('name')).rejects.toThrow('Server Members Intent');
    await expect(manager.searchMembers('name')).rejects.not.toThrow('private');
  });

  it('bounds a stalled Discord query to twenty seconds without accepting a late result', async () => {
    const { manager, guild } = await fixture();
    let finish!: (value: Collection<string, ReturnType<typeof member>>) => void;
    guild.members.search.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    vi.useFakeTimers();
    const task = manager.searchMembers('name');
    const assertion = expect(task).rejects.toThrow('could not be searched');
    await vi.advanceTimersByTimeAsync(20_000);
    await assertion;
    finish(new Collection([['22', member()]]));
    await Promise.resolve();
    expect(guild.members.search).toHaveBeenCalledTimes(1);
  });

  it('aborts search on bot restart and discards responses from the prior connection', async () => {
    const { manager, guild, settings } = await fixture();
    let finish!: (value: Collection<string, ReturnType<typeof member>>) => void;
    guild.members.search.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const task = manager.searchMembers('name');
    const assertion = expect(task).rejects.toThrow('connection changed');
    await manager.restart(settings);
    await assertion;
    finish(new Collection([['22', member()]]));
    await Promise.resolve();
    expect(guild.members.search).toHaveBeenCalledTimes(1);
  });
});

async function alertFixture() {
  const base = await fixture();
  let selected: { guild_id: string; user_id: string; username: string } | null = null;
  let generation = 0;
  const alerts = {
    status: vi.fn((_settings: unknown) => ({
      enabled: !!selected,
      recipient_id: selected?.user_id ?? null,
      recipient_username: selected?.username ?? null,
      last_sent_at: null,
      last_error: null as string | null,
      pending_count: selected ? 1 : 0,
    })),
    enable: vi.fn((recipient: NonNullable<typeof selected>, _settings: unknown) => {
      selected = recipient;
      generation++;
    }),
    disable: vi.fn((_id?: string) => {
      selected = null;
      generation++;
    }),
    flush: vi.fn(
      async (
        _settings: unknown,
        send: (id: string, content: string, current: () => boolean) => Promise<void>,
      ) => {
        if (!selected) return;
        const recipient = selected;
        const currentGeneration = generation;
        await send(
          recipient.user_id,
          'Jellyport: a job requires review. Open the admin web page.',
          () => generation === currentGeneration && selected === recipient,
        );
      },
    ),
  };
  Object.assign(base.service, { adminAlerts: alerts });
  return { ...base, alerts };
}

describe('Private admin notifications', () => {
  it('registers fixed private notification actions without a recipient option', () => {
    const command = botCommand()
      .toJSON()
      .options?.find((option) => option.name === 'alerts');
    expect(command).toMatchObject({
      name: 'alerts',
      options: [
        {
          name: 'action',
          required: true,
          choices: [
            { name: 'Enable for me', value: 'enable' },
            { name: 'Disable for me', value: 'disable' },
            { name: 'Send me a test', value: 'test' },
            { name: 'Check status', value: 'status' },
          ],
        },
      ],
    });
  });

  it('tests the invoking admin privately before saving that freshly verified identity', async () => {
    const { manager, admin, recipient, alerts, settings } = await alertFixture();
    admin.user.username = 'current_admin_username';
    const request = interaction();
    await manager.handleAdminAlerts(asInteraction(request), 'enable');
    expect(admin.send).toHaveBeenCalledExactlyOnceWith({
      content: expect.stringContaining('private admin notification test'),
      allowedMentions: { parse: [], repliedUser: false },
      flags: MessageFlags.SuppressEmbeds,
    });
    expect(recipient.send).not.toHaveBeenCalled();
    expect(alerts.enable).toHaveBeenCalledExactlyOnceWith(
      {
        guild_id: '123',
        user_id: '11',
        username: 'current_admin_username',
      },
      settings,
    );
    expect(admin.send.mock.invocationCallOrder[0]).toBeLessThan(
      alerts.enable.mock.invocationCallOrder[0]!,
    );
    expect(request.deferReply).toHaveBeenCalledExactlyOnceWith({ flags: MessageFlags.Ephemeral });
    expect(request.followUp).toHaveBeenCalledExactlyOnceWith({
      content: expect.stringContaining('enabled for you'),
      allowedMentions: { parse: [], repliedUser: false },
      flags: MessageFlags.Ephemeral | MessageFlags.SuppressEmbeds,
    });
    expect(manager.status().admin_alerts).toMatchObject({ enabled: true, recipient_id: '11' });
  });

  it('a test only DMs the invoking admin and never changes the selected recipient', async () => {
    const { manager, admin, recipient, alerts, settings } = await alertFixture();
    alerts.enable({ guild_id: '123', user_id: '33', username: 'other_admin' }, settings);
    const request = interaction();
    await manager.handleAdminAlerts(asInteraction(request), 'test');
    expect(admin.send).toHaveBeenCalledOnce();
    expect(recipient.send).not.toHaveBeenCalled();
    expect(alerts.enable).toHaveBeenCalledOnce();
    expect(manager.status().admin_alerts?.recipient_id).toBe('33');
    expect(request.followUp.mock.calls[0]![0]).toMatchObject({
      content: expect.stringContaining('not changed'),
    });
  });

  it('does not opt in after a failed DM and never posts a channel fallback or upstream details', async () => {
    const { manager, admin, recipient, alerts } = await alertFixture();
    admin.send.mockRejectedValue(new Error('DISCORD TOKEN AND USER SECRET'));
    const request = interaction();
    await manager.handleAdminAlerts(asInteraction(request), 'enable');
    expect(alerts.enable).not.toHaveBeenCalled();
    expect(recipient.send).not.toHaveBeenCalled();
    expect(request.reply).not.toHaveBeenCalled();
    expect(request.followUp.mock.calls[0]![0]).toMatchObject({
      content: expect.stringContaining('Allow direct messages'),
    });
    expect(JSON.stringify(request.followUp.mock.calls)).not.toContain('SECRET');
  });

  it('rechecks admin authorization after the test DM before persisting opt-in', async () => {
    const { manager, admin, guild, alerts } = await alertFixture();
    admin.send.mockImplementation(async () => {
      guild.members.fetch.mockResolvedValue(member('11', 'former_admin', { roles: [] }));
      return {};
    });
    const request = interaction();
    await manager.handleAdminAlerts(asInteraction(request), 'enable');
    expect(admin.send).toHaveBeenCalledOnce();
    expect(alerts.enable).not.toHaveBeenCalled();
    expect(request.followUp.mock.calls[0]![0]).toMatchObject({
      content: expect.stringContaining('requires'),
    });
  });

  it.each(['enable', 'disable', 'test', 'status'])(
    'rejects %s from a non-admin with only an ephemeral reply',
    async (action) => {
      const { manager, guild, admin, alerts } = await alertFixture();
      guild.members.fetch.mockResolvedValue(member('11', 'outsider', { roles: [] }));
      const request = interaction();
      await manager.handleAdminAlerts(asInteraction(request), action);
      expect(alerts.enable).not.toHaveBeenCalled();
      expect(alerts.disable).not.toHaveBeenCalled();
      expect(admin.send).not.toHaveBeenCalled();
      expect(request.followUp.mock.calls[0]![0]).toMatchObject({
        content: expect.stringContaining('requires'),
        flags: MessageFlags.Ephemeral | MessageFlags.SuppressEmbeds,
      });
    },
  );

  it.each([null, '456'])(
    'rejects notification actions outside the configured guild %s',
    async (guildId) => {
      const { manager, guild, alerts, admin } = await alertFixture();
      const request = interaction(guildId);
      await manager.handleAdminAlerts(asInteraction(request), 'enable');
      expect(guild.members.fetch).not.toHaveBeenCalled();
      expect(alerts.enable).not.toHaveBeenCalled();
      expect(admin.send).not.toHaveBeenCalled();
      expect(request.followUp.mock.calls[0]![0]).toMatchObject({
        content: expect.stringContaining('configured Discord server'),
      });
    },
  );

  it('an admin cannot disable another admin’s selected notifications through a slash command', async () => {
    const { manager, alerts, settings } = await alertFixture();
    alerts.enable({ guild_id: '123', user_id: '33', username: 'other_admin' }, settings);
    const request = interaction();
    await manager.handleAdminAlerts(asInteraction(request), 'disable');
    expect(alerts.disable).not.toHaveBeenCalled();
    expect(request.followUp.mock.calls[0]![0]).toMatchObject({
      content: expect.stringContaining('only disable your own'),
    });
    expect(manager.status().admin_alerts?.recipient_id).toBe('33');
  });

  it('the selected admin can disable their notifications without another DM', async () => {
    const { manager, alerts, settings, admin } = await alertFixture();
    alerts.enable({ guild_id: '123', user_id: '11', username: 'server_admin' }, settings);
    const request = interaction();
    await manager.handleAdminAlerts(asInteraction(request), 'disable');
    expect(alerts.disable).toHaveBeenCalledExactlyOnceWith('11');
    expect(admin.send).not.toHaveBeenCalled();
    expect(manager.status().admin_alerts?.enabled).toBe(false);
  });

  it('status replies use fixed text rather than stored names or private delivery errors', async () => {
    const { manager, alerts, settings } = await alertFixture();
    alerts.enable({ guild_id: '123', user_id: '33', username: '@everyone SECRET' }, settings);
    alerts.status.mockReturnValue({
      enabled: true,
      recipient_id: '33',
      recipient_username: '@everyone SECRET',
      last_sent_at: null,
      last_error: 'TOKEN SECRET',
      pending_count: 1,
    });
    const request = interaction();
    await manager.handleAdminAlerts(asInteraction(request), 'status');
    expect(JSON.stringify(request.followUp.mock.calls)).not.toContain('SECRET');
    expect(request.followUp.mock.calls[0]![0]).toMatchObject({
      content: expect.stringContaining('another verified administrator'),
    });
  });

  it('the worker only DMs the selected freshly authorized human admin', async () => {
    const { manager, alerts, settings, client, admin, recipient, guild } = await alertFixture();
    alerts.enable({ guild_id: '123', user_id: '11', username: 'server_admin' }, settings);
    await manager.handleReady(client as unknown as Client);
    await vi.waitFor(() => expect(admin.send).toHaveBeenCalledOnce());
    expect(guild.members.fetch).toHaveBeenCalledExactlyOnceWith({
      user: '11',
      force: true,
      cache: false,
    });
    expect(recipient.send).not.toHaveBeenCalled();
    expect(admin.send.mock.calls[0]![0]).toMatchObject({
      allowedMentions: { parse: [], repliedUser: false },
      flags: MessageFlags.SuppressEmbeds,
    });
  });

  it('never substitutes another administrator for the explicitly selected recipient', async () => {
    const { manager, alerts, settings, client, admin, recipient, guild } = await alertFixture();
    const selected = member('33', 'selected_admin', { admin: true, roles: ['98'] });
    guild.members.fetch.mockImplementation(async (options) =>
      options.user === '33' ? selected : admin,
    );
    alerts.enable({ guild_id: '123', user_id: '33', username: 'selected_admin' }, settings);
    await manager.handleReady(client as unknown as Client);
    await vi.waitFor(() => expect(selected.send).toHaveBeenCalledOnce());
    expect(admin.send).not.toHaveBeenCalled();
    expect(recipient.send).not.toHaveBeenCalled();
  });

  it('denies a selected admin whose retained role lost Administrator despite cached permission', async () => {
    const { manager, alerts, settings, client, admin, guild } = await alertFixture();
    admin.roles.cache.clear();
    admin.roles.cache.set('98', { id: '98' });
    admin.permissions.has.mockReturnValue(true);
    // Discord's current role keeps the same ID, but the Administrator bit is gone.
    guild.roles.fetch.mockResolvedValue(
      new Collection([
        ['123', tagRole('123', '@everyone', { position: 0 })],
        ['98', tagRole('98', 'Former server admin', { permissions: 0n })],
      ]),
    );
    alerts.enable({ guild_id: '123', user_id: '11', username: 'server_admin' }, settings);
    await manager.handleReady(client as unknown as Client);
    await vi.waitFor(() =>
      expect(manager.status().error).toBe('A Discord event could not be processed.'),
    );
    expect(guild.roles.fetch).toHaveBeenCalledOnce();
    expect(guild.roles.fetch).toHaveBeenCalledWith(undefined, { cache: false });
    expect(admin.permissions.has).not.toHaveBeenCalled();
    expect(admin.send).not.toHaveBeenCalled();
  });

  it('accepts the freshly fetched server owner even without an administrator role', async () => {
    const { manager, guild, admin } = await alertFixture();
    admin.roles.cache.clear();
    Object.assign(guild, { fetch: vi.fn(async () => ({ ...guild, ownerId: '11' })) });
    await manager.handleAdminAlerts(asInteraction(interaction()), 'test');
    expect(admin.send).toHaveBeenCalledOnce();
    expect(admin.permissions.has).not.toHaveBeenCalled();
  });

  it('does not trust a cached owner ID after server ownership transfers', async () => {
    const { manager, guild, admin } = await alertFixture();
    admin.roles.cache.clear();
    admin.permissions.has.mockReturnValue(true);
    guild.ownerId = '11';
    Object.assign(guild, { fetch: vi.fn(async () => ({ ...guild, ownerId: '777' })) });
    const request = interaction();
    await manager.handleAdminAlerts(asInteraction(request), 'test');
    expect(admin.send).not.toHaveBeenCalled();
    expect(request.followUp.mock.calls[0]![0]).toMatchObject({
      content: expect.stringContaining('requires'),
    });
  });

  it('rejects a configured admin role deleted from the freshly fetched role list', async () => {
    const { manager, guild, admin } = await alertFixture();
    guild.roles.fetch.mockResolvedValue(
      new Collection([['123', tagRole('123', '@everyone', { position: 0 })]]),
    );
    const request = interaction();
    await manager.handleAdminAlerts(asInteraction(request), 'enable');
    expect(admin.send).not.toHaveBeenCalled();
    expect(request.followUp.mock.calls[0]![0]).toMatchObject({
      content: expect.stringContaining('requires'),
    });
  });

  it('fails closed with a fixed private reply if fresh administrator roles cannot be read', async () => {
    const { manager, guild, admin } = await alertFixture();
    guild.roles.fetch.mockRejectedValue(new Error('TOKEN AND USER SECRET'));
    const request = interaction();
    await manager.handleAdminAlerts(asInteraction(request), 'test');
    expect(admin.send).not.toHaveBeenCalled();
    expect(request.followUp.mock.calls[0]![0]).toMatchObject({
      content: expect.stringContaining('could not be verified'),
      flags: MessageFlags.Ephemeral | MessageFlags.SuppressEmbeds,
    });
    expect(JSON.stringify(request.followUp.mock.calls)).not.toContain('SECRET');
  });

  it('aborts stale role verification when the bot stops before a private send', async () => {
    const { manager, alerts, settings, client, admin, guild } = await alertFixture();
    alerts.enable({ guild_id: '123', user_id: '11', username: 'server_admin' }, settings);
    let finish!: (value: Awaited<ReturnType<typeof guild.roles.fetch>>) => void;
    guild.roles.fetch.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await manager.handleReady(client as unknown as Client);
    await vi.waitFor(() => expect(guild.roles.fetch).toHaveBeenCalledOnce());
    await manager.stop();
    finish(new Collection([['99', tagRole('99', 'Jellyport admin')]]));
    await Promise.resolve();
    expect(guild.members.fetch).not.toHaveBeenCalled();
    expect(admin.send).not.toHaveBeenCalled();
  });

  it('dispatches notification commands with private replies through the registered event handler', async () => {
    const { manager, client, alerts } = await alertFixture();
    const request = Object.assign(interaction(), {
      commandName: 'jellyport',
      isChatInputCommand: () => true,
      options: { getSubcommand: () => 'alerts', getString: () => 'status' },
    });
    client.emit(Events.InteractionCreate, request);
    await vi.waitFor(() => expect(request.followUp).toHaveBeenCalledOnce());
    expect(alerts.enable).not.toHaveBeenCalled();
    expect(request.followUp.mock.calls[0]![0]).toMatchObject({
      content: expect.stringContaining('disabled'),
      flags: MessageFlags.Ephemeral | MessageFlags.SuppressEmbeds,
    });
    await manager.stop();
  });

  it.each([
    member('11', 'former_admin', { roles: [] }),
    member('11', 'robot', { roles: ['99'], bot: true }),
    member('22', 'wrong_identity', { roles: ['99'] }),
    member('11', 'wrong_server', { roles: ['99'], guildId: '456' }),
  ])(
    'refuses notification delivery after recipient authorization or identity changes',
    async (invalid) => {
      const { manager, alerts, settings, client, admin, guild } = await alertFixture();
      alerts.enable({ guild_id: '123', user_id: '11', username: 'server_admin' }, settings);
      guild.members.fetch.mockResolvedValue(invalid);
      await manager.handleReady(client as unknown as Client);
      await vi.waitFor(() => expect(alerts.flush).toHaveBeenCalledOnce());
      await vi.waitFor(() =>
        expect(manager.status().error).toBe('A Discord event could not be processed.'),
      );
      expect(admin.send).not.toHaveBeenCalled();
      expect(invalid.send).not.toHaveBeenCalled();
    },
  );

  it('rechecks the selected recipient generation after awaiting Discord membership', async () => {
    const { manager, alerts, settings, client, admin, guild } = await alertFixture();
    alerts.enable({ guild_id: '123', user_id: '11', username: 'server_admin' }, settings);
    let finish!: (value: typeof admin) => void;
    guild.members.fetch.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await manager.handleReady(client as unknown as Client);
    await vi.waitFor(() => expect(guild.members.fetch).toHaveBeenCalledOnce());
    alerts.enable({ guild_id: '123', user_id: '33', username: 'other_admin' }, settings);
    finish(admin);
    await manager.stop();
    expect(admin.send).not.toHaveBeenCalled();
  });

  it('stopping aborts pending notification authorization and leaves no late send', async () => {
    const { manager, alerts, settings, client, admin, guild } = await alertFixture();
    alerts.enable({ guild_id: '123', user_id: '11', username: 'server_admin' }, settings);
    let finish!: (value: typeof admin) => void;
    guild.members.fetch.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await manager.handleReady(client as unknown as Client);
    await vi.waitFor(() => expect(guild.members.fetch).toHaveBeenCalledOnce());
    await manager.stop();
    finish(admin);
    await Promise.resolve();
    expect(admin.send).not.toHaveBeenCalled();
  });

  it('restart with a different guild aborts the old notification before any private send', async () => {
    const { manager, alerts, settings, client, admin, guild } = await alertFixture();
    alerts.enable({ guild_id: '123', user_id: '11', username: 'server_admin' }, settings);
    let finish!: (value: typeof admin) => void;
    guild.members.fetch.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await manager.handleReady(client as unknown as Client);
    await vi.waitFor(() => expect(guild.members.fetch).toHaveBeenCalledOnce());
    await manager.restart({ ...settings, discord_guild_id: '456' });
    finish(admin);
    await Promise.resolve();
    expect(admin.send).not.toHaveBeenCalled();
  });

  it('notification flushes do not overlap and their worker timer stops with the bot', async () => {
    const { manager, alerts, client } = await alertFixture();
    vi.useFakeTimers();
    let finish!: () => void;
    alerts.flush.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await manager.handleReady(client as unknown as Client);
    expect(alerts.flush).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(alerts.flush).toHaveBeenCalledOnce();
    finish();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(alerts.flush).toHaveBeenCalledTimes(2);
    finish();
    await vi.advanceTimersByTimeAsync(0);
    await manager.stop();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(alerts.flush).toHaveBeenCalledTimes(2);
  });

  it('shutdown joins an alert flush already working on persistent state', async () => {
    const { manager, alerts, client } = await alertFixture();
    let finish!: () => void;
    alerts.flush.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await manager.handleReady(client as unknown as Client);
    await vi.waitFor(() => expect(alerts.flush).toHaveBeenCalledOnce());
    let stopped = false;
    const stop = manager.stop().then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);
    finish();
    await stop;
    expect(stopped).toBe(true);
  });
});
