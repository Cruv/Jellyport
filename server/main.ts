import { currentRoleReview, scanRoles } from './role-reconciliation.js';
import type { CreateAccountInput as AccountRequest } from './account-creation.js';
import {
  registerLifecycle,
  reconcileLifecycle,
  cutoverProgress,
  finalizingCutover,
} from './lifecycle-actions.js';
import { scheduleCatchUp } from './catch-up.js';
import { verifyEmbyEdit } from './media-server-identity.js';
import { migrationActions, remainingMigrationIds } from './job-outcome.js';
import Fastify, {
  type FastifyError,
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from 'fastify';
import cookie from '@fastify/cookie';
import staticFiles from '@fastify/static';
import { registerUserMappingRoutes } from './user-mappings.js';
import { registerDiscordMemberRoutes } from './discord-members.js';
import { registerDiscordSetup, verifyProposedDiscord } from './setup-discord.js';
import { registerAccountRoleRoutes } from './account-roles.js';
import { registerStripeRoutes } from './stripe-routes.js';
import {
  StripeIntegration,
  type StripeIntegrationOptions,
  type StripeMigrationDraft,
} from './stripe-integration.js';
import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { isDeepStrictEqual, promisify } from 'node:util';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Store, type MigrationSubmission } from './store.js';
import { readBackupVerification } from './backup-verification.js';
import { operationsInbox } from './operations-inbox.js';
import {
  Service,
  migrationScope,
  type ReviewedHouseholdAccount,
  type ReviewedMigrationMembership,
  type ReviewedMigrationTarget,
  type MembershipWorkflowInput,
  type ReviewedMembershipWorkflow,
  type HouseholdAccessInput,
  type ReviewedHouseholdAccess,
  type Job,
} from './service.js';
import { WorkflowReadiness } from './workflow-readiness.js';
import { WorkflowReviews } from './workflow-reviews.js';
import { lifecycleRoster, publicLifecycle } from './household-lifecycle.js';
import { registerMigrationPlan } from './migration-plan-routes.js';
import { registerSetupPaths } from './setup-paths.js';
import { registerMigrationDrafts } from './migration-drafts.js';
import { PreviewTasks } from './preview-tasks.js';
import { CloneReviews, type CloneAccountsInput } from './account-cloning.js';
import type { MigrationScope } from './migration.js';
import { householdTimeline } from './household-timeline.js';
import { BotManager, BotError } from './bot.js';
import { UserOrganization } from './user-organization.js';
import { startPeriodicUpkeep } from './periodic-upkeep.js';
import { IdentityReview } from './identity-review.js';
import { registerIdentityReviewRoutes } from './identity-review-routes.js';
import { DemoServers } from './demo.js';
import { DemoBot, demoBillingClient, initializeDemoBilling } from './demo-community.js';
import { ServiceError, MediaError } from './errors.js';
import { DEFAULT_SETTINGS, DEMO_COMMUNITY_SETTINGS, type Settings } from './types.js';
import { reviewSettings, SECRET_FIELDS, validateSettings } from './settings.js';
import { onboardingRoleIds, readOnboardingRoles } from './onboarding-role-settings.js';
import { DiscordAuthorityReviews } from './discord-authority-routes.js';
import {
  hostPolicy,
  localSetupHost,
  privateAddress,
  sameOrigin,
  WindowLimiter,
} from './security.js';
import { abortable, type ClientFactory, type MediaUser } from './media.js';
import {
  JellyfinAuthClient,
  JellyfinAuthError,
  normalizeJellyfinUrl,
  type JellyfinAuthentication,
  type JellyfinIdentity,
} from './jellyfin-auth.js';

const hashPassword = promisify(scrypt);
const COOKIE = 'jellyport_session';
const SETUP_COOKIE = 'jellyport_setup_session';
const buildRevision = (() => {
  try {
    const revision = readFileSync(new URL('../build-revision.txt', import.meta.url), 'utf8').trim();
    return /^[a-f0-9]{40}$/.test(revision) ? revision : undefined;
  } catch {
    return undefined;
  }
})();
// WebKit injects "text-overflow:inherit" on native selects. Allow just that declaration.
const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; style-src-attr 'unsafe-hashes' 'sha256-3oFxofzq3N//6J8H86e9ul4WT2OkJrtonB66gn/TLJw='; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
interface Session {
  address: string;
  authenticated: boolean;
  setupOnly: boolean;
  csrf_token: string;
  expires: number;
  identity?: JellyfinIdentity;
  connection?: {
    apiKey: string;
    serverId: string;
    apiKeyName: string;
    serverUrl: string;
    generation: string;
  };
}
interface RecoveryRequest extends Omit<AccountRequest, 'expected_discord_username'> {
  target_user_id: string;
}
interface MigrationRequest {
  preview_id?: string;
  link_owners_only?: boolean;
  submission_receipt?: string;
  follow_up_job_id?: string;
  source_user_ids: string[];
  discord_recipients?: Record<string, string>;
  membership_slots?: Record<string, number>;
  membership_review_tokens?: Record<string, string>;
  account_review_tokens?: Record<string, string>;
  mapping_revisions?: Record<string, string | null>;
  migration_scope?: MigrationScope;
  use_snapshots?: boolean;
  source_snapshot_ids?: Record<string, string>;
}
export interface CreateAppOptions {
  demoPassword?: string;
  dataDir?: string;
  demo?: boolean;
  secureCookie?: boolean;
  clientFactory?: ClientFactory;
  staticDir?: string;
  authClient?: JellyfinAuthentication;
  allowedHosts?: string[];
  stripeClientFactory?: StripeIntegrationOptions['clientFactory'];
}
export type JellyportApp = FastifyInstance & {
  jellyport: {
    store: Store;
    service: Service;
    bot: BotManager;
    stripe: StripeIntegration;
    identities: IdentityReview;
  };
};

const equal = (left: string, right: string): boolean => {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
};
const id = { type: 'string', minLength: 1, maxLength: 128 };
const snapshotId = {
  type: 'string',
  pattern: '^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$',
};
const discordId = { anyOf: [{ type: 'null' }, { type: 'string', pattern: '^[0-9]{5,22}$' }] };
const accountFields = {
  username: { type: 'string', minLength: 1, maxLength: 64 },
  discord_user_id: discordId,
};
const expectedDiscordUsername = { type: 'string', minLength: 1, maxLength: 64 };
const accountSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['username'],
  properties: { ...accountFields, expected_discord_username: expectedDiscordUsername },
};
const migrationSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['source_user_ids'],
  properties: {
    preview_id: snapshotId,
    link_owners_only: { type: 'boolean' },
    submission_receipt: { type: 'string', format: 'uuid' },
    follow_up_job_id: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,128}$' },
    source_user_ids: { type: 'array', minItems: 1, maxItems: 100, uniqueItems: true, items: id },
    migration_scope: { type: 'string', enum: ['watched_only', 'played_favorites'] },
    use_snapshots: { type: 'boolean' },
    source_snapshot_ids: {
      type: 'object',
      minProperties: 1,
      maxProperties: 100,
      propertyNames: id,
      additionalProperties: snapshotId,
    },
    discord_recipients: {
      type: 'object',
      maxProperties: 100,
      additionalProperties: { type: 'string', pattern: '^[0-9]{5,22}$' },
    },
    membership_slots: {
      type: 'object',
      minProperties: 1,
      maxProperties: 100,
      propertyNames: id,
      additionalProperties: { type: 'integer', minimum: 1, maximum: 3 },
    },
    membership_review_tokens: {
      type: 'object',
      minProperties: 1,
      maxProperties: 100,
      propertyNames: { type: 'string', pattern: '^[0-9]{5,22}$' },
      additionalProperties: { type: 'string', format: 'uuid' },
    },
    account_review_tokens: {
      type: 'object',
      minProperties: 1,
      maxProperties: 100,
      propertyNames: id,
      additionalProperties: { type: 'string', format: 'uuid' },
    },
    mapping_revisions: {
      type: 'object',
      maxProperties: 100,
      additionalProperties: { anyOf: [id, { type: 'null' }] },
    },
  },
};
function validateSnapshotSelection(request: MigrationRequest): void {
  if (!request.source_snapshot_ids) return;
  const keys = Object.keys(request.source_snapshot_ids);
  if (
    keys.length !== request.source_user_ids.length ||
    request.source_user_ids.some(
      (sourceId) => !Object.hasOwn(request.source_snapshot_ids!, sourceId),
    )
  )
    throw new ServiceError('Review snapshots for every selected source user before migrating.');
}

