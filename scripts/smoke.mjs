/**
 * Proves that a running demo works, through HTTP alone: `node scripts/smoke.mjs <address> [revision]`.
 * It takes an owner's first day through a demo that nobody has used yet, and sees every question and
 * every offer on the way. The lists of routes and codes are read from the source beside it.
 *
 * Nothing is asked of any other address, whatever the server answers, and what is printed when a check
 * fails holds no cookie, token or password: what the app said is compared here and never handed to
 * `assert`, whichever field it is in, and no error that could repeat it is let through.
 *
 * `scripts/smoke-setup.mjs` uses the exported parts. Importing this file runs nothing.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

/** The texts in one list of a source file. */
function listIn(file, name) {
  const source = readFileSync(new URL(`../server/http/${file}`, import.meta.url), 'utf8');
  const list = new RegExp(`const ${name} = \\[([^\\]]*)\\]`).exec(source)?.[1];
  assert(list, `${name} is not in ${file}.`);
  return [...list.replace(/\/\/.*$/gm, '').matchAll(/'([^']+)'/g)].map(([, text]) => text);
}
/** Every route that needs a session. */
export function guardedRoutes() {
  const open = [...listIn('guard.ts', 'OPEN_PAGES'), ...listIn('guard.ts', 'OPEN_API')];
  return listIn('answers.ts', 'ROUTES').filter((route) => !open.includes(route));
}

/** The address of a server on this machine. Any other one is refused before anything is asked. */
export function localAddress(given) {
  const base = new URL(given ?? 'http://127.0.0.1:8000');
  assert(
    ['http:', 'https:'].includes(base.protocol) &&
      ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname) &&
      !base.username &&
      !base.password,
    'Smoke tests must target this machine.',
  );
  return base;
}
export async function untilHealthy(base) {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(new URL('/health', base), {
        redirect: 'manual',
        signal: AbortSignal.timeout(1000),
      });
      if (response.ok) return;
    } catch {
      /* Wait for the container to start. */
    }
    assert(attempt < 150, 'The server did not become healthy.');
    await delay(200);
  }
}

/** `assert.deepEqual` for something the app said: only whether it fits is told, never what it was. */
export const fits = (said, expected, message) => assert(isDeepStrictEqual(said, expected), message);
/** The code in an answer, for a message, if it looks like one. */
const codeIn = (answer) => /^[a-z_]+$/.exec(answer?.code ?? '')?.[0] ?? 'no code';

