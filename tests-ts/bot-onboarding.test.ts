import { EventEmitter } from 'node:events';
import {
  Collection,
  GatewayIntentBits,
  PermissionFlagsBits,
  type Client,
  type GuildMember,
  type Message,
} from 'discord.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BotManager, botIntents, type BotService } from '../server/bot.js';
import { DEFAULT_SETTINGS, type Settings } from '../server/types.js';

const guildId = '100001';
const owner = '200001';
const paid = '300001',
  extra = '300002',
  verified = '300003',
  tos = '300004';
const requirements = [paid, verified, tos];

function member(ids: string[], id = owner) {
  return {
    id,
    user: { id, username: 'crew', bot: false },
    guild: { id: guildId },
    partial: false,
    roles: {
      cache: new Collection(ids.map((roleId) => [roleId, { id: roleId }] as const)),
      remove: vi.fn(),
    },
    send: vi.fn(async () => ({ id: '400001' })),
  };
}

function role(id: string, name: string, permissions = 0n) {
  return {
    id,
    name,
    guild: { id: guildId },
    managed: false,
    permissions: { bitfield: permissions },
    comparePositionTo: () => -1,
  };
}

let bot: BotManager;
afterEach(async () => {
  await bot.stop();
});

async function fixture(overrides: Partial<Settings> = {}) {
  const settings: Settings = {
    ...DEFAULT_SETTINGS,
    discord_enabled: true,
    discord_bot_token: 'synthetic',
    discord_guild_id: guildId,
    discord_admin_role_id: '500001',
    discord_member_role_id: '500002',
    discord_emby_role_id: '500003',
    new_subscriber_source: 'mee6_roles',
    discord_role_events: false,
    discord_message_events: false,
    onboarding_roles: {
      guild_id: guildId,
      verified_role_id: verified,
      tos_role_id: tos,
      tiers: [
        { tier_id: 'one', role_id: paid },
        { tier_id: 'two', role_id: extra },
      ],
    },
    ...overrides,
  };
  const service = {
    onboardingRoleChange: vi.fn(async (..._args: unknown[]) => {}),
    recordSubscription: vi.fn(),
  };
  const recipient = member(requirements);
  const roles = new Collection(
    [
      role(guildId, '@everyone'),
      ...requirements.map((id) => role(id, 'Repeated label')),
      role(extra, 'Other tier'),
      role('500001', 'Jellyport Admin'),
      role('500003', 'Organization'),
      role('500004', 'Server Admin', PermissionFlagsBits.Administrator),
      { ...role('500005', 'Managed'), managed: true },
      { ...role('500006', 'Foreign'), guild: { id: '600001' } },
    ].map((entry) => [entry.id, entry] as const),
  );
  const guild = {
    id: guildId,
    available: true,
    roles: { fetch: vi.fn(async () => roles) },
    members: { fetch: vi.fn(async (_input: unknown) => recipient) },
  };
  const client = Object.assign(new EventEmitter(), {
    user: { id: '700001' },
    isReady: () => true,
    guilds: { cache: new Collection([[guild.id, guild]]) },
    login: vi.fn(async () => 'synthetic'),
    destroy: vi.fn(),
  });
  bot = new BotManager(service as unknown as BotService, {
    clientFactory: () => client as unknown as Client,
  });
  await bot.restart(settings);
  const change = (before: ReturnType<typeof member>, after: ReturnType<typeof member>) =>
    bot.handleMemberUpdate(before as unknown as GuildMember, after as unknown as GuildMember);
  const approval = { guild_id: guildId, role_ids: requirements, guard: vi.fn() };
  const deliver = (gate?: typeof approval) =>
    bot.sendCredentials(
      owner,
      'crew',
      'synthetic-secret',
      'https://media.test',
      false,
      undefined,
      gate,
    );
  return { service, client, guild, roles, settings, change, recipient, approval, deliver };
}

