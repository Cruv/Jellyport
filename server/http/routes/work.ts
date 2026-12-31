/**
 * The owner's answers about work that is there already, and one answer for several people
 * (decisions D, E and F of docs/rewrite/design/04-architecture.md).
 */
import type { FastifyInstance } from 'fastify';
import type { Work } from '../../contracts.js';
import { validName } from '../../names.js';
import { refuse } from '../../refuse.js';
import type {
  AnswerOf,
  ItemResult,
  PersonSeen,
  PlainText,
  RouteAnswers,
  Seen,
  WorkId,
} from '../answers.js';
import { Refused, valueOrRefuse } from '../errors.js';
import {
  either,
  fields,
  list,
  nullable,
  object,
  oneOf,
  pathId,
  personId,
  seen,
  slot,
  text,
  workId,
} from '../input.js';
import { earlierWork, mayTurnOff, needOf, refuseObserving, saveWork } from './actions.js';
import {
  askedAbout,
  changed,
  MOST,
  needsAbout,
  no,
  personIn,
  refuseOld,
  requestId,
  type Asked,
  type Look,
  type RouteParts,
} from './parts.js';
import { workFact, workNow } from './shapes.js';

const names = list(object({ slot, typed_name: nullable(text(256)) }), 3);

export function workRoutes(app: FastifyInstance, parts: RouteParts): void {
  const { looks, engine, read, guard } = parts;

  /** The person of this work, as their page shows them now. */
  function aboutWork(look: Look, id: WorkId, sent: Seen): Asked {
    const work = look.view.work.find((each) => each.id === id) ?? no(refuse('not_found'));
    const asked = askedAbout(look, work.person_id);
    refuseOld(asked, sent);
    return asked;
  }
  const questionOf = ({ offers }: Asked, id: WorkId) =>
    needOf(offers.needs, 'work_stopped').find(({ facts }) => facts.work_id === id);
  /** The question about this work, while it has this answer. Nothing is left to ask otherwise. */
  function stoppedWith(asked: Asked, id: WorkId, answer: AnswerOf<'work_stopped'>) {
    const need = questionOf(asked, id);
    return need?.answers.includes(answer) ? need : no(changed(asked.seen));
  }

  app.post(
    '/api/work/:id/check',
    async ({ params, body }, reply): Promise<RouteAnswers['POST /api/work/:id/check']> => {
      const id = pathId(params, workId);
      const sent = fields(body, { seen });
      refuseObserving(parts);
      stoppedWith(aboutWork(await looks.look(), id, sent.seen), id, 'check');
      valueOrRefuse(await engine.check(id));
      reply.code(202);
      return workNow(await looks.look(), id);
    },
  );

  app.post(
    '/api/work/:id/again',
    async (request, reply): Promise<RouteAnswers['POST /api/work/:id/again']> => {
      const id = pathId(request.params, workId);
      const sent = fields(request.body, { seen, names: nullable(names) });
      for (const { slot, typed_name } of sent.names ?? [])
        if (typed_name !== null && !validName(typed_name)) no(refuse('name_not_valid', { slot }));
      refuseObserving(parts);
      let look = await looks.look();
      const code = questionOf(aboutWork(look, id, sent.seen), id)?.facts.refusal.code;
      if (code === 'discord_offline' || code === 'discord_refused') {
        // The last reading is the one that failed. Without a new one the work would stop again at
        // once, and a repair in Discord would look as if it had not helped.
        valueOrRefuse(await read('discord'));
        valueOrRefuse(await guard.stillGood(request)());
        look = await looks.look();
      }
      const asked = aboutWork(look, id, sent.seen);
      const need = stoppedWith(asked, id, sent.names ? 'another_name' : 'again');
      if (sent.names) {
        // One name for each slot that was refused, and no other.
        const slots = sent.names.map(({ slot }) => slot).sort();
        const wanted = need.facts.to_make.map(({ slot }) => slot).sort();
        if (slots.join() !== wanted.join()) no(refuse('bad_request'));
      }
      valueOrRefuse(engine.again(id, sent.names));
      reply.code(202);
      return workNow(look.after(), id);
    },
  );

  app.post(
    '/api/work/:id/stop',
    async ({ params, body }, reply): Promise<RouteAnswers['POST /api/work/:id/stop']> => {
      const id = pathId(params, workId);
      const sent = fields(body, { seen });
      const look = await looks.look();
      const asked = aboutWork(look, id, sent.seen);
      const offered = asked.offers.by_hand.some(
        (one) => one.code === 'stop_work' && one.facts.work_id === id,
      );
      if (!offered) no(changed(asked.seen));
      valueOrRefuse(engine.stop(id));
      reply.code(202);
      return workNow(look.after(), id);
    },
  );
}