/** A browser: it keeps its cookie and sends the token of its session. */
export function browser(base) {
  let cookie = '';
  let token = '';
  const send = async (method, path, body) => {
    let response, text;
    try {
      response = await fetch(new URL(path, base), {
        method,
        redirect: 'manual',
        signal: AbortSignal.timeout(30_000),
        headers: {
          ...(cookie ? { Cookie: cookie } : {}),
          ...(token ? { 'X-CSRF-Token': token } : {}),
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      text = await response.text();
    } catch (error) {
      // Its message can repeat a header, and with it the cookie or the token.
      assert.fail(`${method} ${path}: no answer (${error.cause?.code ?? error.name})`);
    }
    const cookies = response.headers.getSetCookie();
    const kept = cookies.map((line) => line.split(';')[0]).find((pair) => !pair.endsWith('='));
    if (kept) cookie = kept;
    let answer = text;
    if (response.headers.get('content-type')?.includes('application/json'))
      try {
        answer = JSON.parse(text);
      } catch {
        // The error would repeat the text.
        assert.fail(`${method} ${path}: HTTP ${response.status}, and no whole JSON`);
      }
    if (typeof answer?.token === 'string') token = answer.token;
    return { status: response.status, headers: response.headers, cookies, body: answer };
  };
  return {
    send,
    async ask(method, path, body) {
      const { status, body: answer } = await send(method, path, body);
      const what = `${method} ${path}: HTTP ${status} with ${codeIn(answer)}`;
      assert(status === 200 || status === 202, what);
      return answer;
    },
    withoutToken: () => (token = ''),
  };
}

/** The page, its script and the security policy that both come with. */
export async function checkPage(base) {
  const page = await browser(base).send('GET', '/');
  assert.equal(page.status, 200, 'The page must be served.');
  const asset = /src="([^"]+\.js)"/.exec(page.body)?.[1];
  assert(asset, 'The page must load its script.');
  const is_own = URL.canParse(asset, base) && new URL(asset, base).origin === new URL(base).origin;
  assert(is_own, 'The page must load its script from its own address.');
  const script = await browser(base).send('GET', asset);
  assert.equal(script.status, 200, 'The script of the page must be served.');
  for (const { headers } of [page, script])
    assert(
      /script-src 'self'(?:;|$)/.test(headers.get('content-security-policy') ?? ''),
      "The policy of the page and of its script must say script-src 'self'.",
    );
}

/** Without a session every route but the open ones answers 401, however its path is written. */
export async function checkSignedOut(base) {
  for (const route of guardedRoutes()) {
    const [method, path] = route.replace(':id', '1').split(' ');
    for (const spelled of [path, path.replace('/api/', '/%61pi/')]) {
      const answer = await browser(base).send(method, spelled, method === 'GET' ? undefined : {});
      assert.equal(answer.status, 401, `${route} must need a session, asked for as ${spelled}.`);
      const signed_out = { code: 'signed_out', facts: {} };
      fits(answer.body, signed_out, `${route} must say that he is signed out, and no more.`);
    }
  }
}

/** The session cookie as a browser gets it: for this host only and out of reach of scripts. */
export function checkCookie(cookies, name, { secure, path }) {
  const set = cookies.find((each) => each.startsWith(`${name}=`));
  assert(set, `The cookie ${name} must be set.`);
  // Without its value, which is as good as a password.
  const attributes = set.split(';').slice(1);
  const has = (attribute) =>
    attributes.some((each) => each.trim().toLowerCase() === attribute.toLowerCase());
  assert(has('HttpOnly'), 'The session cookie must be HttpOnly.');
  assert(has('SameSite=Strict'), 'The session cookie must be SameSite=Strict.');
  assert(has(`Path=${path}`), `The session cookie must have the path ${path}.`);
  assert(!/;\s*Domain=/i.test(set), 'The session cookie must be for this host only.');
  assert.equal(has('Secure'), secure, 'Whether the session cookie is Secure');
}

async function smoke(base, revision) {
  if (revision !== undefined)
    assert.match(revision, /^[a-f0-9]{40}$/, 'A revision is the full name of a commit.');
  await untilHealthy(base);
  await checkPage(base);
  await checkSignedOut(base);

  // --- the sign-in ---
  const { send, ask, withoutToken } = browser(base);
  const first = await send('GET', '/api/session');
  fits(first.body.demo, true, 'Smoke tests require JELLYPORT_DEMO=true.');
  fits(first.body.signed_in, false, 'signed_in must be false for a visitor.');
  fits(first.body.build_revision, null, 'The revision is only for the owner.');
  const secure = first.cookies.some((line) => /;\s*Secure(?:;|$)/i.test(line));
  checkCookie(first.cookies, 'jellyport_session', { secure, path: '/' });
  const wrong = await send('POST', '/api/login', { name: 'admin', password: 'not-the-password' });
  assert.equal(wrong.status, 401, 'A wrong password must be refused.');
  await ask('GET', '/api/session');
  const owner = { name: 'admin', password: 'demo-jellyport' };
  const signed_in = await send('POST', '/api/login', owner);
  assert.equal(signed_in.status, 200, 'The demo administrator must be let in.');
  checkCookie(signed_in.cookies, 'jellyport_session', { secure, path: '/' });
  const session = await ask('GET', '/api/session');
  fits(session.signed_in, true, 'signed_in must be true after the sign-in.');
  // Null where the build has none, which is wrong too when one is expected.
  if (revision !== undefined)
    fits(session.build_revision, revision, `The revision of the running build is not ${revision}.`);

  // --- the settings: no secret, and no change in a demo ---
  const settings = await ask('GET', '/api/settings');
  assert(
    settings.jellyfin.key_is_set && settings.emby.key_is_set && settings.discord.token_is_set,
    'The settings must say that both keys and the token are saved.',
  );
  assert(
    !/"(?:key|token|password)":|demo-(?:emby|jellyfin)-key|demo-discord-token/.test(
      JSON.stringify(settings),
    ),
    'The settings must hold no key and no token.',
  );
  const look = await send('POST', '/api/settings/discord/look', { token: null, server_id: null });
  fits([look.status >= 400, look.body.code], [true, 'demo'], 'A demo must refuse other settings.');

  // --- what is seen on the way ---
  const seen = { QUESTION_CODES: new Set(), NEXT_CODES: new Set(), BY_HAND_CODES: new Set() };
  const see = ({ needs = [], next = [], by_hand = [] }) => {
    needs.forEach(({ code }) => seen.QUESTION_CODES.add(code));
    next.forEach(({ code }) => seen.NEXT_CODES.add(code));
    by_hand.forEach(({ code }) => seen.BY_HAND_CODES.add(code));
  };
  const state = async () => {
    const answer = await ask('GET', '/api/state');
    see(answer);
    return answer;
  };
  const until = async (what, find) => {
    for (let attempt = 0; attempt < 300; attempt++) {
      const found = await find();
      if (found) return found;
      await delay(100);
    }
    assert.fail(`It did not happen: ${what}.`);
  };
  const pageOf = async (id) => {
    const answer = await ask('GET', `/api/people/${id}`);
    see(answer);
    return answer;
  };
  const seeEverybody = async () => {
    for (const { id } of (await state()).people) await pageOf(id);
  };
  /** The page of a member of the pretend Discord. */
  const page = async (name) => {
    const { people } = await state();
    const found = people.filter((person) => person.in_discord && person.name === name);
    assert.equal(found.length, 1, `There must be one ${name}.`);
    return pageOf(found[0].id);
  };
  /** What is asked or offered on somebody's page. */
  const offered = async (name, list, code) => {
    const found = (await page(name))[list].find((one) => one.code === code);
    assert(found, `${name} must have ${code}.`);
    return found;
  };
  const tap = async (name, action, body, wants_id = true) => {
    const { person } = await page(name);
    const id = wants_id ? { request_id: randomUUID() } : {};
    return ask('POST', `/api/people/${person.id}/${action}`, { seen: person.seen, ...id, ...body });
  };
  const ids = (accounts) => accounts.map(({ id }) => id);
  /** The work of a tap, once nothing more happens to it by itself. */
  const ended = (name, { id }) =>
    until(`the work for ${name} ends`, async () => {
      const work = (await page(name)).work.find((one) => one.id === id);
      return ['done', 'stopped'].includes(work.state) && work;
    });
  const done = async (name, work) => {
    const { state: how, refusal } = await ended(name, work);
    const why = `The work for ${name} must be done. It stopped with ${codeIn(refusal)}.`;
    fits([how, refusal], ['done', null], why);
  };
  const mustBe = async (is_on, name, server, slot = 1) => {
    const { accounts } = (await page(name)).person;
    const found = accounts.find((one) => one.server === server && one.slot === slot);
    const what = `Account ${slot} of ${name} in ${server} must be ${is_on ? 'on' : 'off'}.`;
    fits(found?.is_on, is_on, what);
  };

  // --- the first look: the people, and a question about the backup ---
  await until('both servers are read', async () => {
    const { services } = await state();
    return services.emby.last_read_at && services.jellyfin.last_read_at;
  });
  const { people, needs } = await state();
  for (const name of ['juniper', 'marlowe', 'pepper_moth'])
    assert(people.some((person) => person.name === name && person.plan && person.qualifies));
  const stuck = needs.find(({ code }) => code === 'backup_stuck');
  assert(stuck, 'This demo has been used before. Start one on an empty folder.');
  await ask('POST', '/api/backups/release', { attempt: stuck.facts.attempt });
  await seeEverybody();

  // --- the first switch, which waits for the accounts ---
  const turnOn = async () => {
    const { switches } = await ask('GET', '/api/settings');
    return send('PUT', '/api/settings/switches', { seen: switches.seen, switch: 'make', on: true });
  };
  const { switches } = settings;
  fits(
    [switches.make.on_since, switches.turn_off.on_since],
    [null, null],
    'Both switches must be off in a new demo.',
  );
  const early = await turnOn();
  fits(early.body.code, 'matching_open', 'The first switch must wait for the accounts.');

  // --- "Whose account?" ---
  const matches = () => ask('GET', '/api/matches');
  const accept = async (list) => {
    const links = list.map(({ account, person_id, slot }) => ({
      account: account.id,
      person_id,
      slot,
    }));
    const { results } = await ask('POST', '/api/matches/accept', {
      seen: (await matches()).seen,
      links,
    });
    assert(
      results.every(({ refusal }) => refusal === null),
      'Every account must be linked.',
    );
  };
  const newcomer = (await matches()).guesses.find((guess) => guess.newcomer_since !== null);
  assert(newcomer, 'A newcomer has the name of an old account.');
  await ask('POST', '/api/matches/no', {
    seen: (await matches()).seen,
    account: newcomer.account.id,
    person_id: newcomer.person_id,
  });
  await accept((await matches()).same_name);
  for (const guess of (await matches()).guesses) await accept([guess]);
  /** Everybody who is left is not in Discord. */
  const answerRest = async () => {
    const { seen: shown, rest } = await matches();
    await ask('POST', '/api/matches/not-in-discord', { seen: shown, accounts: ids(rest) });
    const left = await matches();
    assert.equal(left.same_name.length + left.guesses.length + left.rest.length, 0);
  };
  await answerRest();
  await seeEverybody();

  // --- the first switch is turned on, and four who pay join together ---
  assert.equal((await turnOn()).status, 200, 'The first switch must be turned on.');
  await ask('POST', '/api/refresh');
  const pause = await until('making accounts is held for several people', async () =>
    (await state()).needs.find(({ code }) => code === 'many_new'),
  );
  const { people: now } = await state();
  const { results } = await ask('POST', '/api/group', {
    request_id: randomUUID(),
    question: 'many_new',
    answer: 'leave',
    people: pause.about.people.map((person_id) => ({
      person_id,
      seen: now.find(({ id }) => id === person_id).seen,
    })),
  });
  assert(results.every(({ refusal }) => refusal === null));

  // --- accounts for one person, whose login arrives ---
  const make = async (name) => {
    const { facts } = await offered(name, 'needs', 'accounts_owed');
    const accounts = facts.to_make.map(({ slot }) => ({ slot, typed_name: null }));
    return tap(name, 'make-accounts', { accounts });
  };
  await done('pepper_moth', await make('pepper_moth'));
  await mustBe(true, 'pepper_moth', 'jellyfin', 2);
  const { history } = await page('pepper_moth');
  assert(history.some(({ code }) => code === 'login_sent'));

  // --- a login that cannot be delivered is shown, and never before it is asked for ---
  const move = async (name, code) => {
    const { facts } = await offered(name, 'next', code);
    const pairs = facts.accounts
      ? facts.accounts.map(({ emby, to_make }) => ({
          emby: emby.id,
          jellyfin: { slot: to_make.slot, typed_name: null },
        }))
      : facts.pairs.map(({ emby, jellyfin }) => ({ emby: emby.id, jellyfin: jellyfin.id }));
    return tap(name, 'move', { pairs });
  };
  await done('shut_door', await move('shut_door', 'make_jellyfin'));
  const login = await offered('shut_door', 'needs', 'login_undelivered');
  fits(login.facts.state, 'refused', 'The state of the login must be refused.');
  const account = login.facts.account.id;
  const shown = await tap('shut_door', 'login/show', { account }, false);
  fits(shown.name, 'shut_door', 'The name of the login must be that of the account.');
  assert(shown.password.length >= 12 && shown.still_kept);
  await tap('shut_door', 'login/received', { account }, false);

  // --- a move from Emby to its end ---
  await done('juniper', await move('juniper', 'copy'));
  await offered('juniper', 'next', 'copy_again');
  const { facts: end } = await offered('juniper', 'next', 'end_emby');
  const last = await tap('juniper', 'end-emby', {
    pairs: end.pairs.map(({ emby, jellyfin }) => ({ emby: emby.id, jellyfin: jellyfin.id })),
  });
  await until('the last copy waits for the next file', async () => {
    const work = (await page('juniper')).work.find(({ id }) => id === last.id);
    return work.state === 'waiting' && work.waits_for === 'next_emby_file';
  });
  await mustBe(false, 'juniper', 'emby');
  await ask('POST', '/api/refresh');
  await done('juniper', last);
  await offered('juniper', 'by_hand', 'copy_once_more');

  // --- off and on again ---
  const jellyfin = async (name) =>
    ids((await page(name)).person.accounts.filter(({ server }) => server === 'jellyfin'));
  await offered('marlowe', 'by_hand', 'turn_off');
  const accounts = await jellyfin('marlowe');
  await done('marlowe', await tap('marlowe', 'turn-off', { accounts }));
  await mustBe(false, 'marlowe', 'jellyfin');
  await offered('marlowe', 'by_hand', 'turn_on');
  await done('marlowe', await tap('marlowe', 'turn-on', { accounts }));
  await mustBe(true, 'marlowe', 'jellyfin');

  // --- work that waits, and work that stops ---
  const waiting = await make('fog_bank');
  const stop = await until('the work for fog_bank waits', async () =>
    (await page('fog_bank')).by_hand.find(({ code }) => code === 'stop_work'),
  );
  fits(stop.facts.work_id, waiting.id, 'The offer to stop must be for the work that waits.');
  const { person } = await page('fog_bank');
  await ask('POST', `/api/work/${waiting.id}/stop`, { seen: person.seen });
  const stoppedWith = async (code, name, work) =>
    fits((await ended(name, work)).refusal?.code, code, `The work for ${name} must say ${code}.`);
  await stoppedWith('stopped_by_owner', 'fog_bank', waiting);
  await stoppedWith('name_taken', 'admin', await make('admin'));
  await offered('admin', 'needs', 'work_stopped');

  // --- free access ends, and a place in the plan becomes free ---
  await tap('pepper_moth', 'keep', { keep: 'free' });
  const third = { accounts: [{ slot: 3, typed_name: null }] };
  await done('pepper_moth', await tap('pepper_moth', 'make-accounts', third));
  await done('pepper_moth', (await tap('pepper_moth', 'keep', { keep: 'plan' })).work);
  await mustBe(false, 'pepper_moth', 'jellyfin', 3);
  await tap('pepper_moth', 'not-theirs', { account: (await jellyfin('pepper_moth'))[0] }, false);
  await answerRest();
  const { facts: again } = await offered('pepper_moth', 'needs', 'qualifies_again');
  await done('pepper_moth', await tap('pepper_moth', 'turn-on', { accounts: ids(again.accounts) }));
  await mustBe(true, 'pepper_moth', 'jellyfin', 3);

  // --- everything that the app can ask and offer was there ---
  await seeEverybody();
  for (const [list, codes] of Object.entries(seen)) {
    const missing = listIn('codes.ts', list).filter((code) => !codes.has(code));
    assert.deepEqual(missing, [], `${list}: this demo never showed these.`);
    console.log(`${list}: ${[...codes].sort().join(' ')}`);
  }

  // --- the end of the session ---
  const token = (await ask('GET', '/api/session')).token;
  assert.equal(typeof token, 'string');
  withoutToken();
  assert.equal((await send('POST', '/api/logout')).status, 403, 'A change needs the token.');
  await ask('GET', '/api/session');
  await ask('POST', '/api/logout');
  assert.equal((await send('GET', '/api/state')).status, 401, 'Nothing after the sign-out.');
  console.log(
    'Smoke passed: the page and its policy, a session for every route, the sign-in, the first day of an owner, and every question and offer.',
  );
}

/** Whether Node was started with this file, also through a link. */
export const isMain = (url) =>
  process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(url);
if (isMain(import.meta.url)) await smoke(localAddress(process.argv[2]), process.argv[3]);
