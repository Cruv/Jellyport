import {
  Client,
  DiscordAPIError,
  Events,
  GatewayCloseCodes,
  GatewayDispatchEvents,
  GatewayIntentBits,
  RequestMethod,
  Routes,
  SimpleShardingStrategy,
  type Guild,
} from 'discord.js';
import type { DiscordId, Secret } from '../http/answers.js';
import { abortable } from '../media.js';
import { DiscordFailure, failureCode, type FailureCode } from './failures.js';
import { isDiscordId } from './ids.js';

/** How long one request may take. A later answer is ignored. */
const REQUEST_MS = 20_000;
const CONNECT_MS = 30_000;
/** The library's `destroy` never returns between the sign-in and READY, so it has a limit. */
const CLOSE_MS = 5_000;

export interface LinkOptions {
  readonly token: Secret;
  readonly server_id: DiscordId;
  /** False in an observe-only start: then the command list is not touched. */
  readonly clear_command: boolean;
  /** A member event, or the connection is there (again). It carries no evidence. */
  readonly changed: () => void;
}

interface Request {
  readonly query?: Record<string, string>;
  readonly body?: unknown;
  /** A limit for several requests together. */
  readonly deadline?: AbortSignal;
}

/**
 * One connection: one token and one Discord server. It is never pointed at another; a changed
 * setting closes it and makes a new one, so whatever still waits on this one ends without a result.
 */
export class DiscordLink {
  readonly server_id: DiscordId;
  private readonly client: Client;
  private readonly gone = new AbortController();
  private strategy: SimpleShardingStrategy | null = null;
  /** Why it cannot be used now. Null while it can. */
  private problem: FailureCode | null = 'discord_offline';
  private clearing: Promise<void> = Promise.resolve();
  private closing: Promise<void> | null = null;

