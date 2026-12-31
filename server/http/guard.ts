/**
 * The web guard (safeguard 1 of docs/rewrite/design/04-architecture.md): every request passes
 * through it before a route sees it. Everything needs a signed-in administrator except the short
 * list `OPEN_ROUTES`. Authorization goes by the matched route, so an encoded spelling of a path
 * gets the same check.
 */
import cookie from '@fastify/cookie';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { SessionStillGood, StartFailure } from '../contracts.js';
import { refuse } from '../refuse.js';
import { hostPolicy, localSetupHost, privateAddress, sameOrigin } from '../security.js';
import type { Route } from './answers.js';
import { Refused, SECURITY_HEADERS, sendFailure, sendRefusal, valueOrRefuse } from './errors.js';
import { remoteAddress, Sessions, type Session, type SessionOptions } from './session.js';
import { Setup, type SetupOptions } from './setup.js';

/**
 * Pages and files that anybody may have, from any site. `/*` is the static files plugin with its
 * one wildcard route; with a route for each file they would all need a sign-in.
 */
const OPEN_PAGES = ['GET /', 'GET /*', 'GET /health'] as const;
/** Routes that have to answer before the sign-in. A change still needs the request token. */
const OPEN_API = [
  'GET /api/session',
  'POST /api/login',
  'POST /api/logout',
  'GET /api/setup',
  'POST /api/setup/connect',
  'POST /api/setup/complete',
] as const satisfies readonly Route[];

/** Every route that needs no sign-in, exactly. */
export const OPEN_ROUTES: readonly string[] = [...OPEN_PAGES, ...OPEN_API];

export interface GuardOptions extends SessionOptions, SetupOptions {
  /** Host names besides local ones, from `allowedHostNames` or the options of `createApp`. */
  readonly allowed_hosts: readonly string[];
  /** Gets one line for each unexpected error, a code and a module. Nothing else is logged. */
  readonly log?: (line: string) => void;
}

export interface Guard {
  /**
   * For a route that waits on an outside server. It awaits the result directly before it commits
   * and saves nothing unless that is ok: `valueOrRefuse(await guard.stillGood(request)())`.
   */
  stillGood(request: FastifyRequest): SessionStillGood;
}

/** `JELLYPORT_ALLOWED_HOSTS`, a list with commas. */
export function allowedHostNames(value: string | undefined): readonly string[] {
  return (value ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
}

class HostsInvalid extends Error implements StartFailure {
  readonly code = 'allowed_hosts_invalid';
}

/** Which host names may be asked for. Names that are no host names stop the start. */
export function hostCheck(names: readonly string[]): (authority: string) => boolean {
  try {
    return hostPolicy([...names]);
  } catch {
    throw new HostsInvalid('allowed_hosts_invalid');
  }
}

/** Stops waiting for Jellyfin when this browser has gone. */
async function whileConnected<T>(
  reply: FastifyReply,
  wait: (stop: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const close = () => {
    if (!reply.raw.writableFinished) controller.abort();
  };
  reply.raw.once('close', close);
  try {
    return await wait(controller.signal);
  } finally {
    reply.raw.off('close', close);
  }
}

/**
 * Puts the guard, the failure answers, and the session and setup routes on `app`. It must be
 * awaited before any other plugin or route is added. A plugin that is there already keeps Fastify's own
 * failure answers, which hold a message.
 */
export async function installGuard(app: FastifyInstance, options: GuardOptions): Promise<Guard> {
  const allowedHost = hostCheck(options.allowed_hosts);
  const log = options.log ?? ((line: string) => console.error(line));
  const sessions = new Sessions(options);
  /** What is still to be asked once the body is there: a session, or null for an open API route. */
  const unasked = new WeakMap<FastifyRequest, Session | null>();
  const authorized = new WeakMap<FastifyRequest, Session>();
  const refuseSetupFromOutside = (request: FastifyRequest) => {
    const local =
      privateAddress(remoteAddress(request)) && localSetupHost(request.headers.host ?? '');
    if (sessions.pending() && !local) throw new Refused(refuse('setup_local_only'));
  };

  app.setErrorHandler((error, _request, reply) => sendFailure(reply, error, log));
  app.setNotFoundHandler((_request, reply) => sendRefusal(reply, refuse('not_found')));
  app.addHook('onRequest', async (_request, reply) => {
    reply.headers(SECURITY_HEADERS);
  });
  // Once more at the end: the static files plugin and any route could have changed them.
  app.addHook('onSend', async (_request, reply) => {
    reply.headers(SECURITY_HEADERS);
  });
  await app.register(cookie);

  app.addHook('onRequest', async (request, reply) => {
    const host = request.headers.host ?? '';
    if (!allowedHost(host)) throw new Refused(refuse('host_not_allowed'));
    const change = request.method !== 'GET' && request.method !== 'HEAD';
    // The matched route, never the address as it was written. No route at all is not open either.
    const route = `${change ? request.method : 'GET'} ${request.routeOptions.url ?? ''}`;
    const is = (list: readonly string[]) => list.includes(route);
    if (is(OPEN_PAGES)) return;

    const { origin } = request.headers;
    if (
      (origin !== undefined && !sameOrigin(host, origin)) ||
      request.headers['sec-fetch-site'] === 'cross-site'
    )
      throw new Refused(refuse('cross_site'));

    if (is(OPEN_API)) {
      refuseSetupFromOutside(request);
      if (change) sessions.requireToken(request, sessions.current(request));
      unasked.set(request, null);
      return;
    }

    const session = sessions.current(request);
    if (!session?.signed_in) throw new Refused(refuse('signed_out'));
    if (change) sessions.requireToken(request, session);
    unasked.set(request, session);
  });

  // A browser can hold back the end of a body for a long time, so what can change meanwhile is asked
  // here: the body is complete, and the route is next.
  app.addHook('preValidation', async (request, reply) => {
    const session = unasked.get(request);
    if (session === undefined) return;
    if (session === null) return refuseSetupFromOutside(request);
    valueOrRefuse(await whileConnected(reply, (stop) => sessions.check(session, stop)));
    authorized.set(request, session);
  });

  sessions.register(app);
  new Setup(sessions, options).register(app);

  return {
    stillGood: (request) => async () => {
      const session = authorized.get(request);
      if (!session) return { ok: false, refusal: refuse('signed_out') };
      return sessions.check(session);
    },
  };
}
