import { ChannelType, DefaultUserAgent, PermissionFlagsBits, Routes } from 'discord.js';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { snowflake } from './bot.js';
import { ServiceError } from './errors.js';
import type { JellyportApp } from './main.js';
import { abortable, isObject, type JsonObject } from './media.js';
import { WindowLimiter } from './security.js';
import { onboardingRoleIds } from './onboarding-role-settings.js';
import { DEMO_COMMUNITY_SETTINGS, type Settings } from './types.js';

type Input = { token?: string; guild_id?: string };
type Choice = { id: string; name: string };
type Options = {
  application_id: string;
  guilds: Choice[];
  guild_id?: string;
  roles: Choice[];
  channels: Choice[];
  bots: Choice[];
};
type Read = {
  signal: AbortSignal;
  guard: () => void;
  fail: (error: unknown) => never;
  dispose: () => void;
};
const invalid = () => new ServiceError('Discord returned incomplete setup details. Try again.');
const unavailable = () => new ServiceError('Could not reach Discord. Try again.');
const guildError = () => new ServiceError('Select a server this bot has joined.');
const validId = (value: unknown): value is string =>
  typeof value === 'string' && value.length >= 5 && snowflake(value) === value;

function choice(row: JsonObject, id = row.id): Choice {
  const name = row.name;
  if (
    !validId(id) ||
    typeof name !== 'string' ||
    !name.trim() ||
    name.length > 200 ||
    /\p{Cc}/u.test(name)
  )
    throw invalid();
  return { id, name };
}

function rows(value: unknown, limit: number, guild?: string): JsonObject[] {
  if (!Array.isArray(value) || value.length > limit) throw invalid();
  const seen = new Set<string>();
  for (const row of value) {
    if (
      !isObject(row) ||
      !validId(row.id) ||
      seen.has(row.id) ||
      (row.guild_id !== undefined && row.guild_id !== guild)
    )
      throw invalid();
    seen.add(row.id);
  }
  return value;
}