describe('paid role onboarding', () => {
  it('offers exact read-only guild roles without management rights, excluding unsafe choices', async () => {
    const { guild, settings } = await fixture();
    expect(botIntents(settings)).toEqual([
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMembers,
    ]);
    const result = await bot.onboardingRoles();
    expect(result.guild_id).toBe(guildId);
    expect(result.roles).toEqual([
      { id: extra, name: 'Other tier' },
      ...requirements.map((id) => ({ id, name: 'Repeated label' })),
    ]);
    expect(guild.members.fetch).not.toHaveBeenCalled();
    guild.roles.fetch.mockRejectedValueOnce(new Error('private upstream failure'));
    await expect(bot.onboardingRoles()).rejects.toThrow('Discord roles could not be verified');
  });

  it('wakes the same owner on delayed roles even with ordinary subscriber events off', async () => {
    const { change, service } = await fixture();
    await change(member([]), member([paid]));
    await change(member([paid]), member([paid, verified]));
    await change(member([paid, verified]), member(requirements));
    await change(member(requirements), member([...requirements, '900001']));
    await change(member(requirements), member([extra, verified, tos]));
    expect(service.onboardingRoleChange.mock.calls).toEqual([
      [owner, [], [paid], guildId],
      [owner, [paid], [paid, verified], guildId],
      [owner, [paid, verified], requirements, guildId],
      [owner, requirements, [extra, verified, tos], guildId],
    ]);
    expect(service.recordSubscription).not.toHaveBeenCalled();
  });

  it('ignores partial, bot, foreign, and contradictory role updates', async () => {
    const { change, service } = await fixture();
    const bad = [
      { ...member(requirements), partial: true },
      { ...member(requirements), user: { ...member([]).user, partial: true } },
      { ...member(requirements), user: { ...member([]).user, bot: true } },
      { ...member(requirements), guild: { id: '800001' } },
      { ...member(requirements), user: { ...member([]).user, id: '800001' } },
      member(requirements, '800001'),
    ];
    for (const invalid of bad) {
      await change(invalid, member([]));
      await change(member([]), invalid);
    }
    expect(service.onboardingRoleChange).not.toHaveBeenCalled();
    expect(service.recordSubscription).not.toHaveBeenCalled();
  });

  it('keeps expiry, suppresses generic positive role events and announcements', async () => {
    const { change, service, settings } = await fixture({
      discord_role_events: true,
      discord_message_events: true,
      discord_subscription_channel_id: '900002',
      discord_subscription_bot_id: '900003',
    });
    await change(member([]), member([settings.discord_member_role_id]));
    await bot.handleSubscriptionMessage({
      id: '900004',
      guild: { id: guildId },
      channelId: settings.discord_subscription_channel_id,
      author: { id: settings.discord_subscription_bot_id, bot: true },
      webhookId: null,
      content: `Good news captain! <@${owner}> just subscribed to One!`,
      createdAt: new Date(),
    } as unknown as Message);
    expect(service.recordSubscription).not.toHaveBeenCalled();
    await change(member([settings.discord_member_role_id]), member([]));
    expect(service.recordSubscription).toHaveBeenCalledOnce();
    expect(service.recordSubscription).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'expire', discord_user_id: owner }),
    );
  });

  it('checks exact fresh human membership and rejects same-name replacement roles', async () => {
    const { guild, roles } = await fixture();
    await expect(bot.onboardingMember(owner)).resolves.toEqual({
      id: owner,
      username: 'crew',
      roles: requirements,
    });
    expect(guild.members.fetch).toHaveBeenCalledWith({ user: owner, force: true, cache: false });
    for (const bad of [
      { ...member(requirements), partial: true },
      { ...member(requirements), user: { ...member([]).user, bot: true } },
      { ...member(requirements), guild: { id: '800001' } },
      { ...member(requirements), user: { ...member([]).user, id: '800001' } },
      member(requirements, '800001'),
    ]) {
      guild.members.fetch.mockResolvedValueOnce(bad);
      await expect(bot.onboardingMember(owner)).rejects.toThrow();
    }
    roles.delete(paid);
    roles.set('800001', role('800001', 'Repeated label'));
    await expect(bot.onboardingMember(owner)).rejects.toThrow('onboarding roles');
  });

  it('withholds automatic delivery for each lost role, ambiguous tiers and a changed approval', async () => {
    const { guild, approval, deliver, recipient } = await fixture();
    for (const ids of [
      ...requirements.map((id) => requirements.filter((present) => id !== present)),
      [...requirements, extra],
    ]) {
      const changed = member(ids);
      guild.members.fetch.mockResolvedValueOnce(changed);
      await expect(deliver(approval)).rejects.toMatchObject({ issue: 'unavailable' });
      expect(changed.send).not.toHaveBeenCalled();
    }
    await expect(deliver({ ...approval, guild_id: '800001' })).rejects.toMatchObject({
      issue: 'unavailable',
    });
    await expect(deliver({ ...approval, role_ids: [extra, verified, tos] })).rejects.toMatchObject({
      issue: 'unavailable',
    });
    expect(approval.guard).not.toHaveBeenCalled();
    expect(recipient.send).not.toHaveBeenCalled();
    await deliver(approval);
    expect(approval.guard).toHaveBeenCalledBefore(recipient.send);
    expect(recipient.send).toHaveBeenCalledOnce();
  });

  it('runs the final guard after a stalled member fetch, without changing manual delivery', async () => {
    const { guild, approval, deliver, recipient } = await fixture();
    let resume!: (value: typeof recipient) => void;
    guild.members.fetch.mockReturnValueOnce(
      new Promise((resolve) => {
        resume = resolve;
      }),
    );
    const sending = deliver(approval);
    await vi.waitFor(() => expect(guild.members.fetch).toHaveBeenCalledOnce());
    expect(approval.guard).not.toHaveBeenCalled();
    approval.guard.mockImplementation(() => {
      throw new Error('private rejection');
    });
    resume(recipient);
    await expect(sending).rejects.toMatchObject({ issue: 'unavailable' });
    expect(approval.guard).toHaveBeenCalledOnce();
    expect(recipient.send).not.toHaveBeenCalled();
    recipient.roles.cache.clear();
    await deliver();
    expect(recipient.send).toHaveBeenCalledOnce();
    expect(guild.roles.fetch).toHaveBeenCalledOnce();
  });

  it('stops an in-flight DM when the saved gate changes without reconnecting the bot', async () => {
    const { guild, settings, approval, deliver, recipient, client } = await fixture();
    let resume!: (value: typeof recipient) => void;
    guild.members.fetch.mockReturnValueOnce(
      new Promise((resolve) => {
        resume = resolve;
      }),
    );
    const sending = deliver(approval);
    await vi.waitFor(() => expect(guild.members.fetch).toHaveBeenCalledOnce());
    await bot.applySettings(settings, {
      ...settings,
      onboarding_roles: { ...settings.onboarding_roles!, verified_role_id: '800001' },
    });
    resume(recipient);
    await expect(sending).rejects.toMatchObject({ issue: 'unavailable' });
    expect(client.destroy).not.toHaveBeenCalled();
    expect(approval.guard).not.toHaveBeenCalled();
    expect(recipient.send).not.toHaveBeenCalled();
  });

  it('reserves saved tier and gate IDs against Stripe cleanup even while Stripe is selected', async () => {
    const { guild, recipient } = await fixture({ new_subscriber_source: 'stripe' });
    const manager = member([], '700001');
    Object.assign(manager, { permissions: { has: () => true } });
    Object.assign(manager.roles, { highest: role('700002', 'Manager') });
    guild.members.fetch.mockResolvedValue(manager);
    for (const id of requirements) {
      await expect(bot.removeSubscriberRole(owner, id, [id], () => {})).rejects.toThrow(
        'Subscriber cleanup roles',
      );
    }
    expect(manager.roles.remove).not.toHaveBeenCalled();
    expect(recipient.roles.remove).not.toHaveBeenCalled();
  });
});
