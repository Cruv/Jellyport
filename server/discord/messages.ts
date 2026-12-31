/**
 * The two private messages (decision G). They are for members, not for the owner, so their words
 * live here and not in the interface.
 */
import type { Login } from '../contracts.js';
import {
  DEFAULT_CREDENTIAL_MESSAGE_TEMPLATE,
  renderCredentialMessage,
} from '../credential-message.js';
import { discordCredentialContent } from '../credentials.js';
import type { PlainText } from '../http/answers.js';
import { DiscordFailure } from './failures.js';

const NO_ADDRESS = 'no address is set yet. Ask the person who runs this server for it.';

/** The public address as it goes into a message, or the words that say there is none. */
function address(public_url: PlainText | null): string {
  if (!public_url) return NO_ADDRESS;
  const url = URL.canParse(public_url) ? new URL(public_url) : null;
  if (
    !url ||
    !/^https?:\/\//i.test(public_url) ||
    url.username ||
    url.password ||
    public_url.length > 1000 ||
    /[\s<>\p{C}]/u.test(public_url)
  )
    throw new DiscordFailure('unexpected');
  return public_url;
}

/** Throws a `DiscordFailure` without the text if the message cannot be written safely. */
function write(compose: () => string): string {
  try {
    return discordCredentialContent(compose());
  } catch {
    throw new DiscordFailure('unexpected');
  }
}

export const loginMessage = (login: Login, public_url: PlainText | null) =>
  write(() =>
    renderCredentialMessage(DEFAULT_CREDENTIAL_MESSAGE_TEMPLATE, {
      username: login.name,
      password: login.password,
      server_url: address(public_url),
    }),
  );

export const embyOffMessage = (name: PlainText, public_url: PlainText | null) =>
  write(() => {
    if (!name || /\p{C}/u.test(name)) throw new DiscordFailure('unexpected');
    return (
      `Your Emby access is now off. Sign in to Jellyfin as ${name}.\n\n` +
      `Server: ${address(public_url)}`
    );
  });