async function body(response: Response, signal: AbortSignal): Promise<unknown> {
  const limit = 2 * 1024 * 1024;
  if (!response.body || Number(response.headers.get('content-length')) > limit) {
    void response.body?.cancel().catch(() => {});
    throw invalid();
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf8', { fatal: true });
  let bytes = 0;
  let text = '';
  try {
    while (true) {
      const chunk = await abortable(reader.read(), signal);
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > limit) throw invalid();
      text += decoder.decode(chunk.value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } catch {
    void reader.cancel().catch(() => {});
    throw invalid();
  } finally {
    reader.releaseLock();
  }
}

/** Discover options without starting the gateway, changing settings or retaining a draft token. */
async function discover(
  token: string,
  guild: string | undefined,
  read: Pick<Read, 'signal' | 'guard'>,
  selectedRoles?: readonly string[],
): Promise<Options> {
  if (!/^[A-Za-z0-9._-]{1,4096}$/.test(token))
    throw new ServiceError('Enter the Discord bot token.');
  if (guild !== undefined && !validId(guild)) throw guildError();
  async function get(path: string) {
    read.guard();
    let response: Response;
    try {
      response = await abortable(
        fetch('https://discord.com/api/v10' + path, {
          method: 'GET',
          redirect: 'error',
          credentials: 'omit',
          cache: 'no-store',
          signal: read.signal,
          headers: {
            Authorization: 'Bot ' + token,
            Accept: 'application/json',
            'User-Agent': DefaultUserAgent,
          },
        }),
        read.signal,
      );
    } catch {
      throw unavailable();
    }
    if (response.status !== 200 || response.redirected) {
      void response.body?.cancel().catch(() => {});
      if (response.status === 401) throw new ServiceError('Discord rejected the bot token.');
      if (response.status === 403 || response.status === 404) throw guildError();
      if (response.status === 429)
        throw new ServiceError('Discord is busy. Wait a minute and try again.');
      throw unavailable();
    }
    const result = await body(response, read.signal);
    read.guard();
    return result;
  }
  const app = await get(Routes.currentApplication());
  if (!isObject(app) || !validId(app.id)) throw invalid();
  const result: Options = { application_id: app.id, guilds: [], roles: [], channels: [], bots: [] };
  // Never accept an arbitrary guild path, even when the selected ID came from an earlier lookup.
  const seen = new Set<string>();
  let after = '';
  for (let page = 0; page < 5; page++) {
    const values = rows(
      await get(Routes.userGuilds() + '?limit=200' + (after ? '&after=' + after : '')),
      200,
    );
    for (const row of values) {
      const item = choice(row);
      if (seen.has(item.id)) throw invalid();
      seen.add(item.id);
      result.guilds.push(item);
      after = item.id;
    }
    if (values.length < 200) break;
  }
  if (guild) {
    if (!seen.has(guild)) throw guildError();
    result.guild_id = guild;
    const bots = new Set<string>();
    for (const role of rows(await get(Routes.guildRoles(guild)), 500, guild)) {
      if (role.id === guild) continue;
      if (
        selectedRoles?.includes(String(role.id)) &&
        (typeof role.permissions !== 'string' ||
          !/^[0-9]{1,20}$/.test(role.permissions) ||
          (BigInt(role.permissions) & PermissionFlagsBits.Administrator) !== 0n)
      )
        throw new ServiceError('Choose ordinary, non-administrator roles for onboarding.');
      if (role.managed === false) result.roles.push(choice(role));
      // Managed bot roles carry an immutable bot ID. Never search all members
      // or identify a trusted message author by display name.
      if (role.managed === true && isObject(role.tags)) {
        const id = role.tags.bot_id;
        if (validId(id) && id !== app.id && !bots.has(id)) {
          result.bots.push(choice(role, id));
          bots.add(id);
        }
      }
    }
    if (!selectedRoles)
      for (const channel of rows(await get(Routes.guildChannels(guild)), 1000, guild))
        if (
          channel.guild_id === guild &&
          (channel.type === ChannelType.GuildText || channel.type === ChannelType.GuildAnnouncement)
        )
          result.channels.push(choice(channel));
  }
  for (const options of [result.guilds, result.roles, result.channels, result.bots])
    options.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  if (JSON.stringify(result).includes(token)) throw invalid();
  return result;
}

// The active gateway is still serving the saved connection. Re-read the
// proposed roles using the proposed token before committing either change.
export async function verifyProposedDiscord(
  settings: Settings,
  read: Pick<Read, 'signal' | 'guard'>,
) {
  const options = await discover(
    settings.discord_bot_token,
    settings.discord_guild_id,
    read,
    onboardingRoleIds(settings),
  );
  if (
    (settings.discord_application_id &&
      settings.discord_application_id !== options.application_id) ||
    (settings.discord_admin_role_id &&
      !options.roles.some((role) => role.id === settings.discord_admin_role_id))
  )
    throw new ServiceError('Refresh Discord and select this bot and its administrator role.');
  return options;
}

function demo(guild?: string): Options {
  const id = DEMO_COMMUNITY_SETTINGS.discord_guild_id;
  if (guild !== undefined && guild !== id) throw guildError();
  return {
    application_id: '111111111111111112',
    guilds: [{ id, name: 'Demo server' }],
    ...(guild ? { guild_id: guild } : {}),
    roles: guild
      ? [
          { id: '111111111111111113', name: 'Administrators' },
          { id: DEMO_COMMUNITY_SETTINGS.discord_member_role_id, name: 'Subscribers' },
        ]
      : [],
    channels: guild ? [{ id: '111111111111111114', name: 'subscriptions' }] : [],
    bots: guild ? [{ id: '111111111111111115', name: 'MEE6' }] : [],
  };
}

export function registerDiscordSetup(
  app: JellyportApp,
  workflowRequest: (request: FastifyRequest, reply: FastifyReply, timeout?: number) => Read,
) {
  const limiter = new WindowLimiter(20, 60_000);
  app.addHook('onClose', async () => limiter.clear());
  app.post<{ Body: Input }>(
    '/api/discord/setup',
    {
      schema: {
        querystring: { type: 'object', additionalProperties: false, properties: {} },
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            token: { type: 'string', minLength: 1, maxLength: 4096 },
            guild_id: { type: 'string', pattern: '^[1-9][0-9]{4,19}$' },
          },
        },
      },
    },
    async (request, reply) => {
      if (!limiter.allow(request.ip)) {
        reply.header('Retry-After', '60');
        throw Object.assign(new Error('Wait a minute before refreshing Discord setup.'), {
          statusCode: 429,
        });
      }
      const read = workflowRequest(request, reply, 15_000);
      try {
        read.guard();
        const { service, store } = app.jellyport;
        const { token, guild_id } = request.body;
        const result = service.demo
          ? demo(guild_id)
          : await discover(token ?? store.settings().discord_bot_token, guild_id, read);
        read.guard();
        return result;
      } catch (error) {
        return read.fail(error);
      } finally {
        read.dispose();
      }
    },
  );
}
