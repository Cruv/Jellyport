/**
 * What the owner sees (decisions E and H of docs/rewrite/design/04-architecture.md): the state, one
 * person, the history, a fresh reading; and adding somebody who is not in Discord.
 */
import type { FastifyInstance } from 'fastify';
import { SERVICES, type PlainText, type RouteAnswers } from '../answers.js';
import { valueOrRefuse } from '../errors.js';
import {
  fields,
  historyId,
  pathId,
  personId,
  query,
  seen,
  text,
  written,
  type Reader,
} from '../input.js';
import { refuse } from '../../refuse.js';
import { refuseObserving } from './actions.js';
import { no, requestId, type RouteParts } from './parts.js';
import { historyPage, personAnswer, stateAnswer, workNow } from './shapes.js';

/**
 * DECISION: `POST /api/refresh` answers after this long in any case, before the connection is cut
 * after 30 seconds. A reading that takes longer goes on, and the page sees it at its next question.
 */
const REFRESH_MS = 20_000;

/** A search: short, and without control characters, which no name has. */
const searched: Reader<PlainText> = (value) => {
  const find = text(100)(value);
  return /\p{Cc}/u.test(find) ? no(refuse('bad_request')) : find;
};

export function peopleRoutes(app: FastifyInstance, parts: RouteParts): void {
  const { records, looks, links, engine, read } = parts;

  app.get('/api/state', async (request): Promise<RouteAnswers['GET /api/state']> => {
    const { seen: had } = query(request.query, { seen });
    const state = stateAnswer(records, await looks.look());
    return had === state.seen ? { unchanged: true, seen: had } : state;
  });

  app.get('/api/people/:id', async ({ params }): Promise<RouteAnswers['GET /api/people/:id']> =>
    personAnswer(records, await looks.look(), pathId(params, personId)),
  );

  app.get('/api/history', async (request): Promise<RouteAnswers['GET /api/history']> => {
    const { before, person, find } = query(request.query, {
      before: written(historyId),
      person: written(personId),
      find: searched,
    });
    return historyPage(records, { before, person_id: person, find });
  });

  app.post('/api/refresh', async ({ body }): Promise<RouteAnswers['POST /api/refresh']> => {
    if (body !== undefined && body !== null) fields(body, {});
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<void>((resolve) => (timer = setTimeout(resolve, REFRESH_MS)));
    // A service that cannot be read says so in `services`.
    await Promise.race([Promise.all(SERVICES.map((service) => read(service))), late]);
    clearTimeout(timer);
    engine.run();
    return stateAnswer(records, await looks.look());
  });

  app.post('/api/people', async ({ body }, reply): Promise<RouteAnswers['POST /api/people']> => {
    const sent = fields(body, { request_id: requestId, name: text(256) });
    refuseObserving(parts);
    const look = await looks.look();
    const { person_id, work } = valueOrRefuse(links.addSomeone(sent));
    engine.run();
    reply.code(202);
    const now = look.after();
    return { person: personAnswer(records, now, person_id), work: workNow(now, work.id) };
  });
}