// --- one answer for several people -------------------------------------------------------------

const people = list(object({ person_id: personId, seen }), MOST);
const groupBody = either(
  object({
    request_id: requestId,
    people,
    question: oneOf(['lost_plan']),
    answer: oneOf(['turn_off', 'leave']),
  }),
  object({
    request_id: requestId,
    people,
    question: oneOf(['many_new']),
    answer: oneOf(['leave']),
  }),
);

/**
 * Every person is asked for themselves and has a result of their own: one whose page is out of date
 * is refused, and the others go on (E).
 */
export function groupRoute(app: FastifyInstance, parts: RouteParts): void {
  const { looks, links, engine, log } = parts;

  function turnOff(look: Look, { person_id, seen }: PersonSeen, request_id: PlainText): Work {
    const asked = askedAbout(look, person_id);
    const earlier = earlierWork(
      asked,
      request_id,
      (work) => work.kind === 'turn_off' && work.facts.asked.because === 'plan',
    );
    if (earlier) return earlier;
    refuseOld(asked, seen);
    if (asked.it.open) no(refuse('busy', { work_id: asked.it.open.id }));
    const { accounts, because } = mayTurnOff(asked);
    if (because !== 'plan') no(changed(asked.seen));
    return saveWork(parts, {
      person_id,
      kind: 'turn_off',
      asked: { accounts, because },
      by: 'owner',
      request_id,
    });
  }
  function leave(look: Look, { person_id, seen }: PersonSeen, question: 'lost_plan' | 'many_new') {
    const asked = askedAbout(look, person_id);
    refuseOld(asked, seen);
    // "Many new people" is about held work. Somebody without it is asked about on their own.
    if (
      question === 'many_new' &&
      !needOf(needsAbout(look, personIn(look, person_id)), 'accounts_owed').some(
        ({ facts }) => facts.held,
      )
    )
      no(changed(asked.seen));
    valueOrRefuse(links.leave({ person_id, seen, question, work_id: null }));
  }

  app.post('/api/group', async ({ body }, reply): Promise<RouteAnswers['POST /api/group']> => {
    const sent = groupBody(body);
    const ids = sent.people.map(({ person_id }) => person_id);
    if (ids.length === 0 || new Set(ids).size !== ids.length) no(refuse('bad_request'));
    refuseObserving(parts);
    const look = await looks.look();
    const made = new Map<number, Work>();
    const rows = sent.people.map((one): ItemResult => {
      const row = { person_id: one.person_id, account: null, work: null, cancelled: [] };
      try {
        if (sent.answer === 'turn_off')
          made.set(one.person_id, turnOff(look, one, sent.request_id));
        else leave(look, one, sent.question);
        return { ...row, refusal: null };
      } catch (error) {
        if (error instanceof Refused) return { ...row, refusal: error.refusal };
        // The people before this one are saved, and their results must not be lost with it.
        log('unexpected http/routes/work');
        return { ...row, refusal: refuse('unexpected') };
      }
    });
    if (made.size === 0) return { results: rows };
    engine.run();
    reply.code(202);
    const { world, view } = look.after();
    const now = new Map(view.work.map((work) => [work.id, work]));
    return {
      results: rows.map((row) => {
        const work = made.get(row.person_id!);
        return work ? { ...row, work: workFact(world, now.get(work.id) ?? work) } : row;
      }),
    };
  });
}
