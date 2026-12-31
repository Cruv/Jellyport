/**
 * "Whose account?", the settings and the nightly files (decisions E, H and I of
 * docs/rewrite/design/04-architecture.md). What may be saved is decided behind these routes; here a
 * body is read, a refusal passed on, and the answer built.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Result } from '../../contracts.js';
import { refuse } from '../../refuse.js';
import { WindowLimiter } from '../../security.js';
import { SETTINGS_BODIES, type Saved } from '../../settings-service.js';
import { NIGHTLY_FILES, type Refusal, type RouteAnswers, type SettingsAnswer } from '../answers.js';
import { ROUTE_CODES, SHARED_CODES, type RouteCode } from '../codes.js';
import { valueOrRefuse } from '../errors.js';
import { accountId, fields, list, object, oneOf, personId, seen, slot, text } from '../input.js';
import { remoteAddress } from '../session.js';
import { MOST, no, type RouteParts } from './parts.js';

export function matchRoutes(app: FastifyInstance, { links, engine, log }: RouteParts): void {
  app.get('/api/matches', async (): Promise<RouteAnswers['GET /api/matches']> => links.list());

  app.post(
    '/api/matches/accept',
    async ({ body }): Promise<RouteAnswers['POST /api/matches/accept']> => {
      const link = object({ account: accountId, person_id: personId, slot });
      const sent = fields(body, { seen, links: list(link, MOST) });
      const results = valueOrRefuse(links.accept(sent));
      // The links have no log of their own.
      for (const { refusal } of results)
        if (refusal?.code === 'unexpected') log('unexpected people/links');
      engine.run();
      return { results };
    },
  );

  app.post('/api/matches/no', async ({ body }): Promise<RouteAnswers['POST /api/matches/no']> =>
    valueOrRefuse(links.no(fields(body, { seen, account: accountId, person_id: personId }))),
  );

  app.post(
    '/api/matches/not-in-discord',
    async ({ body }): Promise<RouteAnswers['POST /api/matches/not-in-discord']> => {
      const sent = fields(body, { seen, accounts: list(accountId, MOST) });
      const answer = valueOrRefuse(links.notInDiscord(sent));
      engine.run();
      return answer;
    },
  );
}

/** A look-up signs in at Discord with whatever token is typed. */
const LOOKS_A_MINUTE = 20;

export function settingsRoutes(app: FastifyInstance, { settings, guard }: RouteParts): void {
  const limiter = new WindowLimiter(LOOKS_A_MINUTE, 60_000);
  const saved = async (result: Saved | Promise<Saved>): Promise<SettingsAnswer> => {
    valueOrRefuse(await result);
    return settings.answer();
  };
  const read = <R extends keyof typeof SETTINGS_BODIES>(route: R, { body }: FastifyRequest) =>
    SETTINGS_BODIES[route](body);

  app.get('/api/settings', async (): Promise<SettingsAnswer> => settings.answer());
  app.put('/api/settings/jellyfin', async (request) =>
    saved(
      settings.saveJellyfin(read('PUT /api/settings/jellyfin', request), guard.stillGood(request)),
    ),
  );
  app.put('/api/settings/emby', async (request) =>
    saved(settings.saveEmby(read('PUT /api/settings/emby', request), guard.stillGood(request))),
  );
  app.put('/api/settings/discord', async (request) =>
    saved(
      settings.saveDiscord(read('PUT /api/settings/discord', request), guard.stillGood(request)),
    ),
  );
  app.put('/api/settings/plans', async (request) =>
    saved(settings.savePlans(read('PUT /api/settings/plans', request), guard.stillGood(request))),
  );
  app.put('/api/settings/backups', async (request) =>
    saved(settings.saveBackups(read('PUT /api/settings/backups', request))),
  );
  app.put('/api/settings/switches', async (request) =>
    saved(settings.setSwitch(read('PUT /api/settings/switches', request))),
  );
  app.post('/api/settings/emby/disconnect', async (request) =>
    saved(settings.disconnectEmby(read('POST /api/settings/emby/disconnect', request))),
  );
  app.post('/api/settings/emby/forget', async (request) =>
    saved(settings.forgetEmby(read('POST /api/settings/emby/forget', request))),
  );
  app.post(
    '/api/settings/discord/look',
    async (request): Promise<RouteAnswers['POST /api/settings/discord/look']> => {
      const body = read('POST /api/settings/discord/look', request);
      if (!limiter.allow(remoteAddress(request)))
        no(refuse('too_many_tries', { retry_after_seconds: 60 }));
      return valueOrRefuse(await settings.look(body));
    },
  );
}

const answerable: readonly string[] = [...ROUTE_CODES, ...SHARED_CODES];
const mayBeAnswered = (refusal: Refusal): refusal is Refusal<RouteCode> =>
  answerable.includes(refusal.code);
/**
 * CONTRACT: the nightly files refuse with any code there is, and a route has fewer. The one that
 * matters is `result_unknown`: no backup is asked for while an earlier one has no known result. That
 * is `busy` here, and the question `backup_stuck` says the rest.
 */
function forRoute(result: Result<void>): Result<void, RouteCode> {
  if (result.ok) return result;
  const { refusal } = result;
  if (mayBeAnswered(refusal)) return { ok: false, refusal };
  if (refusal.code === 'result_unknown')
    return { ok: false, refusal: refuse('busy', { work_id: null }) };
  return { ok: false, refusal: refuse('unexpected') };
}

export function backupRoutes(app: FastifyInstance, { backups }: RouteParts): void {
  app.post('/api/backups/run', async ({ body }): Promise<RouteAnswers['POST /api/backups/run']> => {
    const { file } = fields(body, { file: oneOf(NIGHTLY_FILES) });
    valueOrRefuse(forRoute(await backups.run(file)));
    return backups.status();
  });
  app.post(
    '/api/backups/release',
    async ({ body }): Promise<RouteAnswers['POST /api/backups/release']> => {
      const { attempt } = fields(body, { attempt: text(100) });
      valueOrRefuse(forRoute(await backups.release(attempt)));
      return backups.status();
    },
  );
}
