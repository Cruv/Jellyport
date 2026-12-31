/**
 * Every route but the session and first setup, which the guard has (decision E of
 * docs/rewrite/design/04-architecture.md). Nothing here adds a hook: one that ran before the guard
 * has asked Jellyfin would work for somebody who may no longer be let in.
 */
import type { FastifyInstance } from 'fastify';
import { personActions } from './actions.js';
import type { RouteParts } from './parts.js';
import { peopleRoutes } from './people.js';
import { backupRoutes, matchRoutes, settingsRoutes } from './setup.js';
import { groupRoute, workRoutes } from './work.js';

export function addRoutes(app: FastifyInstance, parts: RouteParts): void {
  peopleRoutes(app, parts);
  personActions(app, parts);
  workRoutes(app, parts);
  groupRoute(app, parts);
  matchRoutes(app, parts);
  settingsRoutes(app, parts);
  backupRoutes(app, parts);
  app.get('/health', async () => ({ status: 'ok' }) as const);
}
