/**
 * Who is signed in (decision E, "Sign-in and checks", of docs/rewrite/design/04-architecture.md):
 * the sessions, their two cookies and limits, the question to Jellyfin whether somebody is still an
 * administrator, and the routes `session`, `login` and `logout`. Sessions are in memory only and
 * end with the process. The password goes to Jellyfin once and is not kept.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type {} from '@fastify/cookie';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Records, Result } from '../contracts.js';
import type { JellyfinAuthentication, JellyfinIdentity } from '../jellyfin-auth.js';
import { refuse } from '../refuse.js';
import { WindowLimiter } from '../security.js';
import type { PlainText, Secret, ServerId, SessionAnswer } from './answers.js';
import { jellyfinRefusal, Refused, valueOrRefuse } from './errors.js';
import { fields, secret, text } from './input.js';

const COOKIE = 'jellyport_session';
const SETUP_COOKIE = 'jellyport_setup_session';
const SIGNED_IN_SECONDS = 8 * 60 * 60;
const ANONYMOUS_SECONDS = 30 * 60;
const CHECK_MS = 7_500;

/** A Jellyfin that answered during first setup and is not saved yet. */
export interface SetupConnection {
  readonly url: PlainText;
  readonly key: Secret;
  readonly key_name: PlainText;
  readonly server_id: ServerId<'jellyfin'>;
}

export interface Session {
  readonly id: string;
  readonly address: string;
  readonly signed_in: boolean;
  /** Its cookie is sent without HTTPS and only to `/api`. It can never be signed in. */
  readonly setup_only: boolean;
  readonly token: PlainText;
  readonly expires: number;
  /** Null for a visitor, and in demo mode. */
  identity: JellyfinIdentity | null;
  readonly connection: SetupConnection | null;
}

/** Jellyfin as the sign-in: paired, or what is known before that. */
export type Pairing =
  | { readonly paired: true; readonly url: PlainText; readonly server_id: ServerId<'jellyfin'> }
  | {
      readonly paired: false;
      readonly url: PlainText | null;
      readonly server_id: ServerId<'jellyfin'> | null;
    };

/**
 * DECISION: a sign-in that is `configured` without an address or a server ID can let nobody in, so
 * it counts as not paired and first setup is open again.
 */
export function pairing(records: Pick<Records, 'setting'>): Pairing {
  const { url, server_id } = records.setting('jellyfin');
  return records.setting('signin').state === 'configured' && url !== null && server_id !== null
    ? { paired: true, url, server_id }
    : { paired: false, url, server_id };
}

export interface SessionOptions {
  readonly records: Pick<Records, 'setting' | 'change'>;
  readonly auth_client: JellyfinAuthentication;
  readonly secure_cookie: boolean;
  /** The password of `admin` in demo mode; null outside it. */
  readonly demo_password: string | null;
  /** The commit this build was made from, if it says one. Told to somebody signed in only. */
  readonly build_revision?: string | null;
}

export type SessionCheck = Result<
  void,
  'signed_out' | 'not_admin' | 'media_offline' | 'wrong_server'
>;

/** The address of the connection itself. A forwarded address is never believed. */
export function remoteAddress(request: FastifyRequest): string {
  return request.raw.socket.remoteAddress ?? '';
}

function same(left: string, right: string): boolean {
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(left), digest(right));
}

export class Sessions {
  readonly demo: boolean;
  private readonly anonymous = new Map<string, Session>();
  private readonly signed_in = new Map<string, Session>();
  private readonly attempts = new WindowLimiter(10);
  private readonly allocations = new WindowLimiter(60);

  constructor(private readonly options: SessionOptions) {
    this.demo = options.demo_password !== null;
  }

  pairing(): Pairing {
    return pairing(this.options.records);
  }

  /** First setup is still to be done. Never in demo mode. */
  pending(): boolean {
    return !this.demo && !this.pairing().paired;
  }

  current(request: FastifyRequest): Session | null {
    return this.sent(request)[0] ?? null;
  }

  /** The sessions whose own cookie the request carries. */
  private sent(request: FastifyRequest): Session[] {
    return [COOKIE, SETUP_COOKIE].flatMap((name) => {
      const id = request.cookies[name];
      const session = id ? (this.signed_in.get(id) ?? this.anonymous.get(id)) : undefined;
      // An ID of one cookie is worth nothing in the other.
      if (!session || (session.setup_only ? SETUP_COOKIE : COOKIE) !== name) return [];
      if (!this.alive(session) || (session.setup_only && !this.pending())) {
        void this.end(session);
        return [];
      }
      return [session];
    });
  }

