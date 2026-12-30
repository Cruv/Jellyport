/**
 * Failure answers (decision E of docs/rewrite/design/04-architecture.md): always `{ code, facts }`,
 * never a sentence, an internal message, a stack or an address. The log gets the code and the
 * module, never the text of an error, because the text can hold a name.
 */
import { STATUS_CODES } from 'node:http';
import type { Socket } from 'node:net';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Result } from '../contracts.js';
import { JellyfinAuthError } from '../jellyfin-auth.js';
import { refuse } from '../refuse.js';
import type { Refusal } from './answers.js';
import type { RouteCode } from './codes.js';

/** Thrown by a hook or a route to end the request with this refusal. */
export class Refused extends Error {
  constructor(readonly refusal: Refusal<RouteCode>) {
    super(refusal.code);
    this.name = 'Refused';
  }
}

/** The value of a result, or the end of the request. */
export function valueOrRefuse<T>(result: Result<T, RouteCode>): T {
  if (!result.ok) throw new Refused(result.refusal);
  return result.value;
}

/**
 * The HTTP status of each code. DECISION: the design fixes only 409 for `changed`, 401 without a
 * sign-in and 403 without a request token. 502: a service outside did not do its part. 409: the
 * present state forbids it. 503: it is possible again once something has finished.
 */
const STATUS: Readonly<Record<RouteCode, number>> = {
  signed_out: 401,
  wrong_login: 401,
  not_admin: 403,
  too_many_tries: 429,
  bad_request: 400,
  not_found: 404,
  busy: 409,
  different_request: 409,
  setup_needed: 403,
  setup_local_only: 403,
  cross_site: 403,
  host_not_allowed: 403,
  newcomer: 409,
  still_connected: 409,
  no_baseline: 409,
  demo: 403,
  changed: 409,
  not_connected: 409,
  media_offline: 502,
  media_refused: 502,
  media_busy: 503,
  wrong_server: 409,
  discord_offline: 502,
  discord_refused: 502,
  role_missing: 409,
  not_a_member: 409,
  protected_account: 409,
  no_template: 409,
  template_unusable: 409,
  name_taken: 409,
  name_is_member: 409,
  name_not_valid: 400,
  account_missing: 409,
  not_set_up: 409,
  not_allowed_on: 409,
  not_linked: 409,
  jellyfin_not_ready: 409,
  history_not_ready: 409,
  items_not_ready: 409,
  marks_not_safe: 409,
  matching_open: 409,
  observe_only: 403,
  unexpected: 500,
};

export function sendRefusal(reply: FastifyReply, refusal: Refusal<RouteCode>): FastifyReply {
  if (refusal.code === 'too_many_tries')
    reply.header('Retry-After', String(refusal.facts.retry_after_seconds));
  return reply.code(STATUS[refusal.code]).send(refusal);
}

/** The 4xx status that Fastify or the static file plugin gave an error of its own, or null. */
function requestFault(error: unknown): number | null {
  if (!(error instanceof Error)) return null;
  const { code, statusCode, expose } = error as Error & {
    code?: unknown;
    statusCode?: unknown;
    expose?: unknown;
  };
  // The media clients also put a status on their errors. Theirs is not the fault of the request.
  if (!(typeof code === 'string' && code.startsWith('FST_')) && expose !== true) return null;
  return typeof statusCode === 'number' && statusCode >= 400 && statusCode < 500
    ? statusCode
    : null;
}

/**
 * The visitor broke off before the whole request was here. The state of the request is asked too,
 * because a connection to an outside server ends with the same code, and that is our failure.
 */
function brokenOff(error: unknown, { raw }: FastifyRequest): boolean {
  return (
    error instanceof Error &&
    (error as NodeJS.ErrnoException).code === 'ECONNRESET' &&
    raw.destroyed &&
    !raw.complete
  );
}

/** The first module of ours in the stack. The message, which stands before the frames, is cut off. */
function moduleOf(error: unknown): string {
  if (!(error instanceof Error) || typeof error.stack !== 'string') return 'unknown';
  const message = error.stack.indexOf(error.message);
  const frames = error.stack.slice(message < 0 ? 0 : message + error.message.length);
  return /^\s+at .*[\\/]server[\\/]([\w\\/-]+)\.[jt]s:\d+/m.exec(frames)?.[1] ?? 'unknown';
}

/** Any error that ends a request. `log` gets one line, `unexpected people/links`. */
export function sendFailure(
  reply: FastifyReply,
  error: unknown,
  log: (line: string) => void,
): FastifyReply {
  if (error instanceof Refused) return sendRefusal(reply, error.refusal);
  // Nobody is there to read this answer.
  if (brokenOff(error, reply.request)) return sendRefusal(reply, refuse('bad_request'));
  const status = requestFault(error);
  if (status === 404) return sendRefusal(reply, refuse('not_found'));
  if (status !== null) return reply.code(status).send(refuse('bad_request'));
  log(`unexpected ${moduleOf(error)}`);
  return sendRefusal(reply, refuse('unexpected'));
}

/**
 * What a failure of the sign-in client means here. `known` says what a rejection means to the
 * caller; everything else is another server or an outage. An error of any other kind goes on.
 */
export function jellyfinRefusal<R extends Refusal<RouteCode>>(
  error: unknown,
  known: Readonly<Partial<Record<number, R>>>,
): R | Refusal<'wrong_server'> | Refusal<'media_offline'> {
  if (!(error instanceof JellyfinAuthError)) throw error;
  const rejected = known[error.statusCode];
  if (rejected) return rejected;
  return error.wrongServer
    ? refuse('wrong_server', { server: 'jellyfin' })
    : refuse('media_offline', { server: 'jellyfin' });
}

// WebKit injects "text-overflow:inherit" on native selects. Allow just that declaration.
const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; style-src-attr 'unsafe-hashes' 'sha256-3oFxofzq3N//6J8H86e9ul4WT2OkJrtonB66gn/TLJw='; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

/** On every answer, refusals and files included. */
export const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': CSP,
} as const;

/**
 * For the server options, `Fastify({ ...FAILURE_OPTIONS, ... })` (task 3.2). Fastify answers an
 * address or a request that it cannot read before any hook runs. Its own answer has no headers of
 * ours and repeats the address.
 */
export const FAILURE_OPTIONS = {
  frameworkErrors: (_error: unknown, _request: unknown, reply: FastifyReply): void => {
    void reply.headers(SECURITY_HEADERS).code(400).send(refuse('bad_request'));
  },
  clientErrorHandler: (error: NodeJS.ErrnoException, socket: Socket): void => {
    if (error.code === 'ECONNRESET' || socket.destroyed) return;
    const status =
      error.code === 'ERR_HTTP_REQUEST_TIMEOUT'
        ? 408
        : error.code === 'HPE_HEADER_OVERFLOW'
          ? 431
          : 400;
    const body = JSON.stringify(refuse('bad_request'));
    const headers = {
      ...SECURITY_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      Connection: 'close',
    };
    if (socket.writable)
      socket.write(
        `HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\n${Object.entries(headers)
          .map(([name, value]) => `${name}: ${value}\r\n`)
          .join('')}\r\n${body}`,
      );
    socket.destroy(error);
  },
};