export async function createApp(options: CreateAppOptions = {}): Promise<JellyportApp> {
  const demo = options.demo ?? process.env.JELLYPORT_DEMO === 'true';
  const demoPassword = options.demoPassword ?? 'demo-jellyport';
  const secureCookie = options.secureCookie ?? process.env.JELLYPORT_SECURE_COOKIE === 'true';
  const allowedHost = hostPolicy(
    options.allowedHosts ??
      (process.env.JELLYPORT_ALLOWED_HOSTS ?? '')
        .split(',')
        .map((value) => value.trim())
        .filter(Boolean),
  );
  const store = new Store(options.dataDir ?? process.env.JELLYPORT_DATA_DIR ?? './data', { demo });
  const authClient = options.authClient ?? new JellyfinAuthClient();
  if (!demo) store.ensureAuthState();
  const salt = randomBytes(16);
  const passwordHash = demo ? ((await hashPassword(demoPassword, salt, 64)) as Buffer) : null;
  let clientFactory = options.clientFactory;
  if (demo) {
    const servers = new DemoServers();
    store.saveSettings(structuredClone(DEMO_COMMUNITY_SETTINGS));
    clientFactory = servers.factory;
  }
  const service = new Service(store, { demo, clientFactory });
  const previews = new PreviewTasks((ids, controls) => service.preview(ids, controls));
  const cloneReviews = new CloneReviews();
  const workflowReadiness = new WorkflowReadiness(service);
  const workflowReviews = new WorkflowReviews<ReviewedMembershipWorkflow>();
  const householdAccessReviews = new WorkflowReviews<ReviewedHouseholdAccess>();
  const priceReviews = new WorkflowReviews<string>();
  const acceptingPreviews = new Set<string>();
  const previewContext = () =>
    createHash('sha256')
      .update(JSON.stringify(reviewSettings(store.settings())))
      .digest('hex');
  const cloneSettings = (settings: Settings) => [
    settings.jellyfin_url,
    settings.jellyfin_api_key,
    settings.template_user_id,
    settings.password_length,
    settings.password_exclude_ambiguous,
    settings.credential_message_template,
    settings.jellyfin_public_url,
  ];
  const cloneContext = () =>
    createHash('sha256')
      .update(JSON.stringify(cloneSettings(store.settings())))
      .digest('hex');
  const bot = demo ? new DemoBot(service) : new BotManager(service);
  service.bot = bot;
  const stripe: StripeIntegration = new StripeIntegration(store, {
    onEntitlement: (fact) => service.recordStripeEntitlement(fact),
    clientFactory: demo ? demoBillingClient() : options.stripeClientFactory,
    listDiscordMembers: async () => {
      if (!service.bot?.roleRoster) throw new ServiceError('Connect Discord to match members.');
      return service.bot.roleRoster();
    },
    resolveDiscordMember: async (id) => {
      const identity = await service.bot!.recipientIdentity(id, false);
      if (identity.id !== id)
        throw new ServiceError('The Discord member identity could not be verified.');
      return { id, username: identity.username };
    },
    roleCleanup: {
      listRoles: async () => {
        if (!service.bot?.listSubscriberRoles)
          throw new ServiceError('Connect the Discord bot before configuring role cleanup.');
        const options = await service.bot.listSubscriberRoles();
        const protectedRoles = new Set(onboardingRoleIds(store.settings()));
        return { ...options, roles: options.roles.filter((role) => !protectedRoles.has(role.id)) };
      },
      memberState: async (id) => {
        if (!service.bot?.memberTagState)
          throw new ServiceError('Discord membership cannot be verified for role cleanup.');
        return service.bot.memberTagState(id);
      },
      removeRole: async (id, roleId, roleIds, guard) => {
        if (!service.bot?.removeSubscriberRole)
          throw new ServiceError('Discord subscriber role cleanup is unavailable.');
        const check = () => {
          guard();
          if (onboardingRoleIds(store.settings()).includes(roleId))
            throw new ServiceError('Stripe cleanup cannot remove onboarding roles.');
        };
        check();
        return service.bot.removeSubscriberRole(id, roleId, roleIds, check);
      },
      isExempt: (id): boolean => {
        if (service.subscriberRoleCleanupExempt(id)) return true;
        const exceptions = service.mediaOwnerships.exceptions(store.settings());
        // Retain a reviewed standalone customer's exception after its exact
        // customer ID is subsequently approved for a Discord owner.
        return stripe
          .subscriptions()
          .some(
            (row) => row.linked_discord_id === id && exceptions.has(`stripe:${row.customer_id}`),
          );
      },
      context: () =>
        createHash('sha256')
          .update(
            JSON.stringify([
              ...[
                'discord_enabled',
                'discord_bot_token',
                'discord_application_id',
                'discord_guild_id',
                'discord_admin_role_id',
                'discord_member_role_id',
                'discord_emby_role_id',
                'discord_jellyfin_role_id',
                'new_subscriber_source',
              ].map((field) => store.settings()[field as keyof import('./types.js').Settings]),
              service.mediaOwnerships.scope(store.settings()),
              store.relationshipAuth(),
            ]),
          )
          .digest('hex'),
    },
  });
  if (demo) await initializeDemoBilling(stripe);
  service.verifyStripeEntitlement = (fact, check) => stripe.assertEntitlement(fact, check);
  service.currentStripeAccountEntitlement = (owner) => stripe.currentAccountEntitlement(owner);
  service.finishStripePriceReview = (fact) => stripe.finishPriceReview(fact);
  const discordAuthorityReviews = new DiscordAuthorityReviews(service, stripe);
  service.reviewStripeMigrationMembership = (id, signal, draft) =>
    stripe.reviewMembership(id, signal, draft);
  service.verifyStripeMigrationMembership = (proof) => stripe.assertMigrationMembership(proof);
  service.stageStripeMigrationMemberships = (proofs, names) =>
    stripe.prepareMigrationCommit(proofs, names);
  bot.onIdentityHint = (hint) => stripe.recordDiscordHint(hint);
  const organization = new UserOrganization(service);
  const identities = new IdentityReview(service, stripe, organization);
  const app = Fastify({
    logger: false,
    bodyLimit: 65536,
    trustProxy: false,
    requestTimeout: 30_000,
    connectionTimeout: 30_000,
    keepAliveTimeout: 5_000,
    maxRequestsPerSocket: 100,
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false, useDefaults: false } },
  }) as unknown as JellyportApp;
  app.server.headersTimeout = 15_000;
  app.decorate('jellyport', { store, service, bot, stripe, identities });
  const sessions = new Map<string, Session>();
  const anonymousSessions = new Map<string, Session>();
  const authenticatedSessions = new Map<string, Session>();
  const addresses = new Map<string, Set<string>>();
  const attempts = new WindowLimiter(10);
  const allocations = new WindowLimiter(60);
  await app.register(cookie);

  function removeSession(sid: string): Session | undefined {
    const value = sessions.get(sid);
    if (!value) return undefined;
    sessions.delete(sid);
    if (value.authenticated) store.discardSessionCredentialReceipts(sid);
    previews.cancelOwner(sid);
    cloneReviews.cancelOwner(sid);
    organization.cancelOwner(sid);
    workflowReviews.cancelOwner(sid);
    householdAccessReviews.cancelOwner(sid);
    priceReviews.cancelOwner(sid);
    discordAuthorityReviews.cancelOwner(sid);
    authenticatedSessions.delete(sid);
    anonymousSessions.delete(sid);
    const owned = addresses.get(value.address);
    owned?.delete(sid);
    if (owned?.size === 0) addresses.delete(value.address);
    return value;
  }
  function forget(request: FastifyRequest): Session | undefined {
    let removed: Session | undefined;
    for (const name of [COOKIE, SETUP_COOKIE]) {
      const sid = request.cookies[name];
      const value = sid ? sessions.get(sid) : undefined;
      if (!value || (value.setupOnly ? SETUP_COOKIE : COOKIE) !== name) continue;
      removeSession(sid!);
      removed ??= value;
    }
    return removed;
  }
  async function revoke(value?: Session): Promise<void> {
    if (demo || !value || value.setupOnly) return;
    const identity = value.identity;
    const state = store.authState();
    const url = state?.kind === 'configured' ? state.serverUrl : '';
    if (identity && url) await authClient.signOut(url, identity.accessToken).catch(() => {});
  }
  function session(request: FastifyRequest): Session | undefined {
    for (const name of [COOKIE, SETUP_COOKIE]) {
      const sid = request.cookies[name];
      const value = sid ? sessions.get(sid) : undefined;
      // Setup IDs cannot be promoted by copying them into the administrator cookie.
      if (!value || (value.setupOnly ? SETUP_COOKIE : COOKIE) !== name) continue;
      if (
        value.expires <= Date.now() ||
        (value.setupOnly && (demo || store.authState()?.kind !== 'pending'))
      ) {
        removeSession(sid!);
        void revoke(value);
        continue;
      }
      return value;
    }
    return undefined;
  }
  function sessionView(value: Session) {
    const state = demo ? null : store.authState();
    return {
      authenticated: value.authenticated,
      csrf_token: value.csrf_token,
      demo,
      secure_cookie: secureCookie,
      setup_required: !demo && state?.kind !== 'configured',
      setup_connected:
        !!value.connection &&
        state?.kind === 'pending' &&
        value.connection.generation === state.generation,
      ...(state?.kind === 'pending' && state.serverUrl
        ? { setup_server_url: normalizeJellyfinUrl(state.serverUrl) }
        : {}),
      ...(value.authenticated
        ? {
            ...(buildRevision ? { build_revision: buildRevision } : {}),
            user: {
              id: value.identity?.userId ?? 'demo-admin',
              name: value.identity?.username ?? 'admin',
            },
          }
        : {}),
    };
  }
  function csrf(request: FastifyRequest): void {
    const value = session(request);
    const token = request.headers['x-csrf-token'];
    if (!value || typeof token !== 'string' || !equal(value.csrf_token, token))
      throw Object.assign(new Error('Session expired or CSRF token missing. Reload the page.'), {
        statusCode: 403,
      });
  }
  function newSession(
    request: FastifyRequest,
    reply: FastifyReply,
    attributes: Partial<Session> = {},
  ) {
    // A separate, unauthenticated cookie allows the existing local pairing flow over HTTP
    // without downgrading the normal administrator cookie's configured HTTPS requirement.
    const setupOnly = !demo && secureCookie && store.authState()?.kind === 'pending';
    if (setupOnly && (!privateAddress(request.ip) || !localSetupHost(request.headers.host ?? '')))
      throw new JellyfinAuthError(
        'Complete first-time setup through a trusted local network address or localhost.',
        403,
      );
    if (setupOnly && attributes.authenticated)
      throw new JellyfinAuthError('Complete first-time setup before signing in.', 403);
    if (!attributes.authenticated) {
      for (const sid of addresses.get(request.ip) ?? []) {
        const value = sessions.get(sid);
        if (value && value.expires <= Date.now()) void revoke(removeSession(sid));
      }
      const full = (addresses.get(request.ip)?.size ?? 0) >= 30;
      if (full || !allocations.allow(request.ip)) {
        reply.header('Retry-After', full ? '1800' : '600');
        throw Object.assign(
          new Error('Too many new sessions. Reuse your browser session or try again later.'),
          { statusCode: 429 },
        );
      }
    }
    // Anonymous visitors cannot consume the separate administrator session capacity.
    const pool = attributes.authenticated ? authenticatedSessions : anonymousSessions;
    if (pool.size >= (attributes.authenticated ? 1000 : 2000))
      void revoke(removeSession(pool.keys().next().value!));
    const sid = randomBytes(32).toString('base64url');
    const age = attributes.authenticated ? 28800 : 1800;
    const value: Session = {
      address: request.ip,
      authenticated: false,
      csrf_token: randomBytes(32).toString('base64url'),
      expires: Date.now() + age * 1000,
      ...attributes,
      setupOnly,
    };
    sessions.set(sid, value);
    pool.set(sid, value);
    if (!value.authenticated) {
      const owned = addresses.get(request.ip) ?? new Set<string>();
      owned.add(sid);
      addresses.set(request.ip, owned);
    }
    reply.setCookie(setupOnly ? SETUP_COOKIE : COOKIE, sid, {
      path: setupOnly ? '/api' : '/',
      httpOnly: true,
      secure: setupOnly ? false : secureCookie,
      sameSite: 'strict',
      maxAge: age,
    });
    if (!setupOnly && request.cookies[SETUP_COOKIE])
      reply.clearCookie(SETUP_COOKIE, {
        path: '/api',
        httpOnly: true,
        secure: false,
        sameSite: 'strict',
      });
    return sessionView(value);
  }
  function rateLimit(request: FastifyRequest) {
    if (!attempts.allow(request.ip))
      throw Object.assign(new Error('Too many sign-in attempts. Wait ten minutes.'), {
        statusCode: 429,
      });
  }
  async function authorize(request: FastifyRequest, signal?: AbortSignal): Promise<Session> {
    const value = session(request);
    if (!value?.authenticated) throw new JellyfinAuthError('Sign in to Jellyport.', 401);
    if (demo) return value;
    const state = store.authState();
    if (state?.kind !== 'configured' || !value.identity) {
      forget(request);
      throw new JellyfinAuthError('Sign in to Jellyport.', 401);
    }
    try {
      const args = [
        state.serverUrl,
        value.identity.accessToken,
        state.serverId,
        value.identity.userId,
      ] as const;
      const validated = signal
        ? await authClient.validateSession(...args, signal)
        : await authClient.validateSession(...args);
      const current = store.authState();
      if (
        session(request) !== value ||
        current?.kind !== 'configured' ||
        current.serverId !== state.serverId ||
        current.serverUrl !== state.serverUrl
      )
        throw new JellyfinAuthError(
          'Your Jellyfin administrator session ended. Sign in again.',
          401,
        );
      value.identity = validated;
    } catch (error) {
      if (error instanceof JellyfinAuthError && [401, 403].includes(error.statusCode)) {
        forget(request);
        await revoke(value);
        throw new JellyfinAuthError(
          'Your Jellyfin administrator session ended. Sign in again.',
          401,
        );
      }
      throw error;
    }
    return value;
  }
  app.addHook('onRequest', async (request, reply) => {
    reply.headers({
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': CSP,
    });
    const host = request.headers.host ?? '';
    if (!allowedHost(host))
      throw new JellyfinAuthError(
        'This hostname is not allowed. Configure JELLYPORT_ALLOWED_HOSTS for your reverse proxy hostname.',
        403,
      );
    // Use the matched route so encoded aliases receive identical authorization.
    const path = request.routeOptions.url ?? '';
    if (!path.startsWith('/api/')) return;
    const origin = request.headers.origin;
    if (
      (origin !== undefined && !sameOrigin(host, origin)) ||
      request.headers['sec-fetch-site'] === 'cross-site'
    )
      throw new JellyfinAuthError('Cross-site requests are not allowed.', 403);
    if (
      !demo &&
      store.authState()?.kind === 'pending' &&
      (path === '/api/session' || path === '/api/logout' || path.startsWith('/api/setup')) &&
      (!privateAddress(request.ip) || !localSetupHost(host))
    )
      throw new JellyfinAuthError(
        'Complete first-time setup through a trusted local network address or localhost.',
        403,
      );
    if (path === '/api/session' && request.method === 'GET') return;
    if (
      ['/api/login', '/api/logout', '/api/setup/connect', '/api/setup/complete'].includes(path) &&
      request.method === 'POST'
    ) {
      csrf(request);
      return;
    }
    if (path === '/api/setup' && request.method === 'GET') return;
    if (
      (request.method === 'POST' && path === '/api/discord/setup') ||
      (request.method === 'GET' &&
        (path === '/api/jobs' ||
          path === '/api/setup/path-mappings' ||
          path === '/api/overview/inbox' ||
          path.startsWith('/api/jobs/') ||
          path.startsWith('/api/migrations/preview/')))
    ) {
      // Keep both Jellyfin identity checks on every status read. A disconnected
      // poll must not keep consuming upstream work while the browser retries.
      const controller = new AbortController();
      const close = () => {
        if (!reply.raw.writableFinished) controller.abort();
      };
      const deadline = setTimeout(() => controller.abort(), 7500);
      deadline.unref();
      reply.raw.once('close', close);
      try {
        await authorize(request, controller.signal);
      } finally {
        clearTimeout(deadline);
        reply.raw.off('close', close);
      }
    } else {
      await authorize(request);
    }
    if (!['GET', 'HEAD'].includes(request.method)) csrf(request);
  });
  app.setErrorHandler<FastifyError>((error, _request, reply) => {
    if (error instanceof JellyfinAuthError)
      return reply.code(error.statusCode).send({ detail: error.message });
    if (error instanceof ServiceError || error instanceof BotError)
      return reply.code(400).send({ detail: error.message });
    if (error instanceof MediaError) return reply.code(502).send({ detail: error.message });
    if (error.validation)
      return reply
        .code(422)
        .send({ detail: 'Invalid request. Check the selected users and field values.' });
    const code = error.statusCode ?? 500;
    const detail =
      [401, 403, 429, 503].includes(code) && !error.code
        ? error.message
        : code === 413
          ? 'Request too large.'
          : code >= 400 && code < 500
            ? 'Invalid request. Check the selected users and field values.'
            : 'Request failed unexpectedly. Check configuration and server availability.';
    return reply.code(code >= 400 && code < 600 ? code : 500).send({ detail });
  });
  app.setNotFoundHandler((_request, reply) => reply.code(404).send({ detail: 'Not found.' }));
  app.get('/health', async () => ({ status: 'ok' }));
  app.get('/api/session', async (request, reply) => {
    const value = session(request);
    if (value?.authenticated) {
      try {
        await authorize(request);
      } catch (error) {
        if (!(error instanceof JellyfinAuthError) || error.statusCode !== 401) throw error;
      }
    }
    const current = session(request);
    return current ? sessionView(current) : newSession(request, reply);
  });
  const credentialsSchema = {
    username: { type: 'string', minLength: 1, maxLength: 256 },
    password: { type: 'string', minLength: 1, maxLength: 512 },
  };
  app.post<{ Body: { username: string; password: string } }>(
    '/api/login',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['username', 'password'],
          properties: credentialsSchema,
        },
      },
    },
    async (request, reply) => {
      rateLimit(request);
      const originalSession = session(request);
      if (!originalSession) throw new JellyfinAuthError('Session ended. Reload the page.', 401);
      let identity: JellyfinIdentity | undefined;
      if (demo) {
        const supplied = (await hashPassword(request.body.password, salt, 64)) as Buffer;
        if (request.body.username !== 'admin' || !timingSafeEqual(passwordHash!, supplied))
          throw new JellyfinAuthError('Incorrect demo username or password.', 401);
      } else {
        const state = store.authState();
        if (state?.kind !== 'configured')
          throw new JellyfinAuthError('Complete first-time setup before signing in.', 403);
        identity = await authClient.authenticate(
          state.serverUrl,
          request.body.username,
          request.body.password,
          state.serverId,
        );
        const current = store.authState();
        if (
          session(request) !== originalSession ||
          current?.kind !== 'configured' ||
          current.serverId !== state.serverId ||
          current.serverUrl !== state.serverUrl
        ) {
          await authClient.signOut(state.serverUrl, identity.accessToken).catch(() => {});
          throw new JellyfinAuthError('Server configuration changed. Reload the page.', 403);
        }
      }
      if (session(request) !== originalSession)
        throw new JellyfinAuthError('Session ended. Reload the page.', 401);
      void revoke(forget(request));
      attempts.delete(request.ip);
      return newSession(request, reply, { authenticated: true, identity });
    },
  );
  app.post('/api/logout', async (request, reply) => {
    const value = forget(request);
    reply.clearCookie(COOKIE, {
      path: '/',
      httpOnly: true,
      secure: secureCookie,
      sameSite: 'strict',
    });
    reply.clearCookie(SETUP_COOKIE, {
      path: '/api',
      httpOnly: true,
      secure: false,
      sameSite: 'strict',
    });
    await revoke(value);
    return newSession(request, reply);
  });
  function pendingConnection(request: FastifyRequest) {
    const value = session(request)?.connection;
    const state = store.authState();
    if (!value || state?.kind !== 'pending' || state.generation !== value.generation)
      throw new JellyfinAuthError('Connect Jellyfin in the setup wizard first.', 403);
    return value;
  }
  async function setupView(request: FastifyRequest) {
    const connection = pendingConnection(request);
    await authClient.validateApiKey(connection.serverUrl, connection.apiKey, connection.serverId);
    const client = service.clientFactory(connection.serverUrl, connection.apiKey, 'jellyfin');
    let templates: MediaUser[];
    try {
      templates = (await client.users())
        .filter(
          (user) => user.Policy?.IsAdministrator === false && user.Policy?.IsDisabled === false,
        )
        .map((user) => ({ Id: user.Id, Name: user.Name }));
    } finally {
      await client.close();
    }
    if (pendingConnection(request) !== connection)
      throw new JellyfinAuthError('Setup session ended. Reload the page.', 403);
    const settings = store.settings();
    return {
      session: sessionView(session(request)!),
      server: { url: connection.serverUrl },
      templates,
      defaults: {
        template_user_id: settings.template_user_id,
        jellyfin_public_url: settings.jellyfin_public_url,
      },
    };
  }
  app.get('/api/setup', async (request) => setupView(request));
  app.post<{
    Body: { jellyfin_url: string; api_key: string };
  }>(
    '/api/setup/connect',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['jellyfin_url', 'api_key'],
          properties: {
            jellyfin_url: { type: 'string', minLength: 1, maxLength: 2048 },
            api_key: { type: 'string', minLength: 1, maxLength: 4096 },
          },
        },
      },
    },
    async (request, reply) => {
      rateLimit(request);
      const originalSession = session(request);
      if (!originalSession) throw new JellyfinAuthError('Session ended. Reload the page.', 401);
      const state = store.authState();
      if (demo || state?.kind !== 'pending')
        throw new JellyfinAuthError('Jellyport is already configured.', 403);
      const serverUrl = normalizeJellyfinUrl(request.body.jellyfin_url);
      if (state.serverUrl && serverUrl !== normalizeJellyfinUrl(state.serverUrl))
        throw new JellyfinAuthError(
          'Complete setup using the Jellyfin server already linked to this installation.',
          403,
        );
      const key = await authClient.validateApiKey(
        serverUrl,
        request.body.api_key,
        state.previousServerId,
      );
      if (state.previousServerId && key.serverId !== state.previousServerId)
        throw new JellyfinAuthError(
          'Restore the paired Jellyfin server before completing setup.',
          403,
        );
      const client = service.clientFactory(serverUrl, request.body.api_key, 'jellyfin');
      let templates: MediaUser[];
      try {
        templates = (await client.users())
          .filter(
            (user) => user.Policy?.IsAdministrator === false && user.Policy?.IsDisabled === false,
          )
          .map((user) => ({ Id: user.Id, Name: user.Name }));
      } finally {
        await client.close();
      }
      const current = store.authState();
      if (
        session(request) !== originalSession ||
        current?.kind !== 'pending' ||
        current.generation !== state.generation
      )
        throw new JellyfinAuthError(
          'Setup was completed in another session. Reload the page.',
          403,
        );
      void revoke(forget(request));
      const view = newSession(request, reply, {
        connection: {
          ...key,
          apiKey: request.body.api_key,
          serverUrl,
          generation: state.generation,
        },
      });
      const settings = store.settings();
      attempts.delete(request.ip);
      return {
        session: view,
        server: { url: serverUrl },
        templates,
        defaults: {
          template_user_id: settings.template_user_id,
          jellyfin_public_url: settings.jellyfin_public_url,
        },
      };
    },
  );
  app.post<{ Body: { template_user_id: string; jellyfin_public_url: string } }>(
    '/api/setup/complete',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['template_user_id', 'jellyfin_public_url'],
          properties: {
            template_user_id: { type: 'string', maxLength: 128 },
            jellyfin_public_url: { type: 'string', maxLength: 2048 },
          },
        },
      },
    },
    async (request, reply) => {
      const connection = pendingConnection(request);
      const key = await authClient.validateApiKey(
        connection.serverUrl,
        connection.apiKey,
        connection.serverId,
      );
      if (key.serverId !== connection.serverId)
        throw new JellyfinAuthError('The paired Jellyfin server changed. Restart setup.', 403);
      const settings = {
        ...store.settings(),
        jellyfin_url: connection.serverUrl,
        template_user_id: request.body.template_user_id,
        jellyfin_public_url: request.body.jellyfin_public_url,
      };
      validateSettings(settings);
      const client = service.clientFactory(connection.serverUrl, connection.apiKey, 'jellyfin');
      try {
        if (request.body.template_user_id) {
          const template = await client.user(request.body.template_user_id);
          if (template.Policy?.IsAdministrator !== false || template.Policy?.IsDisabled !== false)
            throw new ServiceError('Choose an enabled, non-administrator Jellyfin template user.');
        }
      } finally {
        await client.close();
      }
      if (pendingConnection(request) !== connection)
        throw new JellyfinAuthError('Setup session ended. Reload the page.', 403);
      const claimed = store.completeAuth(
        connection.generation,
        {
          kind: 'configured',
          serverUrl: connection.serverUrl,
          serverId: key.serverId,
          apiKeyName: key.apiKeyName,
        },
        (current) => ({
          ...current,
          jellyfin_url: connection.serverUrl,
          jellyfin_api_key: connection.apiKey,
          template_user_id: request.body.template_user_id,
          jellyfin_public_url: request.body.jellyfin_public_url.replace(/\/+$/, ''),
        }),
      );
      if (!claimed)
        throw new JellyfinAuthError(
          'Setup was completed in another session. Reload the page.',
          403,
        );
      forget(request);
      // Pairing proves possession of a service key, not a signed-in administrator identity.
      const result = newSession(request, reply);
      await service.start();
      await bot.restart(store.settings());
      return result;
    },
  );
  function publicSettings() {
    const settings = store.settings();
    const result: Record<string, unknown> = { ...settings };
    for (const key of SECRET_FIELDS) {
      delete result[key];
      result[`${key}_set`] = Boolean(settings[key]);
    }
    result.jellyfin_auth_managed = !demo && store.authState()?.kind === 'configured';
    result.field_revisions = store.settingRevisions();
    result.bot_invite_url = settings.discord_application_id
      ? `https://discord.com/oauth2/authorize?${new URLSearchParams({ client_id: settings.discord_application_id, scope: 'bot applications.commands', permissions: settings.discord_emby_role_id || settings.discord_jellyfin_role_id ? '268504064' : '68608', guild_id: settings.discord_guild_id, disable_guild_select: 'true' })}`
      : '';
    result.bot_organization_invite_url = settings.discord_application_id
      ? `https://discord.com/oauth2/authorize?${new URLSearchParams({ client_id: settings.discord_application_id, scope: 'bot applications.commands', permissions: '268504064', guild_id: settings.discord_guild_id, disable_guild_select: 'true' })}`
      : '';
    return result;
  }
  app.get('/api/settings', async () => publicSettings());
  app.get('/api/discord/role-review', async () => currentRoleReview(service));
  app.post<{ Body: { action: 'welcome' | 'disable' | 'refresh'; revision: string } }>(
    '/api/discord/role-review',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['action', 'revision'],
          properties: {
            action: { enum: ['welcome', 'disable', 'refresh'] },
            revision: { type: 'string', maxLength: 64 },
          },
        },
      },
    },
    async (request) => {
      if (demo) throw new ServiceError('Demo settings are read-only.');
      const original = session(request);
      const authorize = () => {
        if (!original || session(request) !== original)
          throw new JellyfinAuthError('Session ended. Reload the page.', 401);
      };
      const { action, revision } = request.body;
      await scanRoles(
        service,
        new Map(),
        action === 'refresh' ? undefined : { action, revision, authorize },
      );
      authorize();
      return currentRoleReview(service);
    },
  );
  app.get('/api/discord/onboarding-roles', async (request, reply) => {
    const read = workflowRequest(request, reply);
    try {
      const options = await readOnboardingRoles(service, read.signal);
      read.guard();
      return options;
    } catch (error) {
      return read.fail(error);
    } finally {
      read.dispose();
    }
  });
  discordAuthorityReviews.register(app, (request) => {
    if (!session(request)?.authenticated || !request.cookies[COOKIE])
      throw new JellyfinAuthError('Sign in again to review Discord authority.', 401);
    return request.cookies[COOKIE];
  });
  app.get('/api/workflow-readiness', async () => workflowReadiness.snapshot());
  app.post('/api/workflow-readiness/refresh', async () => workflowReadiness.snapshot(true));
  app.get('/api/source-snapshots', async () => service.sourceSnapshots.status());
  app.put<{
    Body: {
      enabled: boolean;
      hour: number;
      minute: number;
      time_zone: string;
      scope: MigrationScope;
      expected_revision: string;
    };
  }>(
    '/api/source-snapshots/schedule',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['enabled', 'hour', 'minute', 'time_zone', 'scope', 'expected_revision'],
          properties: {
            enabled: { type: 'boolean' },
            hour: { type: 'integer', minimum: 0, maximum: 23 },
            minute: { type: 'integer', minimum: 0, maximum: 59 },
            time_zone: { type: 'string', minLength: 1, maxLength: 128 },
            scope: { type: 'string', enum: ['complete', 'watched_only'] },
            expected_revision: id,
          },
        },
      },
    },
    async (request) => service.sourceSnapshots.configure(request.body),
  );
  const noSnapshotBody = {
    schema: { body: { type: 'object', maxProperties: 0, additionalProperties: false } },
    preValidation: async (request: FastifyRequest) => {
      if (request.body === undefined) request.body = {};
    },
  };
  app.post('/api/source-snapshots/refresh', noSnapshotBody, async (_request, reply) =>
    reply.code(202).send(await service.sourceSnapshots.refresh()),
  );
  app.delete('/api/source-snapshots', noSnapshotBody, async () => service.sourceSnapshots.clear());
  app.get('/api/destination-catalog', async () => service.destinationSnapshots.status());
  app.put<{
    Body: {
      enabled: boolean;
      hour: number;
      minute: number;
      time_zone: string;
      expected_revision: string;
      create_backup?: boolean;
    };
  }>(
    '/api/destination-catalog/schedule',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['enabled', 'hour', 'minute', 'time_zone', 'expected_revision'],
          properties: {
            enabled: { type: 'boolean' },
            hour: { type: 'integer', minimum: 0, maximum: 23 },
            minute: { type: 'integer', minimum: 0, maximum: 59 },
            time_zone: { type: 'string', minLength: 1, maxLength: 128 },
            expected_revision: id,
            create_backup: { type: 'boolean' },
          },
        },
      },
    },
    async (request) => service.destinationSnapshots.configure(request.body),
  );
  app.put<{ Body: { enabled: boolean; keep: number; expected_revision: string } }>(
    '/api/destination-catalog/backup-retention',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['enabled', 'keep', 'expected_revision'],
          properties: {
            enabled: { type: 'boolean' },
            keep: { type: 'integer', minimum: 1, maximum: 100 },
            expected_revision: { type: 'string', format: 'uuid' },
          },
        },
      },
    },
    async (request) => service.destinationSnapshots.configureRetention(request.body),
  );
  app.post('/api/destination-catalog/refresh', noSnapshotBody, async (_request, reply) =>
    reply.code(202).send(await service.destinationSnapshots.refresh()),
  );
  app.post<{ Body: { expected_attempt_id: string } }>(
    '/api/destination-catalog/backup/acknowledge',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['expected_attempt_id'],
          properties: { expected_attempt_id: id },
        },
      },
    },
    async (request) =>
      service.destinationSnapshots.acknowledgeBackup(request.body.expected_attempt_id),
  );
  app.delete('/api/destination-catalog', noSnapshotBody, async () =>
    service.destinationSnapshots.clear(),
  );
  app.get('/api/discord/admin-alerts', async () => ({
    ...service.adminAlerts.status(store.settings()),
    connected: bot.status().connected,
  }));
  app.post<{ Body: { expected_revision: string } }>(
    '/api/discord/admin-alerts/disable',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['expected_revision'],
          properties: { expected_revision: { type: 'string', minLength: 1, maxLength: 128 } },
        },
      },
    },
    async (request) => {
      if (demo) throw new ServiceError('Demo admin alerts are read-only.');
      service.adminAlerts.disable(undefined, request.body.expected_revision);
      return service.adminAlerts.status(store.settings());
    },
  );
  app.put<{ Body: Record<string, unknown> }>(
    '/api/settings',
    { schema: { body: { type: 'object' } } },
    async (request, reply) => {
      if (demo)
        throw new ServiceError(
          'Demo settings are read-only. Run without JELLYPORT_DEMO to connect your servers.',
        );
      const {
        changes,
        expected_revisions: expectedRevisions,
        authority_review_token: authorityReviewToken,
      } = request.body;
      if (
        !changes ||
        typeof changes !== 'object' ||
        Array.isArray(changes) ||
        !expectedRevisions ||
        typeof expectedRevisions !== 'object' ||
        Array.isArray(expectedRevisions) ||
        Object.keys(request.body).some(
          (key) => !['changes', 'expected_revisions', 'authority_review_token'].includes(key),
        )
      )
        throw new ServiceError(
          'Reload Jellyport to save changed settings with current field revisions.',
        );
      const incoming = { ...(changes as Record<string, unknown>) };
      if (Object.keys(incoming).some((key) => !Object.hasOwn(DEFAULT_SETTINGS, key)))
        throw new ServiceError('Unknown setting supplied.');
      for (const key of SECRET_FIELDS) if (incoming[key] === '') delete incoming[key];
      if (incoming.emby_api_key === null) incoming.emby_api_key = '';
      if (incoming.onboarding_roles === null) incoming.onboarding_roles = undefined;
      const fields = Object.keys(incoming);
      const expected = expectedRevisions as Record<string, unknown>;
      if (fields.some((key) => !Object.hasOwn(expected, key) || typeof expected[key] !== 'string'))
        throw new ServiceError('Refresh Settings before submitting changed fields.');
      const conflictsSinceLoad = (dependencies: string[] = []) => {
        const revisions = store.settingRevisions();
        const conflicts = fields.filter((key) => expected[key] !== (revisions[key] ?? '0'));
        if (dependencies.some((key) => current[key] !== revisions[key]))
          for (const key of dependencies)
            if (current[key] !== revisions[key] && !conflicts.includes(key)) conflicts.push(key);
        if (!conflicts.length) return false;
        reply.code(409).send({
          detail:
            'Another save changed the same settings. Review the conflicts before saving again.',
          conflicts,
          field_revisions: Object.fromEntries(conflicts.map((key) => [key, revisions[key] ?? '0'])),
        });
        return true;
      };
      const current = store.settingRevisions();
      if (conflictsSinceLoad()) return reply;
      const binding = store.authState();
      if (binding?.kind === 'configured') {
        if (
          incoming.jellyfin_url !== undefined &&
          (typeof incoming.jellyfin_url !== 'string' ||
            normalizeJellyfinUrl(incoming.jellyfin_url) !== binding.serverUrl)
        )
          throw new ServiceError(
            'Jellyfin is managed by administrator sign-in. Use a separate data directory to link another server.',
          );
        if (incoming.jellyfin_api_key !== undefined)
          throw new ServiceError('Use Replace Jellyfin API key to save a pre-created API key.');
        delete incoming.jellyfin_url;
      }
      const prepare = (previous: Settings) => {
        const settings = { ...previous, ...incoming };
        if (incoming.emby_url === '') settings.emby_api_key = '';
        validateSettings(settings);
        if (settings.default_role_id && !service.roles.get(settings.default_role_id, settings))
          throw new ServiceError('Choose an account role saved for this Jellyfin server.');
        for (const key of ['emby_url', 'jellyfin_url', 'jellyfin_public_url'] as const)
          settings[key] = settings[key].replace(/\/+$/, '');
        return settings;
      };
      let previous = store.settings();
      let settings = prepare(previous);
      let verifiedEmbyId: string | undefined;
      const verifyEmby =
        previous.emby_url !== settings.emby_url || previous.emby_api_key !== settings.emby_api_key;
      const proposedDiscord =
        !service.demo &&
        settings.discord_enabled &&
        (!previous.discord_enabled ||
          previous.discord_guild_id !== settings.discord_guild_id ||
          previous.discord_bot_token !== settings.discord_bot_token ||
          previous.discord_application_id !== settings.discord_application_id);
      const verifyRoles =
        settings.onboarding_roles &&
        (proposedDiscord ||
          !isDeepStrictEqual(previous.onboarding_roles, settings.onboarding_roles) ||
          (settings.new_subscriber_source === 'mee6_roles' &&
            (previous.new_subscriber_source !== 'mee6_roles' ||
              (!previous.auto_provision && settings.auto_provision) ||
              (!previous.auto_disable && settings.auto_disable) ||
              (!previous.auto_create_new_subscribers && settings.auto_create_new_subscribers))));
      if (verifyEmby || verifyRoles) {
        const original = session(request);
        const dependencies: string[] = [];
        if (verifyEmby) {
          dependencies.push('emby_url', 'emby_api_key');
          verifiedEmbyId = await verifyEmbyEdit(store, service.clientFactory, previous, settings);
        }
        if (verifyRoles) {
          dependencies.push(
            'discord_enabled',
            'discord_application_id',
            'discord_guild_id',
            'discord_bot_token',
            'discord_member_role_id',
            'discord_role_events',
            'discord_admin_role_id',
            'discord_emby_role_id',
            'discord_jellyfin_role_id',
            'onboarding_roles',
            'membership_tiers',
            'new_subscriber_source',
          );
          const signal = AbortSignal.timeout(20_000);
          const options = proposedDiscord
            ? await verifyProposedDiscord(settings, {
                signal,
                guard: () => {
                  if (
                    !original ||
                    session(request) !== original ||
                    !isDeepStrictEqual(binding, store.authState())
                  )
                    throw new JellyfinAuthError('Session ended. Reload the page.', 401);
                },
              })
            : await readOnboardingRoles(service, signal);
          if (
            options.guild_id !== settings.discord_guild_id ||
            onboardingRoleIds(settings).some((id) => !options.roles.some((role) => role.id === id))
          )
            throw new ServiceError(
              'A selected onboarding role is unavailable. Refresh Discord roles.',
            );
          const cleanup = stripe.status().role_cleanup;
          if (
            cleanup.enabled &&
            onboardingRoleIds(settings).some((id) => cleanup.role_ids.includes(id))
          )
            throw new ServiceError(
              'Remove the selected onboarding roles from Stripe cleanup first.',
            );
        }
        if (
          !original ||
          session(request) !== original ||
          !isDeepStrictEqual(binding, store.authState())
        )
          throw new JellyfinAuthError('Session ended. Reload the page.', 401);
        if (conflictsSinceLoad(dependencies)) return reply;
        previous = store.settings();
        settings = prepare(previous);
      }
      if (!isDeepStrictEqual(previous, settings)) {
        discordAuthorityReviews.assertCutover(
          previous,
          settings,
          authorityReviewToken,
          request.cookies[COOKIE]!,
        );
        store.saveSettings(settings, verifiedEmbyId);
        if (!isDeepStrictEqual(reviewSettings(previous), reviewSettings(settings))) {
          previews.close();
          workflowReviews.clear();
          householdAccessReviews.clear();
        }
        if (!isDeepStrictEqual(cloneSettings(previous), cloneSettings(settings)))
          cloneReviews.close();
        await bot.applySettings(previous, settings);
      }
      return publicSettings();
    },
  );
  let replacingKey = false;
  app.post<{ Body: { api_key: string } }>(
    '/api/auth/service-key',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['api_key'],
          properties: { api_key: { type: 'string', minLength: 1, maxLength: 4096 } },
        },
      },
    },
    async (request) => {
      if (demo) throw new ServiceError('Demo settings are read-only.');
      if (replacingKey) throw new ServiceError('An API key replacement is already in progress.');
      const state = store.authState();
      const originalSession = session(request);
      const identity = originalSession?.identity;
      if (state?.kind !== 'configured' || !identity)
        throw new JellyfinAuthError('Sign in to Jellyport.', 401);
      replacingKey = true;
      try {
        const key = await authClient.validateApiKey(
          state.serverUrl,
          request.body.api_key,
          state.serverId,
        );
        // A key validation can involve several upstream requests. Recheck administrator access
        // before installing the replacement, and reject stale sessions or server bindings.
        await authClient.validateSession(
          state.serverUrl,
          identity.accessToken,
          state.serverId,
          identity.userId,
        );
        const current = store.authState();
        if (session(request) !== originalSession)
          throw new JellyfinAuthError('Session ended. Sign in again.', 401);
        if (
          current?.kind !== 'configured' ||
          current.serverId !== state.serverId ||
          current.serverUrl !== state.serverUrl ||
          !store.updateServiceKey(state.serverId, request.body.api_key, key.apiKeyName)
        )
          throw new JellyfinAuthError('Server configuration changed. Reload the page.', 403);
        previews.close();
        cloneReviews.close();
        workflowReviews.clear();
        householdAccessReviews.clear();
        return publicSettings();
      } finally {
        replacingKey = false;
      }
    },
  );
  app.get('/api/users', async () => {
    const users = await service.users();
    const sourceIdentity = store.serverIdentity('emby');
    const roster = sourceIdentity ? lifecycleRoster(store, sourceIdentity.id) : undefined;
    // Only the fields used by the interface cross the browser boundary. Upstream user
    // DTOs can contain private configuration and new fields added by server plugins.
    const summary = (user: MediaUser) => ({
      Id: user.Id,
      Name: user.Name,
      Policy: {
        ...(typeof user.Policy?.IsAdministrator === 'boolean'
          ? { IsAdministrator: user.Policy.IsAdministrator }
          : {}),
        ...(typeof user.Policy?.IsDisabled === 'boolean'
          ? { IsDisabled: user.Policy.IsDisabled }
          : {}),
      },
    });
    return {
      emby: users.emby.map((user) => {
        const record = roster?.get(user.Id);
        const migration = {
          ...publicLifecycle(record, user.Name),
          ...(record?.source.username === user.Name && record.last_job_id
            ? { last_job_id: record.last_job_id }
            : {}),
        };
        return {
          ...summary(user),
          migration:
            record?.source.username === user.Name && finalizingCutover(service, record.last_job_id)
              ? { ...migration, pending_cutover_sync: true }
              : migration,
        };
      }),
      jellyfin: users.jellyfin.map(summary),
      errors: users.errors,
      template_user_id: store.settings().template_user_id,
    };
  });
  app.post('/api/connections/test', async () => service.connections());
  const overviewInbox = async (request: FastifyRequest) => ({
    inbox: await operationsInbox(
      store,
      service.sourceSnapshots,
      service.destinationSnapshots,
      stripe,
      identities.cachedAttention(),
      discordAuthorityReviews.attentionCount(),
      request.cookies[COOKIE]!,
      service.observedMediaServers(),
    ),
    ...(demo
      ? {}
      : {
          backup_verification: readBackupVerification(
            store,
            process.env.JELLYPORT_BACKUP_VERIFICATION_RECEIPT,
          ),
        }),
  });
  app.get('/api/overview/inbox', async (request) => {
    const status = await overviewInbox(request);
    for (const item of status.inbox) {
      if (!item.last_successful_at) continue;
      if (item.repair === 'emby_history') service.refreshCatalogObservation('emby');
      if (item.repair === 'jellyfin_history') service.refreshCatalogObservation('jellyfin');
    }
    return status;
  });
  app.get<{ Querystring: { fresh?: string } }>('/api/overview', async (request) => {
    const { connections, emby_users, jellyfin_users } = await service.overviewHealth(
      request.query.fresh === '1',
    );
    return {
      counts: {
        emby_users,
        jellyfin_users,
        jobs: store.jobCount(),
      },
      connections,
      recent_jobs: store.jobSummaries({ limit: 6 }).jobs,
      pending_subscriptions: store.subscriptionCount('pending'),
      ...(await overviewInbox(request)),
      demo,
    };
  });
  const followUpSelection = (id: string) => {
    const job = service.getJob(id);
    if (!['migrate', 'migration'].includes(job.kind) || ['queued', 'running'].includes(job.status))
      throw new ServiceError('Wait for the migration to finish before preparing a follow-up.');
    const original = store.migrationSources(job.id);
    if (!original)
      throw new ServiceError(
        'This older operation has no verified source selection. Select the affected Emby accounts in Migrate users.',
      );
    const source_user_ids = remainingMigrationIds(job, original.ids);
    if (!source_user_ids.length)
      throw new ServiceError('No selected accounts need another history transfer.');
    return {
      scope: original.scope,
      bindings: original.bindings,
      selection: {
        source_user_ids,
        use_snapshots: !!job.source_snapshot_ids,
        migration_scope: migrationScope(original.migration_scope, 'watched_only'),
      },
    };
  };
  app.post<{ Body: MigrationRequest }>(
    '/api/migrations/preview',
    { schema: { body: migrationSchema } },
    async (request, reply) => {
      validateSnapshotSelection(request.body);
      if (request.body.preview_id)
        throw new ServiceError('A preview ID can be used only when accepting a ready review.');
      if (request.body.submission_receipt)
        throw new ServiceError('A submission receipt belongs to a reviewed migration submission.');
      if (request.body.source_snapshot_ids)
        throw new ServiceError('Start a new preview to select its source snapshots.');
      const followUpJob = request.body.follow_up_job_id;
      const followUp = followUpJob ? followUpSelection(followUpJob) : undefined;
      if (followUp) {
        const signed = session(request);
        const context = previewContext();
        const { scope, selection } = followUp;
        const selected = new Set(request.body.source_user_ids);
        if (
          selected.size !== selection.source_user_ids.length ||
          !selection.source_user_ids.every((id) => selected.has(id)) ||
          migrationScope(request.body.migration_scope) !== selection.migration_scope ||
          (request.body.use_snapshots ?? false) !== selection.use_snapshots
        )
          throw new ServiceError(
            'The follow-up account selection changed. Start from its Activity report again.',
          );
        await service.verifyFollowUpSource(scope);
        if (!signed || session(request) !== signed)
          throw new JellyfinAuthError('Session ended. Sign in again.', 401);
        if (previewContext() !== context)
          throw new ServiceError(
            'Configuration changed. Open the operation and start a new review.',
          );
      }
      return reply.code(202).send(
        previews.start(
          request.cookies[COOKIE]!,
          previewContext(),
          request.body.source_user_ids,
          migrationScope(request.body.migration_scope),
          request.body.use_snapshots ?? false,
          followUp && followUpJob
            ? (ids, controls) =>
                service.preview(ids, {
                  ...controls,
                  follow_up: { job_id: followUpJob, sources: followUp.bindings },
                })
            : undefined,
        ),
      );
    },
  );
  const previewParams = {
    type: 'object',
    required: ['id'],
    properties: { id: { type: 'string', pattern: '^[a-f0-9-]{36}$' } },
  };
  const unavailablePreview = (reply: FastifyReply) =>
    reply
      .code(404)
      .send({ detail: 'This history preview expired or is unavailable. Start a new preview.' });
  app.get<{ Params: { id: string } }>(
    '/api/migrations/preview/:id',
    { schema: { params: previewParams } },
    async (request, reply) => {
      const value = previews.get(request.cookies[COOKIE]!, previewContext(), request.params.id);
      return value ?? unavailablePreview(reply);
    },
  );
  app.delete<{ Params: { id: string } }>(
    '/api/migrations/preview/:id',
    { schema: { params: previewParams } },
    async (request, reply) =>
      previews.cancel(request.cookies[COOKIE]!, request.params.id)
        ? { canceled: true }
        : unavailablePreview(reply),
  );
  function beginWizardRead(request: FastifyRequest, reply: FastifyReply, previewId: string) {
    const cookie = request.cookies[COOKIE]!;
    const context = previewContext();
    const signed = session(request);
    const reviewed = previews.get(cookie, context, previewId);
    if (reviewed?.status !== 'ready' || !reviewed.preview) {
      unavailablePreview(reply);
      return undefined;
    }
    const retainedSignal = previews.signal(cookie, context, previewId);
    if (!retainedSignal) {
      unavailablePreview(reply);
      return undefined;
    }
    const controller = new AbortController();
    const abort = () => controller.abort();
    request.raw.once('aborted', abort);
    const signal = AbortSignal.any([
      controller.signal,
      retainedSignal,
      AbortSignal.timeout(20_000),
    ]);
    return {
      cookie,
      context,
      reviewed,
      signal,
      guard: () => {
        if (!signed?.authenticated || session(request) !== signed)
          throw new JellyfinAuthError('Sign in again before reviewing account relationships.', 401);
        if (
          signal.aborted ||
          previewContext() !== context ||
          previews.get(cookie, context, previewId)?.status !== 'ready'
        )
          throw new ServiceError(
            'The migration review changed or was canceled. Prepare a new review.',
          );
      },
      fail: (error: unknown) => {
        if (!signed?.authenticated || session(request) !== signed)
          throw new JellyfinAuthError('Sign in again before reviewing account relationships.', 401);
        if (!previews.get(cookie, context, previewId)) return unavailablePreview(reply);
        if (signal.aborted)
          throw new ServiceError('This relationship check timed out or was canceled. Try again.');
        throw error;
      },
      dispose: () => request.raw.removeListener('aborted', abort),
    };
  }
  app.post<{
    Params: { id: string };
    Body: { discord_user_id: string; query?: string; cursor?: string; refresh?: boolean };
  }>(
    '/api/migrations/preview/:id/billing',
    {
      schema: {
        params: previewParams,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['discord_user_id'],
          properties: {
            discord_user_id: { type: 'string', pattern: '^[0-9]{5,22}$' },
            query: { type: 'string', maxLength: 256 },
            cursor: { type: 'string', maxLength: 80, pattern: '^[a-f0-9]{64}:[0-9]{1,8}$' },
            refresh: { type: 'boolean' },
          },
        },
      },
    },
    async (request, reply) => {
      const read = beginWizardRead(request, reply, request.params.id);
      if (!read) return reply;
      try {
        if (!read.reviewed.preview!.users.some((user) => !user.history_only))
          return unavailablePreview(reply);
        if (!store.settings().discord_enabled || !service.bot)
          throw new ServiceError('Connect Discord before reviewing a billing owner.');
        const identity = await service.bot.recipientIdentity(request.body.discord_user_id, false);
        read.guard();
        if (identity.id !== request.body.discord_user_id)
          throw new ServiceError('The Discord owner identity could not be verified.');
        if (request.body.refresh) await stripe.refreshMigrationCustomers(read.signal);
        read.guard();
        const result = stripe.searchMigrationCustomers(
          request.body.discord_user_id,
          request.body.query,
          request.body.cursor,
        );
        reply.header('Cache-Control', 'no-store');
        return result;
      } catch (error) {
        return read.fail(error);
      } finally {
        read.dispose();
      }
    },
  );
  app.post<{
    Params: { id: string };
    Body: { source_user_id: string; target_user_id: string };
  }>(
    '/api/migrations/preview/:id/account',
    {
      schema: {
        params: previewParams,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['source_user_id', 'target_user_id'],
          properties: { source_user_id: id, target_user_id: id },
        },
      },
    },
    async (request, reply) => {
      const read = beginWizardRead(request, reply, request.params.id);
      if (!read) return reply;
      try {
        const user = read.reviewed.preview!.users.find(
          (entry) => entry.source_user_id === request.body.source_user_id,
        );
        const source =
          read.reviewed.preview!.owner_assignment_sources?.[request.body.source_user_id];
        if (!user || user.history_only || user.mapping_id || !source)
          throw new ServiceError('Choose an unmapped, unprotected account from this review.');
        const resolution = await service.reviewMigrationTarget(
          {
            source_user_id: request.body.source_user_id,
            source_username: source.source_username,
            source_server_id: source.server_id,
            target_user_id: request.body.target_user_id,
          },
          read.signal,
        );
        read.guard();
        const token = randomUUID();
        if (
          !previews.retainAttachment(
            read.cookie,
            read.context,
            request.params.id,
            token,
            resolution,
            `account:${request.body.source_user_id}`,
          )
        )
          return unavailablePreview(reply);
        reply.header('Cache-Control', 'no-store');
        return {
          source_user_id: resolution.source_user_id,
          target_user_id: resolution.target_user_id,
          target_username: resolution.target_username,
          review_token: token,
        };
      } catch (error) {
        return read.fail(error);
      } finally {
        read.dispose();
      }
    },
  );
  app.post<{
    Params: { id: string };
    Body: {
      discord_user_id: string;
      billing?: StripeMigrationDraft;
      complimentary?: { account_limit: number };
    };
  }>(
    '/api/migrations/preview/:id/membership',
    {
      schema: {
        params: previewParams,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['discord_user_id'],
          not: { required: ['billing', 'complimentary'] },
          properties: {
            discord_user_id: { type: 'string', pattern: '^[0-9]{5,22}$' },
            complimentary: {
              type: 'object',
              additionalProperties: false,
              required: ['account_limit'],
              properties: { account_limit: { type: 'integer', minimum: 1, maximum: 3 } },
            },
            billing: {
              type: 'object',
              additionalProperties: false,
              required: ['customer_ids', 'price_tiers'],
              properties: {
                customer_ids: {
                  type: 'array',
                  maxItems: 20,
                  uniqueItems: true,
                  items: { type: 'string', pattern: '^cus_[A-Za-z0-9]+$' },
                },
                price_tiers: {
                  type: 'array',
                  maxItems: 20,
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['price_id', 'tier_id'],
                    properties: {
                      price_id: { type: 'string', pattern: '^(price|plan)_[A-Za-z0-9]+$' },
                      tier_id: { type: 'string', minLength: 1, maxLength: 64 },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const read = beginWizardRead(request, reply, request.params.id);
      if (!read) return reply;
      try {
        if (!read.reviewed.preview!.users.some((user) => !user.history_only))
          return unavailablePreview(reply);
        const resolution = await service.reviewMigrationMembership(
          request.body.discord_user_id,
          read.signal,
          request.body.billing,
          request.body.complimentary,
        );
        read.guard();
        const token = randomUUID();
        if (
          !previews.retainAttachment(
            read.cookie,
            read.context,
            request.params.id,
            token,
            resolution,
            `membership:${request.body.discord_user_id}`,
          )
        )
          return unavailablePreview(reply);
        reply.header('Cache-Control', 'no-store');
        return { ...resolution.summary, review_token: token };
      } catch (error) {
        return read.fail(error);
      } finally {
        read.dispose();
      }
    },
  );
  const submissionOwner = (request: FastifyRequest) => {
    const identity = session(request)?.identity;
    const auth = store.authState();
    if (!demo && (!identity || auth?.kind !== 'configured'))
      throw new JellyfinAuthError('Sign in to Jellyport.', 401);
    return createHash('sha256')
      .update(
        JSON.stringify([auth?.kind === 'configured' ? auth.serverId : 'demo', identity?.userId]),
      )
      .digest('hex');
  };
  const migrationDrafts = registerMigrationDrafts(app, store, submissionOwner, (request, id) => {
    if (acceptingPreviews.has(id)) return;
    const task = previews.get(request.cookies[COOKIE]!, previewContext(), id);
    return task?.status === 'ready' ? task.preview : undefined;
  });
  const submissionKey = (owner: string, receipt: string) =>
    createHash('sha256')
      .update(JSON.stringify([owner, receipt]))
      .digest('hex');
  const pendingJobSubmissions = new Map<string, { hash: string; result: Promise<unknown> }>();
  async function submitJob<Result>(
    request: FastifyRequest,
    queue: (guard: () => void, submission?: MigrationSubmission) => Promise<Result>,
    replay: (job: Job) => Result,
  ): Promise<Result> {
    const signed = session(request);
    const guard = () => {
      if (!signed?.authenticated || session(request) !== signed)
        throw new JellyfinAuthError('Sign in again before submitting account work.', 401);
    };
    const receipt = request.headers['x-jellyport-submission'];
    guard();
    if (receipt === undefined) return queue(guard);
    if (typeof receipt !== 'string' || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/.test(receipt))
      throw new ServiceError('The operation submission receipt is invalid.');
    const owner = submissionOwner(request);
    const key = submissionKey(owner, receipt);
    const requestHash = createHash('sha256')
      .update(
        JSON.stringify([request.routeOptions.url, request.body], (_field, value) =>
          value && typeof value === 'object' && !Array.isArray(value)
            ? Object.fromEntries(
                Object.entries(value).sort(([left], [right]) => left.localeCompare(right)),
              )
            : value,
        ),
      )
      .digest('hex');
    const sameRequest = (hash: string) => {
      if (hash !== requestHash)
        throw new JellyfinAuthError(
          'This receipt belongs to a different operation submission.',
          409,
        );
    };
    const previous = store.accountJobSubmission(key) ?? store.migrationSubmission(key);
    if (previous) {
      sameRequest(previous.requestHash);
      return replay(service.getJob(previous.id));
    }
    const pending = pendingJobSubmissions.get(key);
    if (pending) {
      // The same route and payload select the same result type.
      sameRequest(pending.hash);
      const result = (await pending.result) as Result;
      guard();
      return result;
    }
    const result = queue(guard, { key, owner, requestHash });
    pendingJobSubmissions.set(key, { hash: requestHash, result });
    try {
      return await result;
    } finally {
      pendingJobSubmissions.delete(key);
    }
  }
  const accountJob = (
    request: FastifyRequest,
    queue: (guard: () => void, submission?: MigrationSubmission) => Promise<Job>,
  ) => submitJob(request, queue, (job) => job);
  app.get('/api/jobs/receipts/latest', async (request, reply) => {
    const id = store.latestJobSubmission(submissionOwner(request));
    return id
      ? { job_id: id }
      : reply
          .code(404)
          .send({ detail: 'No retained submission was found for this administrator.' });
  });
  app.get<{ Params: { id: string } }>(
    '/api/jobs/receipts/:id',
    {
      schema: { params: previewParams },
    },
    async (request, reply) => {
      const key = submissionKey(submissionOwner(request), request.params.id);
      const found = store.accountJobSubmission(key) ?? store.migrationSubmission(key);
      return found
        ? { job_id: found.id }
        : reply
            .code(404)
            .send({ detail: 'No retained operation matches that submission receipt.' });
    },
  );
  app.get('/api/migrations/receipts/latest', async (request, reply) => {
    const id = store.latestMigrationSubmission(submissionOwner(request));
    return id
      ? { job_id: id }
      : reply
          .code(404)
          .send({ detail: 'No retained migration submission was found for this administrator.' });
  });
  app.get<{ Params: { id: string } }>(
    '/api/migrations/receipts/:id',
    { schema: { params: previewParams } },
    async (request, reply) => {
      const found = store.migrationSubmission(
        submissionKey(submissionOwner(request), request.params.id),
      );
      return found
        ? { job_id: found.id }
        : reply
            .code(404)
            .send({ detail: 'No retained operation matches that submission receipt.' });
    },
  );
  app.post<{ Body: MigrationRequest }>(
    '/api/migrations',
    { schema: { body: migrationSchema } },
    async (request, reply) => {
      if (request.body.follow_up_job_id)
        throw new ServiceError('Prepare a fresh follow-up review before starting the migration.');
      const receipt = request.body.submission_receipt;
      if (receipt && receipt !== request.body.preview_id)
        throw new ServiceError('The migration receipt must match the approved review.');
      const owner = receipt || request.body.preview_id ? submissionOwner(request) : undefined;
      const submission =
        receipt && owner
          ? {
              key: submissionKey(owner, receipt),
              owner,
              requestHash: createHash('sha256').update(JSON.stringify(request.body)).digest('hex'),
            }
          : undefined;
      if (submission) {
        if (store.accountJobSubmission(submission.key))
          return reply
            .code(409)
            .send({ detail: 'This receipt belongs to a different operation submission.' });
        const existing = store.migrationSubmission(submission.key);
        if (existing) {
          if (existing.requestHash !== submission.requestHash)
            return reply
              .code(409)
              .send({ detail: 'This receipt belongs to a different reviewed submission.' });
          return reply.code(202).send(service.getJob(existing.id));
        }
      }
      validateSnapshotSelection(request.body);
      if (request.body.use_snapshots && !request.body.source_snapshot_ids)
        throw new ServiceError('Review source snapshots before starting the migration.');
      const reviewed = request.body.preview_id
        ? previews.get(request.cookies[COOKIE]!, previewContext(), request.body.preview_id)
        : undefined;
      const approvalSession = session(request);
      const approvalContext = previewContext();
      let reviewedMemberships: Record<string, ReviewedMigrationMembership> | undefined;
      if (request.body.membership_review_tokens) {
        if (!reviewed?.preview || reviewed.status !== 'ready')
          throw new ServiceError('Prepare a migration review before resolving membership.');
        reviewedMemberships = Object.create(null) as Record<string, ReviewedMigrationMembership>;
        for (const [owner, token] of Object.entries(request.body.membership_review_tokens)) {
          const resolution = previews.attachment<ReviewedMigrationMembership>(
            request.cookies[COOKIE]!,
            approvalContext,
            reviewed.id,
            token,
          );
          if (!resolution || resolution.summary?.discord_user_id !== owner)
            throw new ServiceError(
              'This membership review expired or belongs to a different owner. Refresh the review.',
            );
          reviewedMemberships[owner] = resolution;
        }
      }
      let reviewedTargets: Record<string, ReviewedMigrationTarget> | undefined;
      if (request.body.account_review_tokens) {
        if (!reviewed?.preview || reviewed.status !== 'ready')
          throw new ServiceError('Prepare a migration review before linking media accounts.');
        reviewedTargets = Object.create(null) as Record<string, ReviewedMigrationTarget>;
        for (const [sourceId, token] of Object.entries(request.body.account_review_tokens)) {
          const resolution = previews.attachment<ReviewedMigrationTarget>(
            request.cookies[COOKIE]!,
            approvalContext,
            reviewed.id,
            token,
          );
          if (
            !request.body.source_user_ids.includes(sourceId) ||
            !resolution ||
            resolution.source_user_id !== sourceId ||
            !resolution.target_user_id ||
            !resolution.target_server_id
          )
            throw new ServiceError(
              'This account link review expired or belongs to a different source. Review its destination again.',
            );
          reviewedTargets[sourceId] = resolution;
        }
      }
      const manualOwners: Record<
        string,
        Omit<ReviewedHouseholdAccount, 'discord_username'>
      > = Object.create(null);
      if (request.body.membership_slots) {
        if (!reviewed?.preview || reviewed.status !== 'ready')
          throw new ServiceError('Prepare a migration review before assigning account slots.');
        for (const [sourceId, slot] of Object.entries(request.body.membership_slots)) {
          const user = reviewed.preview.users.find((entry) => entry.source_user_id === sourceId);
          const source = reviewed.preview.owner_assignment_sources?.[sourceId];
          const recipient = request.body.discord_recipients?.[sourceId];
          if (
            !request.body.source_user_ids.includes(sourceId) ||
            !user ||
            user.history_only ||
            reviewed.preview.history_only_targets?.[sourceId] ||
            !Object.hasOwn(reviewed.preview.owner_assignment_sources ?? {}, sourceId) ||
            !Object.hasOwn(request.body.discord_recipients ?? {}, sourceId) ||
            !source ||
            !recipient
          )
            throw new ServiceError(
              'Choose an owner and account slot for an unprotected account in this review.',
            );
          manualOwners[sourceId] = { ...source, discord_user_id: recipient, slot };
        }
      }
      const manualApproval = Object.keys(manualOwners).length > 0;
      const guardMigrationApproval = () => {
        if (!approvalSession?.authenticated || session(request) !== approvalSession)
          throw new JellyfinAuthError('Sign in again before approving the migration.', 401);
        if (
          !reviewed ||
          previews.get(request.cookies[COOKIE]!, approvalContext, reviewed.id)?.status !==
            'ready' ||
          previewContext() !== approvalContext
        )
          throw new ServiceError(
            'This migration review changed or was canceled. Prepare a new review.',
          );
      };
      let acceptedScope = migrationScope(request.body.migration_scope);
      let mappingRevisions = request.body.mapping_revisions;
      let previewTiming;
      let reviewedDestinations: Parameters<Service['migrateUsers']>[12];
      if (request.body.preview_id) {
        if (
          reviewed?.status !== 'ready' ||
          !reviewed.preview ||
          reviewed.finished_at === undefined ||
          reviewed.elapsed_ms === undefined
        )
          throw new ServiceError(
            'This migration review expired or is unavailable. Prepare a new review.',
          );
        const preview = reviewed.preview;
        if (!preview.source_server_id)
          throw new ServiceError('The reviewed Emby server is unavailable. Prepare a new review.');
        if (preview.follow_up_job_id) {
          const original = followUpSelection(preview.follow_up_job_id);
          if (
            original.selection.migration_scope !== preview.migration_scope ||
            original.selection.use_snapshots !== Boolean(preview.source_snapshot_ids) ||
            original.selection.source_user_ids.length !== preview.users.length ||
            preview.users.some(({ source_user_id, source_username }) => {
              const binding = original.bindings[source_user_id];
              return (
                !original.selection.source_user_ids.includes(source_user_id) ||
                binding?.user_id !== source_user_id ||
                binding.server_id !== preview.source_server_id ||
                binding.username !== source_username
              );
            })
          )
            throw new ServiceError(
              'The original migration selection changed. Open its operation and start a new follow-up.',
            );
        }
        const reviewedScope = migrationScope(preview.migration_scope, 'watched_only');
        if (request.body.migration_scope !== undefined && acceptedScope !== reviewedScope)
          throw new ServiceError(
            'The migration scope differs from this review. Prepare a new review.',
          );
        acceptedScope = reviewedScope;
        const exactRecord = (
          expected: Record<string, string | null> | undefined,
          actual: Record<string, string | null> | undefined,
        ) =>
          Object.keys(expected ?? {}).length === Object.keys(actual ?? {}).length &&
          Object.entries(expected ?? {}).every(
            ([key, value]) => Object.hasOwn(actual ?? {}, key) && actual![key] === value,
          );
        const expectedRevisions = Object.fromEntries(
          preview.users.map((user) => [user.source_user_id, user.mapping_revision ?? null]),
        );
        if (
          preview.users.length !== request.body.source_user_ids.length ||
          preview.users.some(
            (user, index) => user.source_user_id !== request.body.source_user_ids[index],
          ) ||
          !exactRecord(preview.source_snapshot_ids, request.body.source_snapshot_ids) ||
          (mappingRevisions && !exactRecord(expectedRevisions, mappingRevisions))
        )
          throw new ServiceError(
            'The migration selection differs from this review. Prepare a new review.',
          );
        mappingRevisions = expectedRevisions;
        reviewedDestinations = Object.fromEntries(
          preview.users.map((user) => [
            user.source_user_id,
            {
              server_id: preview.destination_server_id,
              target_user_id: user.target_user_id,
              username: user.username,
              source_username: user.source_username,
            },
          ]),
        );
        previewTiming = {
          preview_id: reviewed.id,
          started_at: reviewed.started_at,
          finished_at: reviewed.finished_at,
          elapsed_ms: reviewed.elapsed_ms,
          user_count: preview.users.length,
        };
      }
      if (reviewed && acceptingPreviews.has(reviewed.id))
        throw new ServiceError('This migration review is already being accepted.');
      if (reviewed) acceptingPreviews.add(reviewed.id);
      try {
        const migrationArguments: Parameters<Service['migrateUsers']> = [
          request.body.source_user_ids,
          request.body.discord_recipients,
          mappingRevisions,
          acceptedScope,
          request.body.source_snapshot_ids,
          previewTiming,
          reviewed?.preview?.history_only_targets,
          reviewed?.preview?.household_targets,
        ];
        if (manualApproval) migrationArguments[8] = manualOwners;
        if (reviewed) migrationArguments[9] = guardMigrationApproval;
        if (reviewedMemberships) migrationArguments[10] = reviewedMemberships;
        if (reviewedTargets) migrationArguments[11] = reviewedTargets;
        if (reviewedDestinations) migrationArguments[12] = reviewedDestinations;
        if (submission) migrationArguments[13] = submission;
        if (reviewed?.preview) migrationArguments[14] = reviewed.preview.source_server_id;
        if (reviewed?.preview?.follow_up_job_id)
          migrationArguments[15] = reviewed.preview.follow_up_job_id;
        if (request.body.link_owners_only) {
          if (!reviewed?.preview || reviewedMemberships)
            throw new ServiceError(
              'Open a migration preview to link owners without billing changes.',
            );
          migrationArguments[16] = true;
          migrationArguments[17] = Object.fromEntries(
            reviewed.preview.users.flatMap((user) =>
              user.suggested_owner ? [[user.source_user_id, user.suggested_owner]] : [],
            ),
          );
        }
        const job = await service.migrateUsers(...migrationArguments);
        if (owner && reviewed && !submission) migrationDrafts.remove(owner, reviewed.id);
        // The duration is now copied into the durable job; release session-owned review data.
        if (reviewed) previews.cancel(request.cookies[COOKIE]!, reviewed.id);
        return reply.code(202).send(job);
      } finally {
        if (reviewed) acceptingPreviews.delete(reviewed.id);
      }
    },
  );
  app.post<{ Body: AccountRequest }>(
    '/api/accounts',
    { schema: { body: accountSchema } },
    async (request, reply) => {
      const read = workflowRequest(request, reply);
      try {
        return reply.code(202).send(
          await accountJob(request, (guard, submission) =>
            service.createAccount(
              request.body.username,
              request.body.discord_user_id ?? undefined,
              () => {
                guard();
                read.guard();
              },
              read.signal,
              submission,
              request.body.expected_discord_username,
            ),
          ),
        );
      } catch (error) {
        return read.fail(error);
      } finally {
        read.dispose();
      }
    },
  );
  app.post<{ Body: AccountRequest }>(
    '/api/accounts/review',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['username'],
          properties: {
            username: accountFields.username,
            expected_discord_username: expectedDiscordUsername,
            discord_user_id: { type: 'string', pattern: '^[0-9]{5,22}$' },
          },
        },
      },
    },
    async (request, reply) => {
      const read = workflowRequest(request, reply);
      try {
        return await service.reviewAccountCreation(request.body, read.guard, read.signal);
      } catch (error) {
        return read.fail(error);
      } finally {
        read.dispose();
      }
    },
  );
  app.post<{ Body: CloneAccountsInput }>(
    '/api/accounts/clone/review',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['source_user_id', 'expected_source_username', 'accounts'],
          properties: {
            source_user_id: id,
            expected_source_username: { type: 'string', minLength: 1, maxLength: 256 },
            accounts: {
              type: 'array',
              minItems: 1,
              maxItems: 10,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['username', 'family'],
                properties: {
                  username: accountFields.username,
                  family: { type: 'boolean' },
                  owner_name: { type: 'string', maxLength: 120 },
                  notes: { type: 'string', maxLength: 2000 },
                },
              },
            },
          },
        },
      },
    },
    async (request) => {
      const owner = request.cookies[COOKIE]!;
      const original = session(request);
      const context = cloneContext();
      const review = await service.reviewCloneAccounts(request.body);
      if (!original?.authenticated || session(request) !== original || cloneContext() !== context)
        throw new ServiceError(
          'The administrator session or settings changed. Prepare a new clone review.',
        );
      return cloneReviews.save(owner, context, review);
    },
  );
  app.post<{ Body: { review_id: string } }>(
    '/api/accounts/clone',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['review_id'],
          properties: { review_id: snapshotId },
        },
      },
    },
    async (request, reply) => {
      const job = await accountJob(request, async (guard, submission) => {
        const context = cloneContext();
        const reviewed = cloneReviews.take(
          request.cookies[COOKIE]!,
          context,
          request.body.review_id,
        );
        return service.cloneAccounts(
          reviewed,
          () => {
            guard();
            if (cloneContext() !== context)
              throw new ServiceError('Settings changed. Prepare a new clone review.');
          },
          submission,
        );
      });
      return reply.code(202).send(job);
    },
  );
  app.post<{ Body: Parameters<Service['renameAccount']>[0] }>(
    '/api/accounts/rename',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['user_id', 'expected_username', 'username'],
          properties: {
            user_id: id,
            expected_username: { type: 'string', minLength: 1, maxLength: 256 },
            username: accountFields.username,
          },
        },
      },
    },
    async (request) => service.renameAccount(request.body),
  );
  app.get<{ Querystring: { user_id: string } }>(
    '/api/accounts/rename/recovery',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          required: ['user_id'],
          properties: { user_id: id },
        },
      },
    },
    async (request) => service.renameAccountRecovery(request.query.user_id),
  );
  app.post<{ Params: { job_id: string }; Body: { source_user_id: string } }>(
    '/api/jobs/:job_id/continue',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['source_user_id'],
          properties: { source_user_id: id },
        },
      },
    },
    async (request, reply) => {
      const read = workflowRequest(request, reply, 60_000);
      try {
        return reply
          .code(202)
          .send(
            await service.continueMigration(
              request.params.job_id,
              request.body.source_user_id,
              submissionOwner(request),
              read.guard,
              read.signal,
            ),
          );
      } catch (error) {
        return read.fail(error);
      } finally {
        read.dispose();
      }
    },
  );
  app.get<{ Querystring: { username: string } }>(
    '/api/accounts/recovery',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          required: ['username'],
          properties: { username: accountFields.username },
        },
      },
    },
    async (request) => service.recoveryInfo(request.query.username),
  );
  app.post<{ Body: RecoveryRequest }>(
    '/api/accounts/recover',
    {
      schema: {
        body: {
          ...accountSchema,
          required: ['username', 'target_user_id'],
          properties: { ...accountFields, target_user_id: id },
        },
      },
    },
    async (request, reply) =>
      reply
        .code(202)
        .send(
          await accountJob(request, (guard, submission) =>
            service.recoverAccount(
              request.body.username,
              request.body.target_user_id,
              request.body.discord_user_id ?? undefined,
              guard,
              submission,
            ),
          ),
        ),
  );
  const jobFilters = {
    query: { type: 'string', maxLength: 256 },
    status: {
      type: 'string',
      enum: ['all', 'active', 'completed', 'partial', 'failed', 'canceled'],
    },
  };
  app.get<{ Querystring: { query?: string; status?: string; limit?: string; offset?: string } }>(
    '/api/jobs',
    {
      schema: {
        querystring: {
          type: 'object',
          properties: {
            ...jobFilters,
            limit: { type: 'string', pattern: '^(?:[1-9][0-9]?|100)$' },
            offset: { type: 'string', pattern: '^(?:0|[1-9][0-9]{0,14})$' },
          },
        },
      },
    },
    async (request) => ({
      ...store.jobSummaries({
        query: request.query.query,
        status: request.query.status,
        limit: Number(request.query.limit ?? 25),
        offset: Number(request.query.offset ?? 0),
      }),
      active: store.activeJobCount(),
      overall: store.jobCount(),
    }),
  );
  app.get('/api/jobs/live', async () => ({
    cutover: cutoverProgress(service),
    active: store.jobSummaries({ status: 'active', limit: 12 }).jobs,
    active_count: store.activeJobCount(),
    recent: store.jobSummaries({ limit: 6 }).jobs,
    total: store.jobCount(),
    // Comparing this token lets Activity refresh after updates outside its visible page.
    revision: store.jobSummaryRevision(),
  }));
  app.get<{ Querystring: { query?: string; status?: string } }>(
    '/api/jobs/cleanup-review',
    { schema: { querystring: { type: 'object', properties: jobFilters } } },
    async (request) => {
      const { query, status } = request.query;
      const filtered = !!query?.trim() || (!!status && status !== 'all');
      const review = (filter: { query?: string; status?: string }) =>
        store
          .jobSummaries({ ...filter, limit: 1001, oldestFirst: true })
          .jobs.map(({ id, status, created_at, updated_at, finished_at }) => ({
            id,
            status,
            created_at,
            updated_at,
            finished_at,
          }));
      const all = review({});
      return { all, filtered: filtered ? review({ query, status }) : all };
    },
  );
  app.get('/api/jobs/retention', async () => service.jobRetentionStatus());
  app.put<{ Body: { retention_days: number } }>(
    '/api/jobs/retention',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['retention_days'],
          properties: { retention_days: { type: 'integer', minimum: 0, maximum: 3650 } },
        },
      },
    },
    async (request) => {
      if (demo) throw new ServiceError('Demo settings are read-only.');
      return service.setJobRetention(request.body.retention_days);
    },
  );
  app.post<{ Body: { job_ids: string[] } }>(
    '/api/jobs/cleanup',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['job_ids'],
          properties: {
            job_ids: {
              type: 'array',
              minItems: 1,
              maxItems: 1000,
              uniqueItems: true,
              items: {
                type: 'string',
                minLength: 1,
                maxLength: 128,
                pattern: '^[A-Za-z0-9_-]+$',
              },
            },
          },
        },
      },
    },
    async (request) => service.clearJobHistory(request.body.job_ids),
  );
  app.post<{ Params: { job_id: string }; Body: { username: string } }>(
    '/api/jobs/:job_id/resend',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['username'],
          properties: { username: { type: 'string', minLength: 1, maxLength: 256 } },
        },
      },
    },
    async (request) => {
      await service.resendCredentials(request.params.job_id, request.body.username);
      return { id: request.params.job_id };
    },
  );
  app.get<{ Params: { job_id: string } }>('/api/jobs/:job_id', async (request) => {
    const job = service.getJob(request.params.job_id);
    const resend = service.resendCandidates(job);
    return {
      ...job,
      ...(!['queued', 'running'].includes(job.status)
        ? {
            results: job.results.map((result) => ({
              ...result,
              ...(result.discord_delivery === 'failed' && resend.has(result.username)
                ? { can_resend: true }
                : {}),
              ...(service.canContinueMigration(job, result) ? { can_continue: true } : {}),
            })),
            migration_actions: migrationActions(job, store),
            credential_availability: store.jobCredentialAvailability(
              job.id,
              request.cookies[COOKIE]!,
            ),
          }
        : {}),
    };
  });
  app.get<{ Params: { job_id: string } }>(
    '/api/jobs/:job_id/summary',
    async (request, reply) =>
      store.jobSummary(request.params.job_id) ??
      reply.code(404).send({ detail: 'Operation unavailable.' }),
  );
  app.get<{ Params: { job_id: string } }>('/api/jobs/:job_id/follow-up', async (request) => {
    return followUpSelection(request.params.job_id).selection;
  });
  app.post<{ Params: { job_id: string } }>('/api/jobs/:job_id/cancel', async (request) => {
    const job = await service.cancelJob(request.params.job_id);
    return { ...job, migration_actions: migrationActions(job, store) };
  });
  app.post<{ Params: { job_id: string }; Body?: { recoverable?: boolean } }>(
    '/api/jobs/:job_id/credentials',
    async (request) => {
      const job = service.getJob(request.params.job_id);
      if (service.sendingCredentials.has(job.id))
        throw new ServiceError('Wait for private delivery to finish, then open the credentials.');
      if (['queued', 'running'].includes(job.status))
        throw new ServiceError('Wait for the job to finish before revealing its credentials.');
      return {
        credentials:
          request.body?.recoverable === true
            ? store.revealCredentials(job.id, request.cookies[COOKIE]!)
            : store.takeCredentials(job.id),
      };
    },
  );
  app.delete<{ Params: { job_id: string } }>(
    '/api/jobs/:job_id/credentials/receipt',
    async (request) => {
      store.consumeCredentialReceipt(request.params.job_id, request.cookies[COOKIE]!);
      return { consumed: true };
    },
  );
  app.get<{ Params: { job_id: string } }>('/api/jobs/:job_id/messages', async (request, reply) => {
    const job = service.getJob(request.params.job_id);
    reply.header('Cache-Control', 'no-store');
    return {
      messages: store
        .botMessages(job.id)
        .map(
          ({
            content: _privateBody,
            delivery_authority: _authority,
            delivery_server: _server,
            ...message
          }) => message,
        ),
    };
  });
  const publicSubscription = (event: Awaited<ReturnType<Service['applySubscription']>>) => {
    const {
      stripe_entitlement: _privateEvidence,
      stripe_price_review_revision: _privateReviewRevision,
      discord_authority: _authority,
      role_expiry_revision: _roleExpiry,
      role_access_attempted: attempted,
      ...summary
    } = event;
    if (event.source === 'mee6_roles' && event.status === 'failed' && attempted !== undefined)
      return { ...summary, role_review_action: attempted ? 'member' : 'refresh' };
    return summary;
  };
  app.get('/api/subscriptions', async () => ({
    events: store.subscriptions().map(publicSubscription),
  }));
  app.get('/api/memberships', async () => ({ memberships: service.listMemberships() }));
  app.get<{ Params: { id: string } }>(
    '/api/memberships/:id/timeline',
    {
      schema: {
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string', pattern: '^[0-9]{5,22}$' } },
        },
      },
    },
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      return householdTimeline(service, stripe, request.params.id);
    },
  );
  const workflowInputSchema = {
    type: 'object',
    additionalProperties: false,
    required: ['discord_user_id', 'access_mode', 'provision_jellyfin'],
    properties: {
      discord_user_id: { type: 'string', pattern: '^[0-9]{5,22}$' },
      access_mode: { type: 'string', enum: ['subscription', 'complimentary'] },
      stripe_price_review_event_id: { type: 'string', pattern: '^stripe-[a-f0-9]{64}$' },
      provision_jellyfin: { type: 'boolean' },
      tier_id: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$' },
      account_limit: { type: 'integer', minimum: 1, maximum: 3 },
      expected_revision: { type: 'string', maxLength: 128 },
    },
  };
  const workflowGuard = (request: FastifyRequest, context: string) => {
    const signed = session(request);
    return () => {
      if (!signed?.authenticated || session(request) !== signed)
        throw new JellyfinAuthError('Sign in again before confirming account changes.', 401);
      if (previewContext() !== context)
        throw new ServiceError('Configuration changed. Check this account workflow again.');
    };
  };
  function workflowRequest(request: FastifyRequest, reply: FastifyReply, timeout = 20_000) {
    const context = previewContext();
    const authorize = workflowGuard(request, context);
    const controller = new AbortController();
    const abort = () => controller.abort();
    const close = () => {
      if (!reply.raw.writableEnded) controller.abort();
    };
    request.raw.once('aborted', abort);
    reply.raw.once('close', close);
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(timeout)]);
    return {
      context,
      signal,
      guard: () => {
        authorize();
        signal.throwIfAborted();
      },
      fail: (error: unknown): never => {
        authorize();
        if (signal.aborted)
          throw new ServiceError(
            'This account check timed out or was canceled. Check the connection and try again.',
          );
        throw error;
      },
      dispose: () => {
        request.raw.removeListener('aborted', abort);
        reply.raw.removeListener('close', close);
      },
    };
  }
  app.post<{ Body: MembershipWorkflowInput }>(
    '/api/memberships/workflow/review',
    { schema: { body: workflowInputSchema } },
    async (request, reply) => {
      const read = workflowRequest(request, reply);
      try {
        const reviewed = await service.reviewMembershipWorkflow(
          request.body,
          read.guard,
          read.signal,
        );
        read.guard();
        return {
          ...reviewed.summary,
          ...workflowReviews.save(request.cookies[COOKIE]!, read.context, reviewed),
        };
      } catch (error) {
        return read.fail(error);
      } finally {
        read.dispose();
      }
    },
  );
  app.post<{ Body: { review_token: string } }>(
    '/api/memberships/workflow/accept',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['review_token'],
          properties: { review_token: { type: 'string', format: 'uuid' } },
        },
      },
    },
    async (request, reply) => {
      type Result = { job: Job | null };
      const result = await submitJob<Result>(
        request,
        async (_authorize, submission) => {
          const read = workflowRequest(request, reply);
          try {
            const reviewed = workflowReviews.take(
              request.cookies[COOKIE]!,
              read.context,
              request.body.review_token,
            );
            return await service.applyMembershipWorkflow(
              reviewed,
              read.guard,
              read.signal,
              submission,
            );
          } catch (error) {
            return read.fail(error);
          } finally {
            read.dispose();
          }
        },
        (job) => ({ job }),
      );
      return reply.code(result.job ? 202 : 200).send(result);
    },
  );
  app.post<{ Body: Parameters<Service['saveAccountProfile']>[0] }>(
    '/api/account-profiles',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['kind', 'user_id', 'family', 'owner_name', 'notes', 'expected_revision'],
          properties: {
            kind: { type: 'string', enum: ['emby', 'jellyfin'] },
            user_id: id,
            family: { type: 'boolean' },
            owner_name: { type: 'string', maxLength: 120 },
            notes: { type: 'string', maxLength: 2000 },
            expected_revision: { type: 'string', maxLength: 128 },
          },
        },
      },
    },
    async (request) => service.saveAccountProfile(request.body),
  );
  const accountAccessProperties = {
    kind: { type: 'string', enum: ['emby', 'jellyfin'] },
    user_id: id,
    disabled: { type: 'boolean' },
    expected_username: { type: 'string', minLength: 1, maxLength: 256 },
    expected_profile_revision: { type: 'string', maxLength: 128 },
  };
  app.post<{ Body: Parameters<Service['setAccountAccess']>[0] }>(
    '/api/accounts/access',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: Object.keys(accountAccessProperties),
          properties: accountAccessProperties,
        },
      },
    },
    async (request) => service.setAccountAccess(request.body),
  );
  app.post<{ Body: HouseholdAccessInput }>(
    '/api/accounts/access/review',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: [...Object.keys(accountAccessProperties), 'expected_discord_user_id'],
          properties: {
            ...accountAccessProperties,
            expected_discord_user_id: { type: 'string', pattern: '^[0-9]{5,22}$' },
          },
        },
      },
    },
    async (request, reply) => {
      const read = workflowRequest(request, reply);
      try {
        const review = await abortable(
          service.reviewHouseholdAccess(request.body, read.guard, read.signal),
          read.signal,
        );
        read.guard();
        return {
          ...review.summary,
          ...householdAccessReviews.save(request.cookies[COOKIE]!, read.context, review),
        };
      } catch (error) {
        return read.fail(error);
      } finally {
        read.dispose();
      }
    },
  );
  app.post<{ Body: { review_token: string } }>(
    '/api/accounts/access/accept',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['review_token'],
          properties: { review_token: { type: 'string', format: 'uuid' } },
        },
      },
    },
    async (request, reply) => {
      const read = workflowRequest(request, reply);
      try {
        read.guard();
        const review = householdAccessReviews.take(
          request.cookies[COOKIE]!,
          read.context,
          request.body.review_token,
        );
        return await service.applyHouseholdAccess(review, read.guard, read.signal);
      } catch (error) {
        if (error instanceof ServiceError) throw error;
        return read.fail(error);
      } finally {
        read.dispose();
      }
    },
  );
  app.get('/api/user-directory', async () => organization.directory());
  app.get('/api/discord/tag-roles', async () => organization.listTagRoles());
  app.post('/api/discord/tags/preview', async (request) =>
    organization.preview(request.cookies[COOKIE]!, workflowGuard(request, previewContext())),
  );
  app.post<{ Body: { token: string } }>(
    '/api/discord/tags/apply',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['token'],
          properties: { token: { type: 'string', format: 'uuid' } },
        },
      },
    },
    async (request) =>
      organization.apply(
        request.body.token,
        request.cookies[COOKIE]!,
        workflowGuard(request, previewContext()),
      ),
  );
  app.post<{
    Body: { discord_user_id: string; jellyfin_user_id: string; membership_slot?: number };
  }>(
    '/api/accounts/link',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['discord_user_id', 'jellyfin_user_id'],
          properties: {
            discord_user_id: { type: 'string', pattern: '^[0-9]{5,22}$' },
            jellyfin_user_id: id,
            membership_slot: { type: 'integer', minimum: 1, maximum: 3 },
          },
        },
      },
    },
    async (request) =>
      service.linkExistingAccount(
        request.body.discord_user_id,
        request.body.jellyfin_user_id,
        request.body.membership_slot,
      ),
  );
  app.post<{ Body: Parameters<Service['setMembershipAccess']>[0] }>(
    '/api/memberships/access',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['discord_user_id', 'access_mode'],
          properties: {
            discord_user_id: { type: 'string', pattern: '^[0-9]{5,22}$' },
            access_mode: { type: 'string', enum: ['subscription', 'complimentary'] },
            provision_jellyfin: { type: 'boolean' },
            account_limit: { type: 'integer', minimum: 1, maximum: 3 },
            tier_id: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$' },
            expected_revision: id,
          },
        },
      },
    },
    async (request) => service.setMembershipAccess(request.body),
  );
  app.post<{
    Body: {
      discord_user_id: string;
      tier_id: string;
      expected_revision?: string;
      expected_account_limit?: number;
      expected_usernames?: string[];
      provision_jellyfin?: boolean;
    };
  }>(
    '/api/memberships/provision',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['discord_user_id', 'tier_id'],
          properties: {
            discord_user_id: { type: 'string', pattern: '^[0-9]{5,22}$' },
            tier_id: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$' },
            expected_revision: id,
            expected_account_limit: { type: 'integer', minimum: 1, maximum: 3 },
            provision_jellyfin: { type: 'boolean' },
            expected_usernames: {
              type: 'array',
              minItems: 0,
              maxItems: 3,
              items: { type: 'string', minLength: 1, maxLength: 64 },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const input = request.body;
      if ((input.expected_account_limit === undefined) !== (input.expected_usernames === undefined))
        throw new ServiceError(
          'Review both the account allowance and account names before applying.',
        );
      if (input.provision_jellyfin !== undefined && input.expected_account_limit === undefined)
        throw new ServiceError(
          'Review the account allowance and names before changing Jellyfin provisioning.',
        );
      const job = await accountJob(request, (authorize, submission) =>
        service.provisionMembership(
          input.discord_user_id,
          input.tier_id,
          input.expected_revision,
          input.expected_account_limit === undefined
            ? undefined
            : {
                account_limit: input.expected_account_limit,
                usernames: input.expected_usernames!,
                provision_jellyfin: input.provision_jellyfin,
              },
          undefined,
          undefined,
          undefined,
          { authorize, submission },
        ),
      );
      return reply.code(202).send(job);
    },
  );
  app.post<{ Params: { event_id: string } }>(
    '/api/subscriptions/:event_id/apply',
    async (request) => publicSubscription(await service.applySubscription(request.params.event_id)),
  );
  app.post<{ Params: { event_id: string } }>(
    '/api/subscriptions/:event_id/ignore',
    async (request) =>
      publicSubscription(await service.ignoreSubscription(request.params.event_id)),
  );
  registerMigrationPlan(app, service, submissionOwner, workflowRequest);
  registerLifecycle(app, service, workflowRequest);
  registerSetupPaths(app, service, workflowRequest);
  registerUserMappingRoutes(app);
  registerDiscordMemberRoutes(app);
  registerDiscordSetup(app, workflowRequest);
  registerAccountRoleRoutes(app);
  registerStripeRoutes(
    app,
    stripe,
    demo,
    discordAuthorityReviews,
    priceReviews,
    (request) => {
      if (!session(request)?.authenticated || !request.cookies[COOKIE])
        throw new JellyfinAuthError('Sign in again to review Stripe price changes.', 401);
      return request.cookies[COOKIE];
    },
    async () => {
      if (!service.bot?.listSubscriberRoles)
        throw new ServiceError('Connect the Discord bot before choosing cleanup roles.');
      return service.bot.listSubscriberRoles();
    },
  );
  registerIdentityReviewRoutes(app, identities, (request) => {
    const original = session(request);
    return () => {
      if (!original?.authenticated || session(request) !== original)
        throw new JellyfinAuthError('Sign in again before approving identity links.', 401);
    };
  });
  app.post<{
    Body: {
      role_id: string;
      role_revision: string;
      user_ids: string[];
      sections: import('./role-parameters.js').RoleSection[];
    };
  }>(
    '/api/account-roles/apply',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['role_id', 'role_revision', 'user_ids', 'sections'],
          properties: {
            role_id: id,
            role_revision: id,
            user_ids: { type: 'array', minItems: 1, maxItems: 100, uniqueItems: true, items: id },
            sections: {
              type: 'array',
              minItems: 1,
              maxItems: 3,
              uniqueItems: true,
              items: { type: 'string', enum: ['policy', 'configuration', 'display'] },
            },
          },
        },
      },
    },
    async (request) => {
      if (demo) throw new ServiceError('Demo account roles are read-only.');
      return accountJob(request, (guard, submission) =>
        service.applyRole(
          request.body.role_id,
          request.body.role_revision,
          request.body.user_ids,
          request.body.sections,
          guard,
          submission,
        ),
      );
    },
  );
  const staticDir = resolve(options.staticDir ?? 'dist/client');
  if (existsSync(resolve(staticDir, 'index.html'))) {
    await app.register(staticFiles, { root: staticDir, index: false });
    app.get('/', (_request, reply) => reply.sendFile('index.html'));
  } else {
    app.get('/', (_request, reply) =>
      reply.code(503).send({
        detail:
          'Build the React interface with npm run build, or use npm run dev:ui during development.',
      }),
    );
  }
  let closing = false;
  const pairedForUpkeep = () => !closing && !demo && store.authState()?.kind === 'configured';
  const stopMaintenance = startPeriodicUpkeep(5 * 60_000, [
    async () => {
      store.purgeExpired();
      for (const [sid, value] of sessions)
        if (value.expires <= Date.now()) {
          removeSession(sid);
          await revoke(value);
        }
    },
    async () => {
      if (pairedForUpkeep()) await service.reconcileMemberships();
    },
    async () => {
      if (pairedForUpkeep()) await reconcileLifecycle(service, pairedForUpkeep);
    },
    async () => {
      if (pairedForUpkeep()) await scheduleCatchUp(service);
    },
    async () => {
      if (pairedForUpkeep()) await organization.reconcile();
    },
  ]);
  const stripePolling = setInterval(() => {
    if (!demo && store.authState()?.kind === 'configured' && stripe.status().sync_enabled)
      void stripe.sync().catch(() => {});
  }, 15 * 60_000);
  stripePolling.unref();
  const roleCleanupPolling = setInterval(() => {
    if (!demo && store.authState()?.kind === 'configured')
      void stripe.reconcileRoleCleanup().catch(() => {});
  }, 5 * 60_000);
  roleCleanupPolling.unref();
  const retention = setInterval(() => {
    try {
      if (closing || demo || store.authState()?.kind !== 'configured') return;
      // The worker is synchronous and bounded, so ticks cannot overlap. It reports
      // aggregate failures through its status without logging private report data.
      service.runJobRetention();
      store.pruneBotMessages();
    } catch {
      app.log.warn('Activity retention could not run; it will retry on the next scheduled tick.');
    }
  }, 60000);
  retention.unref();
  app.addHook('onClose', async () => {
    closing = true;
    clearInterval(retention);
    const maintenanceStopped = stopMaintenance();
    clearInterval(stripePolling);
    clearInterval(roleCleanupPolling);
    await workflowReadiness.close();
    previews.close();
    cloneReviews.close();
    workflowReviews.clear();
    householdAccessReviews.clear();
    const identitiesClosed = identities.close();
    await Promise.all([
      stripe.stop(),
      bot.stop(),
      service.stop(),
      identitiesClosed,
      maintenanceStopped,
    ]);
    await Promise.all([...sessions.values()].map((value) => revoke(value)));
    for (const sid of authenticatedSessions.keys()) store.discardSessionCredentialReceipts(sid);
    sessions.clear();
    anonymousSessions.clear();
    authenticatedSessions.clear();
    addresses.clear();
    allocations.clear();
    store.close();
    attempts.clear();
  });
  try {
    if (!demo && store.authState()?.kind === 'configured') await bot.restart(store.settings());
    if (demo || store.authState()?.kind === 'configured') await service.start();
    if (!demo && store.authState()?.kind === 'configured')
      void identities.roleSync.start().catch(() => {});
    if (!demo && store.authState()?.kind === 'configured')
      void stripe.reconcileRoleCleanup().catch(() => {});
    await app.ready();
    return app;
  } catch (error) {
    await app.close();
    throw error;
  }
}