  alive(session: Session): boolean {
    const kept = session.signed_in ? this.signed_in : this.anonymous;
    return kept.get(session.id) === session && session.expires > Date.now();
  }

  /** Ends a session here at once, then at Jellyfin. Does nothing for one that has ended. */
  async end(session: Session): Promise<void> {
    const kept = session.signed_in ? this.signed_in : this.anonymous;
    if (kept.get(session.id) !== session) return;
    kept.delete(session.id);
    if (session.identity) await this.signOut(session.identity);
  }

  private async signOut(identity: JellyfinIdentity): Promise<void> {
    try {
      const now = this.pairing();
      // After a reset nobody knows who answers at the saved address. The token goes only to the
      // server that made it.
      if (now.paired && now.server_id === identity.serverId)
        await this.options.auth_client.signOut(now.url, identity.accessToken);
    } catch {
      // A Jellyfin that does not answer must not keep anybody signed in here.
    }
  }

  view(session: Session): SessionAnswer {
    const first_start = this.options.records.setting('first_start');
    return {
      signed_in: session.signed_in,
      token: session.token,
      demo: this.demo,
      setup: !this.pending() ? 'done' : session.connection ? 'connected' : 'needed',
      // DECISION: only `connections_carried` is something carried. Setup shows the other two.
      carried: session.signed_in && first_start.code === 'connections_carried' ? first_start : null,
      build_revision: session.signed_in ? (this.options.build_revision ?? null) : null,
    };
  }

  /** A new session with a new cookie. The caller ends the old one. */
  open(
    request: FastifyRequest,
    reply: FastifyReply,
    as: {
      readonly signed_in?: true;
      readonly identity?: JellyfinIdentity | null;
      readonly connection?: SetupConnection;
    } = {},
  ): SessionAnswer {
    const { secure_cookie } = this.options;
    const address = remoteAddress(request);
    const signed_in = as.signed_in ?? false;
    if (!signed_in) this.allow(address);
    // Visitors cannot use up the places of administrators.
    const kept = signed_in ? this.signed_in : this.anonymous;
    if (kept.size >= (signed_in ? 1000 : 2000)) void this.end(kept.values().next().value!);
    // First setup runs over plain HTTP at home. A cookie of its own lets it do so without weakening
    // the cookie of the administrator.
    const setup_only = secure_cookie && this.pending();
    const seconds = signed_in ? SIGNED_IN_SECONDS : ANONYMOUS_SECONDS;
    const session: Session = {
      id: randomBytes(32).toString('base64url'),
      address,
      signed_in,
      setup_only,
      token: randomBytes(32).toString('base64url'),
      expires: Date.now() + seconds * 1000,
      identity: as.identity ?? null,
      connection: as.connection ?? null,
    };
    kept.set(session.id, session);
    if (!setup_only && request.cookies[SETUP_COOKIE]) this.clearCookie(reply, true);
    reply.setCookie(setup_only ? SETUP_COOKIE : COOKIE, session.id, {
      ...this.cookie(setup_only),
      maxAge: seconds,
    });
    return this.view(session);
  }

  private allow(address: string): void {
    const open = [...this.anonymous.values()].filter((session) => {
      if (session.address !== address) return false;
      if (this.alive(session)) return true;
      void this.end(session);
      return false;
    });
    if (open.length >= 30) tooMany(ANONYMOUS_SECONDS);
    if (!this.allocations.allow(address)) tooMany(600);
  }

  private cookie(setup_only: boolean) {
    return {
      path: setup_only ? '/api' : '/',
      httpOnly: true,
      secure: !setup_only && this.options.secure_cookie,
      sameSite: 'strict',
    } as const;
  }

  private clearCookie(reply: FastifyReply, setup_only: boolean): void {
    reply.clearCookie(setup_only ? SETUP_COOKIE : COOKIE, this.cookie(setup_only));
  }

  /** Ends the request unless it carries the token of its session. */
  requireToken(request: FastifyRequest, session: Session | null): void {
    const token = request.headers['x-csrf-token'];
    if (!session || typeof token !== 'string' || !same(session.token, token))
      throw new Refused(refuse('cross_site'));
  }

  /** Counts one try to sign in or to connect, by address. A success forgets the tries before it. */
  countTry(request: FastifyRequest): void {
    if (!this.attempts.allow(remoteAddress(request))) tooMany(600);
  }

  forgetTries(request: FastifyRequest): void {
    this.attempts.delete(remoteAddress(request));
  }