  constructor(private readonly options: LinkOptions) {
    this.server_id = options.server_id;
    this.client = new Client({
      intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers],
      rest: {
        timeout: REQUEST_MS,
        // The library would send a request again after a lost answer, a private message included.
        retries: 0,
        // Reading waits for the rate limit. A message does not wait: it is not sent, and says so.
        rejectOnRateLimit: ({ method }) => method.toUpperCase() === RequestMethod.Post,
      },
      ws: {
        buildStrategy: (manager) => {
          // The library waits half a second before it connects again, and `destroy` does not end
          // that wait. A connection that was closed must not come back, so it waits for ever here.
          const session = manager.options.retrieveSessionInfo;
          manager.options.retrieveSessionInfo = (id) =>
            this.gone.signal.aborted ? new Promise(() => {}) : session(id);
          return (this.strategy = new SimpleShardingStrategy(manager));
        },
      },
    });
    this.listen();
  }

  /** Closed for good. The library does not try again, so only a new connection can help. */
  get closed() {
    return this.closing !== null;
  }

  private listen() {
    const { client } = this;
    // Without a listener the library's errors would end the process. Their text can hold a token.
    client.on(Events.Error, () => {});
    const up = () => {
      this.problem = null;
      this.clearing = this.clearCommand();
      this.options.changed();
    };
    client.on(Events.ShardReady, up);
    client.on(Events.ShardResume, up);
    client.on(Events.ShardReconnecting, () => {
      this.problem = 'discord_offline';
    });
    // Discord ended the connection for a reason that trying again does not change.
    client.on(Events.ShardDisconnect, ({ code }) => {
      const refused =
        code === GatewayCloseCodes.AuthenticationFailed ||
        code === GatewayCloseCodes.DisallowedIntents;
      void this.close(refused ? 'discord_refused' : 'unexpected');
    });
    // The library reports a changed member only if it knew that member before, so the raw events
    // are used. What they say is not used: they are only a reason to read.
    client.on(Events.Raw, (packet: { t?: unknown; d?: Record<string, unknown> }) => {
      if (this.problem !== null) return;
      if (packet.t === GatewayDispatchEvents.GuildCreate) {
        if (packet.d?.id === this.server_id) this.options.changed();
        return;
      }
      if (
        (packet.t !== GatewayDispatchEvents.GuildMemberAdd &&
          packet.t !== GatewayDispatchEvents.GuildMemberUpdate &&
          packet.t !== GatewayDispatchEvents.GuildMemberRemove) ||
        packet.d?.guild_id !== this.server_id
      )
        return;
      const user = packet.d.user as { id?: unknown; bot?: unknown } | undefined;
      if (isDiscordId(user?.id) && !user.bot) this.options.changed();
    });
  }

  /** Resolves when members can be read. Otherwise it closes and throws a `DiscordFailure`. */
  async open(): Promise<void> {
    const limit = AbortSignal.any([this.gone.signal, AbortSignal.timeout(CONNECT_MS)]);
    try {
      limit.throwIfAborted();
      await abortable(
        new Promise<void>((resolve, reject) => {
          this.client.once(Events.ShardReady, () => resolve());
          this.client.login(this.options.token).catch(reject);
        }),
        limit,
      );
      await this.clearing;
    } catch (error) {
      // The library has its own error for a token that Discord does not know.
      const invalid = (error as { code?: unknown } | null)?.code === 'TokenInvalid';
      const code = invalid ? 'discord_refused' : failureCode(error);
      await this.close(code);
      throw new DiscordFailure(code);
    }
  }

  /** The old app's command would show in Discord and fail (decision G). */
  private async clearCommand(): Promise<void> {
    const application = this.client.application?.id;
    if (!this.options.clear_command || !application) return;
    try {
      await this.request(
        RequestMethod.Put,
        Routes.applicationGuildCommands(application, this.server_id),
        { body: [] },
      );
    } catch {
      // DECISION: reading members does not depend on this, so a failure does not fail the
      // connection. The next connection tries again.
    }
  }

  /** Throws unless the connection is up and Discord offers the chosen server. */
  guild(): Guild {
    if (this.problem !== null) throw new DiscordFailure(this.problem);
    const guild = this.client.guilds.cache.get(this.server_id);
    // The bot is not in this server.
    if (!guild) throw new DiscordFailure('discord_refused');
    if (!guild.available) throw new DiscordFailure('discord_offline');
    return guild;
  }

  /** One request, sent once. Throws what the library throws; only a code of it may be kept. */
  async request(
    method: RequestMethod,
    route: `/${string}`,
    { query, body, deadline }: Request = {},
  ): Promise<unknown> {
    if (this.problem !== null) throw new DiscordFailure(this.problem);
    const limits = [this.gone.signal, AbortSignal.timeout(REQUEST_MS)];
    const signal = AbortSignal.any(deadline ? [...limits, deadline] : limits);
    signal.throwIfAborted();
    try {
      return await abortable(
        this.client.rest.request({
          method,
          fullRoute: route,
          signal,
          body,
          ...(query ? { query: new URLSearchParams(query) } : {}),
        }),
        signal,
      );
    } catch (error) {
      // The library forgets a refused token, so nothing more can be asked with this connection.
      if (error instanceof DiscordAPIError && error.status === 401)
        void this.close('discord_refused');
      throw error;
    }
  }

  /** Ends the connection and everything that waits on it. */
  close(code: FailureCode): Promise<void> {
    this.closing ??= this.end(code);
    return this.closing;
  }

  private async end(code: FailureCode): Promise<void> {
    this.problem = code;
    this.gone.abort(new DiscordFailure(code));
    this.client.removeAllListeners();
    this.client.on(Events.Error, () => {});
    const shards = [
      ...((this.strategy as unknown as { shards?: Map<number, Shard> } | null)?.shards?.values() ??
        []),
    ];
    try {
      await abortable(this.client.destroy(), AbortSignal.timeout(CLOSE_MS));
    } catch {
      // The sockets are dropped below in any case.
    }
    // `destroy` leaves a socket that was still being opened, and one whose other end is silent.
    for (const { connection } of shards) {
      connection?.on('error', () => {});
      connection?.terminate();
    }
  }
}

/** What the library keeps to itself of one of its connections. */
interface Shard {
  readonly connection: {
    on(event: 'error', listener: () => void): unknown;
    terminate(): void;
  } | null;
}
