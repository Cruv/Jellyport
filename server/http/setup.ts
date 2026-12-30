/**
 * First setup (decision E of docs/rewrite/design/04-architecture.md): the owner names his Jellyfin
 * and gives a key, then a template and the public address. Nobody is signed in here, so the guard
 * lets only a local address in, and no answer holds a key. The key proves the server, not a person:
 * after setup the owner still has to sign in.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { MediaGate, Records } from '../contracts.js';
import type { JellyfinAuthentication } from '../jellyfin-auth.js';
import { refuse } from '../refuse.js';
import type {
  PlainText,
  Secret,
  ServerId,
  SessionAnswer,
  SetupAnswer,
  TemplateChoice,
} from './answers.js';
import { jellyfinRefusal, Refused } from './errors.js';
import { address, fields, nullable, secret, templateId } from './input.js';
import { pairing, type Session, type Sessions, type SetupConnection } from './session.js';

export interface SetupOptions {
  readonly records: Pick<Records, 'setting' | 'change'>;
  readonly auth_client: JellyfinAuthentication;
  readonly gate: Pick<MediaGate, 'accountsAt'>;
  /** Called once Jellyfin is saved, to start what waits for it. It must not throw. */
  readonly on_paired: () => void;
}

export class Setup {
  constructor(
    private readonly sessions: Sessions,
    private readonly options: SetupOptions,
  ) {}

  /** Ends the request unless first setup is still to be done. */
  private refuseUnlessPending(): void {
    if (this.sessions.demo) throw new Refused(refuse('demo'));
    if (!this.sessions.pending())
      throw new Refused(refuse('changed', { seen: null, account: null, is_on: null }));
  }

  /** Asks the server for its ID and whether this is a real key of it. */
  private async validate(
    url: PlainText,
    key: Secret,
    expected: ServerId<'jellyfin'> | null,
  ): Promise<SetupConnection> {
    let found;
    try {
      found = await this.options.auth_client.validateApiKey(url, key, expected ?? undefined);
    } catch (error) {
      const refused = refuse('media_refused', { server: 'jellyfin' });
      throw new Refused(jellyfinRefusal(error, { 400: refused, 401: refused, 403: refused }));
    }
    const server_id = found.serverId as ServerId<'jellyfin'>;
    if (expected !== null && server_id !== expected) wrongServer();
    return { url, key, key_name: found.apiKeyName, server_id };
  }

  /** The accounts that can be the template, from the server that was just validated. */
  private async templates({ url, key, server_id }: SetupConnection) {
    const list = await this.options.gate.accountsAt('jellyfin', url, key);
    if (!list.whole) throw new Refused(list.refusal);
    if (list.server_id !== server_id) wrongServer();
    return list.accounts
      .filter((account) => account.usable_as_template)
      .map(({ account_id, name }): TemplateChoice => ({ id: account_id, name }));
  }

  /** Where setup stands. A browser that comes back in the middle of it goes on from there. */
  private async answer(request: FastifyRequest, reply: FastifyReply): Promise<SetupAnswer> {
    this.refuseUnlessPending();
    const session = this.sessions.current(request);
    if (!session?.connection)
      return {
        session: session ? this.sessions.view(session) : this.sessions.open(request, reply),
        url: this.sessions.pairing().url,
        templates: [],
      };
    const { url, key, server_id } = session.connection;
    await this.validate(url, key, server_id);
    const templates = await this.templates(session.connection);
    this.stillOpen(session);
    return { session: this.sessions.view(session), url, templates };
  }

  /** After a wait: the browser has not left, and nobody else has finished setup. */
  private stillOpen(session: Session): void {
    this.refuseUnlessPending();
    if (!this.sessions.alive(session)) throw new Refused(refuse('signed_out'));
  }

  private async connect(request: FastifyRequest, reply: FastifyReply): Promise<SetupAnswer> {
    const { url, key } = fields(request.body, { url: address, key: secret(4096) });
    this.sessions.countTry(request);
    this.refuseUnlessPending();
    const visitor = this.sessions.current(request);
    if (!visitor) throw new Refused(refuse('signed_out'));
    // An installation that knew a Jellyfin before is not handed to another address, and no key is
    // sent there. `reset-auth` in the container is the way to a new address.
    const known = this.sessions.pairing();
    if (known.url !== null && address(known.url) !== url) wrongServer();
    const connection = await this.validate(url, key, known.server_id);
    const templates = await this.templates(connection);
    this.stillOpen(visitor);
    void this.sessions.end(visitor);
    const session = this.sessions.open(request, reply, { connection });
    this.sessions.forgetTries(request);
    return { session, url, templates };
  }

  private async complete(request: FastifyRequest, reply: FastifyReply): Promise<SessionAnswer> {
    const body = fields(request.body, {
      template_id: nullable(templateId),
      public_url: nullable(address),
    });
    this.refuseUnlessPending();
    const session = this.sessions.current(request);
    if (!session?.connection) throw new Refused(refuse('setup_needed'));
    const { url, key, server_id } = session.connection;
    const { key_name } = await this.validate(url, key, server_id);
    if (body.template_id !== null) {
      const templates = await this.templates(session.connection);
      if (!templates.some(({ id }) => id === body.template_id))
        throw new Refused(refuse('template_unusable'));
    }
    // Nothing waits between this check and the commit.
    this.stillOpen(session);
    this.options.records.change((records) => {
      if (pairing(records).paired)
        throw new Refused(refuse('changed', { seen: null, account: null, is_on: null }));
      const saved = records.setting('jellyfin');
      // This browser can have connected before a reset, or before somebody else paired the app.
      if (
        (saved.url !== null && address(saved.url) !== url) ||
        (saved.server_id !== null && saved.server_id !== server_id)
      )
        wrongServer();
      records.saveSetting('jellyfin', {
        state: 'connected',
        url,
        key,
        server_id,
        key_name,
        // DECISION: null keeps what the old app or an earlier setup had. The setup answer has no
        // room to show it, so the owner cannot have meant to remove it.
        public_url: body.public_url ?? saved.public_url,
        template_id: body.template_id ?? saved.template_id,
      });
      records.saveSetting('signin', { state: 'configured' });
      for (const setting of ['signin', 'jellyfin'] as const)
        records.addHistory({ person_id: null, code: 'settings_saved', facts: { setting } });
    });
    // First, because a new session can be refused by its limit.
    this.options.on_paired();
    void this.sessions.end(session);
    return this.sessions.open(request, reply);
  }

  register(app: FastifyInstance): void {
    app.get('/api/setup', (request, reply) => this.answer(request, reply));
    app.post('/api/setup/connect', (request, reply) => this.connect(request, reply));
    app.post('/api/setup/complete', (request, reply) => this.complete(request, reply));
  }
}

function wrongServer(): never {
  throw new Refused(refuse('wrong_server', { server: 'jellyfin' }));
}
