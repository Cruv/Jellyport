import { DefaultUserAgent, PermissionFlagsBits, Routes } from 'discord.js';
import type { Result } from './contracts.js';
import { DiscordFailure, failureCode, refusalOf } from './discord/failures.js';
import { isDiscordId } from './discord/ids.js';
import type { DiscordFound, DiscordId, Named, PlainText, Secret } from './http/answers.js';
import { abortable, isObject, type JsonObject } from './media.js';
import { refuse } from './refuse.js';

const invalid = () => new DiscordFailure('unexpected');
const unavailable = () => new DiscordFailure('discord_offline');
const refused = () => new DiscordFailure('discord_refused');

/** The name of a server or a role as Discord gives it, or null if it cannot be shown. */
export const shownName = (name: unknown): PlainText | null =>
  typeof name !== 'string' || !name.trim() || name.length > 200 || /\p{Cc}/u.test(name)
    ? null
    : name;

function named(row: JsonObject): Named {
  const { id } = row;
  const name = shownName(row.name);
  if (!isDiscordId(id) || name === null) throw invalid();
  return { id, name };
}

function rows(value: unknown, limit: number, server?: DiscordId): JsonObject[] {
  if (!Array.isArray(value) || value.length > limit) throw invalid();
  const seen = new Set<string>();
  for (const row of value) {
    if (
      !isObject(row) ||
      !isDiscordId(row.id) ||
      seen.has(row.id) ||
      (row.guild_id !== undefined && row.guild_id !== server)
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
    throw signal.aborted ? unavailable() : invalid();
  } finally {
    reader.releaseLock();
  }
}

/** Reads without starting the gateway, changing settings or keeping the token. */
async function discover(
  token: Secret,
  server: DiscordId | null,
  signal: AbortSignal,
): Promise<DiscordFound> {
  if (!/^[A-Za-z0-9._-]{1,4096}$/.test(token)) throw refused();
  if (server !== null && !isDiscordId(server)) throw refused();
  async function get(path: string) {
    let response: Response;
    try {
      signal.throwIfAborted();
      response = await abortable(
        fetch('https://discord.com/api/v10' + path, {
          method: 'GET',
          redirect: 'error',
          credentials: 'omit',
          cache: 'no-store',
          signal,
          headers: {
            Authorization: 'Bot ' + token,
            Accept: 'application/json',
            'User-Agent': DefaultUserAgent,
          },
        }),
        signal,
      );
    } catch {
      throw unavailable();
    }
    if (response.status !== 200 || response.redirected) {
      void response.body?.cancel().catch(() => {});
      // 404: this bot is not in that server.
      throw [401, 403, 404].includes(response.status) ? refused() : unavailable();
    }
    return body(response, signal);
  }
  const app = await get(Routes.currentApplication());
  if (!isObject(app) || !isDiscordId(app.id)) throw invalid();
  const servers: Named[] = [];
  const roles: Named[] = [];
  // Never accept an arbitrary guild path, even when the selected ID came from an earlier lookup.
  const seen = new Set<string>();
  let after = '';
  for (let page = 0; page < 5; page++) {
    const values = rows(
      await get(Routes.userGuilds() + '?limit=200' + (after ? '&after=' + after : '')),
      200,
    );
    for (const row of values) {
      const item = named(row);
      if (seen.has(item.id)) throw invalid();
      seen.add(item.id);
      servers.push(item);
      after = item.id;
    }
    if (values.length < 200) break;
  }
  if (server) {
    if (!seen.has(server)) throw refused();
    for (const role of rows(await get(Routes.guildRoles(server)), 500, server)) {
      // Left out: "everyone", which has the server's ID, and the roles of bots and integrations.
      if (role.id === server || role.managed !== false) continue;
      if (typeof role.permissions !== 'string' || !/^[0-9]{1,20}$/.test(role.permissions))
        throw invalid();
      if ((BigInt(role.permissions) & PermissionFlagsBits.Administrator) === 0n)
        roles.push(named(role));
    }
  }
  for (const list of [servers, roles])
    list.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  const result: DiscordFound = { application_id: app.id, servers, roles };
  if (JSON.stringify(result).includes(token)) throw invalid();
  return result;
}

/** The servers a token's bot has joined and, for a chosen one, its ordinary roles. */
export async function lookUpDiscord(
  token: Secret,
  server_id: DiscordId | null,
  signal: AbortSignal,
): Promise<Result<DiscordFound, 'discord_offline' | 'discord_refused' | 'unexpected'>> {
  try {
    return { ok: true, value: await discover(token, server_id, signal) };
  } catch (error) {
    const refusal = refusalOf(failureCode(error));
    // Nothing above gives `not_connected`: a look-up needs no saved connection.
    return {
      ok: false,
      refusal: refusal.code === 'not_connected' ? refuse('unexpected') : refusal,
    };
  }
}