  /**
   * Asks Jellyfin whether this is still an administrator. Asked for every request, never cached.
   * If not, the session has ended; if Jellyfin does not answer, it stays and the request is refused.
   * DECISION: the old app had this deadline on the routes that are polled; here it is on all.
   */
  async check(session: Session, stop?: AbortSignal): Promise<SessionCheck> {
    if (!this.alive(session)) return { ok: false, refusal: refuse('signed_out') };
    if (this.demo) return { ok: true, value: undefined };
    const before = this.pairing();
    // A token of another server is worth nothing here and is not sent to this one.
    if (!before.paired || session.identity?.serverId !== before.server_id) {
      await this.end(session);
      return { ok: false, refusal: refuse('signed_out') };
    }
    const controller = new AbortController();
    const abort = () => controller.abort();
    const deadline = setTimeout(abort, CHECK_MS);
    deadline.unref();
    stop?.addEventListener('abort', abort, { once: true });
    if (stop?.aborted) abort();
    try {
      const { accessToken, userId } = session.identity;
      const identity = await this.options.auth_client.validateSession(
        before.url,
        accessToken,
        before.server_id,
        userId,
        controller.signal,
      );
      if (!this.alive(session) || !this.stillPairedWith(before)) {
        await this.end(session);
        return { ok: false, refusal: refuse('signed_out') };
      }
      session.identity = identity;
      return { ok: true, value: undefined };
    } catch (error) {
      const refusal = jellyfinRefusal(error, {
        401: refuse('signed_out'),
        403: refuse('not_admin'),
      });
      if (refusal.code === 'signed_out' || refusal.code === 'not_admin') await this.end(session);
      return { ok: false, refusal };
    } finally {
      clearTimeout(deadline);
      stop?.removeEventListener('abort', abort);
    }
  }

  private stillPairedWith(before: Pairing): boolean {
    const now = this.pairing();
    return now.paired && now.url === before.url && now.server_id === before.server_id;
  }

  private async answerSession(request: FastifyRequest, reply: FastifyReply) {
    const session = this.current(request);
    if (session?.signed_in) {
      const checked = await this.check(session);
      // Somebody whose sign-in has ended is a visitor again. An outage is not an answer.
      if (!checked.ok && this.alive(session)) valueOrRefuse(checked);
    }
    const now = this.current(request);
    return now ? this.view(now) : this.open(request, reply);
  }

  private async login(request: FastifyRequest, reply: FastifyReply) {
    const { name, password } = fields(request.body, { name: text(256), password: secret(512) });
    this.countTry(request);
    const visitor = this.current(request);
    if (!visitor) throw new Refused(refuse('signed_out'));
    const identity = this.demo ? null : await this.authenticate(visitor, name, password);
    if (this.demo && !(name === 'admin' && same(password, this.options.demo_password!)))
      throw new Refused(refuse('wrong_login'));
    for (const old of this.sent(request)) void this.end(old);
    this.forgetTries(request);
    return this.open(request, reply, { signed_in: true, identity });
  }

  private async authenticate(visitor: Session, name: PlainText, password: Secret) {
    const before = this.pairing();
    if (!before.paired) throw new Refused(refuse('setup_needed'));
    let identity: JellyfinIdentity;
    try {
      identity = await this.options.auth_client.authenticate(
        before.url,
        name,
        password,
        before.server_id,
      );
    } catch (error) {
      throw new Refused(
        jellyfinRefusal(error, {
          400: refuse('bad_request'),
          401: refuse('wrong_login'),
          403: refuse('not_admin'),
        }),
      );
    }
    // Whoever left while Jellyfin answered is not signed in after all.
    if (this.alive(visitor) && this.stillPairedWith(before)) return identity;
    await this.options.auth_client.signOut(before.url, identity.accessToken).catch(() => {});
    throw new Refused(refuse('signed_out'));
  }

  private async logout(request: FastifyRequest, reply: FastifyReply) {
    const ended = this.sent(request).map((session) => this.end(session));
    this.clearCookie(reply, false);
    this.clearCookie(reply, true);
    await Promise.all(ended);
    return this.open(request, reply);
  }

  register(app: FastifyInstance): void {
    app.get('/api/session', (request, reply) => this.answerSession(request, reply));
    app.post('/api/login', (request, reply) => this.login(request, reply));
    app.post('/api/logout', (request, reply) => this.logout(request, reply));
  }
}

function tooMany(retry_after_seconds: number): never {
  throw new Refused(refuse('too_many_tries', { retry_after_seconds }));
}
