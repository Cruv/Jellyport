import { DiscordAPIError, HTTPError, RateLimitError, RESTJSONErrorCodes } from 'discord.js';
import type { SharedCode } from '../http/codes.js';
import { refuse } from '../refuse.js';

/** Why Discord could not be read. */
export type FailureCode = Extract<
  SharedCode,
  'not_connected' | 'discord_offline' | 'discord_refused' | 'unexpected'
>;

/**
 * A failed read, as a code and nothing else. An error of the Discord library holds the address, the
 * token's request and the text of a message, so it is never kept, not even as a `cause`.
 */
export class DiscordFailure extends Error {
  constructor(readonly code: FailureCode) {
    super(code);
    this.name = 'DiscordFailure';
  }
}

/**
 * The list does not hold as many members as Discord counted. Seen again and again, it means that
 * the count is wrong: it goes up and down with events, and an event can be lost.
 */
export class CountMisfit extends DiscordFailure {
  constructor() {
    super('discord_offline');
  }
}

/** `refuse` takes one code at a time, so that facts cannot be those of another code. */
export function refusalOf(code: FailureCode) {
  switch (code) {
    case 'not_connected':
      return refuse('not_connected', { service: 'discord' });
    case 'discord_offline':
      return refuse('discord_offline');
    case 'discord_refused':
      return refuse('discord_refused');
    case 'unexpected':
      return refuse('unexpected');
  }
}

/** The code of a read that failed. An answer nobody planned for is `unexpected`. */
export function failureCode(error: unknown): FailureCode {
  if (error instanceof DiscordFailure) return error.code;
  if (error instanceof RateLimitError || error instanceof HTTPError) return 'discord_offline';
  if (error instanceof DiscordAPIError) {
    // An unknown server is one that the bot is not in, or not any more.
    const refused =
      error.status === 401 ||
      error.status === 403 ||
      error.code === RESTJSONErrorCodes.UnknownGuild;
    return refused ? 'discord_refused' : 'unexpected';
  }
  // An answer that is not JSON. Everything else that is thrown here is the network or a time limit.
  return error instanceof SyntaxError ? 'unexpected' : 'discord_offline';
}

/** Only this answer says that somebody is not in the server. A deleted user has another code. */
export const isUnknownMember = (error: unknown) =>
  error instanceof DiscordAPIError && error.code === RESTJSONErrorCodes.UnknownMember;

/** The two answers that mean "cannot message this user". */
export const isMessageRefused = (error: unknown) =>
  error instanceof DiscordAPIError &&
  (error.code === RESTJSONErrorCodes.CannotSendMessagesToThisUser ||
    error.code === RESTJSONErrorCodes.CannotSendMessagesToThisUserDueToHavingNoMutualGuilds);
