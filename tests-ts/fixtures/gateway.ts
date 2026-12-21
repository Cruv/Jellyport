// A private Discord guild for the actual discord.js client. The initial GUILD_CREATE
// deliberately omits everyone except the bot, as happens without presence intent.
// No test has to construct GuildMembers, synthesize role deltas or stub BotManager.
import { randomBytes, randomInt } from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { WebSocketServer, type WebSocket } from 'ws';

export type GatewayMember = {
  id: string;
  username: string;
  roles: string[];
  nick?: string;
  joined_at: string;
  bot?: boolean;
};
export interface PrivateMessage {
  recipient: string;
  content: string;
  outcome: 'accepted' | 'refused' | 'lost-response';
}

export async function startGateway() {
  let sequence = BigInt(randomInt(1_000_000, 9_000_000)) * 100_000_000_000n;
  const id = () => String(++sequence);
  const ids = {
    guild: id(),
    bot: id(),
    captain: id(),
    admin: id(),
    sloop: id(),
    brigantine: id(),
    galleon: id(),
    verified: id(),
    tos: id(),
  };
  const token = randomBytes(42).toString('base64url');
  const roles = [
    [ids.guild, '@everyone'],
    [ids.admin, 'Captain'],
    [ids.sloop, 'Sloop'],
    [ids.brigantine, 'Brigantine'],
    [ids.galleon, 'Galleon'],
    [ids.verified, 'Verified Crewmember'],
    [ids.tos, 'Blackbeard ToS'],
  ].map(([id, name], position) => ({
    id,
    name,
    position,
    permissions: '0',
    managed: false,
    color: 0,
    hoist: false,
    mentionable: false,
    flags: 0,
    unicode_emoji: null,
    icon: null,
  }));
  const members = new Map<string, GatewayMember>();
  const channels = new Map<string, string>();
  const messages: PrivateMessage[] = [];
  const refused = new Set<string>();
  const faults = {
    administratorRole: '',
    incompleteRoster: false,
    failedRoster: false,
    dropMessageResponse: false,
    unverifiable: new Set<string>(),
  };
  const traffic = {
    connections: 0,
    lists: 0,
    lookups: 0,
    unhandled: [] as string[],
    external: 0,
  };
  const clients = new Set<WebSocket>();
  let seq = 0;
  function dispatch(t: string, d: unknown) {
    for (const client of clients) client.send(JSON.stringify({ op: 0, t, d, s: ++seq }));
  }
  function user(m: GatewayMember) {
    return {
      id: m.id,
      username: m.username,
      avatar: null,
      global_name: null,
      discriminator: '0',
      bot: !!m.bot,
    };
  }
  function member(m: GatewayMember) {
    return {
      user: user(m),
      nick: m.nick ?? null,
      roles: m.roles,
      joined_at: m.joined_at,
      deaf: false,
      mute: false,
      flags: 0,
      pending: false,
    };
  }
  function join(
    username: string,
    roleIds: string[],
    options: { silent?: boolean; nick?: string; joined_at?: string } = {},
  ) {
    const value = {
      id: id(),
      username,
      roles: [...roleIds],
      nick: options.nick,
      joined_at: options.joined_at ?? new Date(Date.now() - 180 * 86400000).toISOString(),
    };
    members.set(value.id, value);
    if (!options.silent) dispatch('GUILD_MEMBER_ADD', { guild_id: ids.guild, ...member(value) });
    return value.id;
  }
  function update(memberId: string, roles: string[], silent = false) {
    const value = members.get(memberId);
    if (!value) throw Error('Missing fixture member');
    value.roles = [...roles];
    if (!silent) dispatch('GUILD_MEMBER_UPDATE', { guild_id: ids.guild, ...member(value) });
  }
  const bot = {
    id: ids.bot,
    username: 'crew-bot',
    roles: [],
    bot: true,
    joined_at: new Date(0).toISOString(),
  };
  members.set(bot.id, bot);
  const guild = () => ({
    id: ids.guild,
    name: 'Synthetic Crew',
    owner_id: ids.captain,
    roles,
    channels: [],
    emojis: [],
    features: [],
    unavailable: false,
    joined_at: bot.joined_at,
    large: true,
    member_count: members.size,
    members: [member(bot)],
    voice_states: [],
    presences: [],
    threads: [],
  });
  let gateway = '';
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://127.0.0.1');
    const path = url.pathname.replace(/^\/api(\/v\d+)?/, '');
    const json = (body: unknown, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.headers.authorization !== 'Bot ' + token)
      return json({ message: 'Unauthorized', code: 0 }, 401);
    const body = async () => {
      const chunks: Buffer[] = [];
      for await (const part of req) chunks.push(part);
      return JSON.parse(Buffer.concat(chunks).toString()) as {
        recipient_id: string;
        content: string;
      };
    };
    if (path === '/gateway/bot')
      return json({
        url: gateway,
        shards: 1,
        session_start_limit: { total: 1000, remaining: 999, reset_after: 0, max_concurrency: 1 },
      });
    if (path === '/users/@me') return json(user(bot));
    if (path === '/users/@me/guilds')
      return json([{ id: ids.guild, name: guild().name, features: [], permissions: '0' }]);
    if (path === '/applications/@me' || path === '/oauth2/applications/@me')
      return json({ id: ids.bot, name: bot.username, flags: 0 });
    if (path.endsWith('/commands') && req.method === 'PUT') return json([]);
    if (path === '/users/@me/channels' && req.method === 'POST') {
      const to = members.get((await body()).recipient_id);
      if (!to) return json({ message: 'Unknown user', code: 10013 }, 404);
      const channel = id();
      channels.set(channel, to.id);
      return json({ id: channel, type: 1, last_message_id: null, recipients: [user(to)] });
    }
    const message = /^\/channels\/(\d+)\/messages$/.exec(path);
    if (message && req.method === 'POST') {
      const recipient = channels.get(message[1]!);
      if (!recipient) return json({ message: 'Unknown channel', code: 10003 }, 404);
      const { content } = await body();
      const outcome = refused.has(recipient)
        ? 'refused'
        : faults.dropMessageResponse
          ? 'lost-response'
          : 'accepted';
      messages.push({ recipient, content, outcome });
      if (outcome === 'refused')
        return json({ message: 'Cannot send messages to this user', code: 50007 }, 403);
      if (outcome === 'lost-response') {
        faults.dropMessageResponse = false;
        req.socket.destroy();
        return;
      }
      return json({
        id: id(),
        channel_id: message[1],
        content,
        author: user(bot),
        timestamp: new Date().toISOString(),
        edited_timestamp: null,
        tts: false,
        mention_everyone: false,
        mentions: [],
        mention_roles: [],
        embeds: [],
        attachments: [],
        type: 0,
        flags: 0,
      });
    }
    const prefix = '/guilds/' + ids.guild;
    if (path === prefix) return json({ ...guild(), approximate_member_count: members.size });
    if (path === prefix + '/channels') return json([]);
    if (path === prefix + '/roles')
      return json(
        roles.map((role) =>
          role.id === faults.administratorRole ? { ...role, permissions: '8' } : role,
        ),
      );
    const limit = Number(url.searchParams.get('limit') ?? 1);
    if (path === prefix + '/members/search') {
      const query = url.searchParams.get('query')!.toLowerCase();
      return json(
        [...members.values()]
          .filter((m) => [m.username, m.nick].some((s) => s?.toLowerCase().startsWith(query)))
          .slice(0, limit)
          .map(member),
      );
    }
    if (path === prefix + '/members') {
      traffic.lists++;
      if (faults.failedRoster) return json({ message: 'Missing access', code: 50001 }, 403);
      const after = BigInt(url.searchParams.get('after') ?? 0);
      const roster = [...members.values()].filter((m) => BigInt(m.id) > after);
      if (faults.incompleteRoster) roster.pop();
      return json(roster.slice(0, limit).map(member));
    }
    if (path.startsWith(prefix + '/members/') || path.startsWith('/users/')) {
      traffic.lookups++;
      const target = members.get(path.split('/').at(-1)!);
      if (!target) return json({ message: 'Unknown Member', code: 10007 }, 404);
      if (faults.unverifiable.has(target.id))
        return json({ message: 'Missing access', code: 50001 }, 403);
      return json(path.startsWith('/users/') ? user(target) : member(target));
    }
    traffic.unhandled.push(req.method + ' ' + path);
    return json({ message: 'Unexpected fixture route', code: 0 }, 404);
  });

  const sockets = new WebSocketServer({ server, path: '/gateway' });
  sockets.on('connection', (socket) => {
    socket.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 41250 }, t: null, s: null }));
    socket.on('close', () => clients.delete(socket));
    socket.on('message', (raw) => {
      const { op, d } = JSON.parse(raw.toString());
      if (op === 1) return socket.send(JSON.stringify({ op: 11 }));
      if (op === 6) return socket.send(JSON.stringify({ op: 9, d: false })); // require a fresh identify
      if (op === 2 && d.token === token) {
        clients.add(socket);
        traffic.connections++;
        dispatch('READY', {
          v: 10,
          user: user(bot),
          guilds: [{ id: ids.guild, unavailable: true }],
          session_id: id(),
          resume_gateway_url: gateway,
          shard: [0, 1],
          application: { id: ids.bot, flags: 0 },
        });
        dispatch('GUILD_CREATE', guild());
      }
      if (op === 8) {
        traffic.lists++;
        if (faults.failedRoster) return;
        const page = [...members.values()];
        if (faults.incompleteRoster) page.pop();
        dispatch('GUILD_MEMBERS_CHUNK', {
          guild_id: ids.guild,
          members: page.map(member),
          chunk_index: 0,
          chunk_count: 1,
          nonce: d.nonce,
          not_found: [],
        });
      }
    });
  });
  await new Promise<void>((resolve, reject) =>
    server.on('error', reject).listen(0, '127.0.0.1', resolve),
  );
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Expected a loopback port');
  const base = '127.0.0.1:' + address.port;
  gateway = 'ws://' + base + '/gateway';

  // discord.js loads the CJS build of REST. Override its transport parameters for
  // this isolated test process before constructing the bot. Discovery uses fetch.
  const require = createRequire(import.meta.url);
  const { getGlobalDispatcher, setGlobalDispatcher, MockAgent } = require('undici');
  const oldDispatcher = getGlobalDispatcher();
  const guarded = new MockAgent();
  guarded.disableNetConnect();
  guarded.enableNetConnect(/^127\.0\.0\.1:\d+$/);
  setGlobalDispatcher(guarded);
  const rest = require('@discordjs/rest').DefaultRestOptions;
  const oldApi = rest.api;
  const realFetch = globalThis.fetch;
  rest.api = 'http://' + base + '/api';
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith('https://discord.com/api/'))
      return realFetch(url.replace('https://discord.com/api/', rest.api + '/'), init);
    if (new URL(url).hostname !== '127.0.0.1') {
      traffic.external++;
      throw Error('External request refused by synthetic guild');
    }
    return realFetch(input, init);
  };
  return {
    ids,
    token,
    members,
    traffic,
    messages,
    refused,
    faults,
    join,
    update,
    disconnect() {
      for (const socket of clients) socket.close(4000, 'Synthetic disconnect');
    },
    async close() {
      rest.api = oldApi;
      globalThis.fetch = realFetch;
      setGlobalDispatcher(oldDispatcher);
      await guarded.close();
      for (const socket of sockets.clients) socket.terminate();
      sockets.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (traffic.external || traffic.unhandled.length)
        throw Error('Unexpected guild traffic: ' + traffic.unhandled.join(', '));
    },
  };
}
