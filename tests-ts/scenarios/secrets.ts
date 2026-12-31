/**
 * Every password, key and token that the test world knows, and where one of them can be read: in the
 * columns of the records, in the files, in the shared folder, in what was written to the log or with
 * `console`, and in what the app answered (decision J). One that is cut in two is not found.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Route } from '../../server/http/answers.js';
import type { Scenario } from './scenario.js';

/** The answers that have the request token in them, because the page has to send it (E). */
const HAND_OUT: readonly string[] = [
  'GET /api/session',
  'GET /api/setup',
  'POST /api/setup/connect',
  'POST /api/setup/complete',
  'POST /api/login',
] satisfies Route[];

/** Begin right after the start, because a token is known only while its session lasts. */
export function watchSecrets({ t, world, answers, sessions: owners, said }: Scenario) {
  const { jellyfin, emby, discord } = world;
  const tokens = new Set(jellyfin.state.sessions.keys());
  const { sessions } = jellyfin.state;
  const { set } = sessions;
  sessions.set = function (token, account) {
    tokens.add(token);
    return set.call(this, token, account);
  };
  // Each password that ever reached Jellyfin, also one that nobody was told.
  const passwords = new Set<string>();
  const { recognise } = jellyfin.state;
  jellyfin.state.recognise = function (request) {
    const { Password, Pw, NewPw } = (request.body ?? {}) as Record<string, unknown>;
    for (const word of [Password, Pw, NewPw])
      if (typeof word === 'string' && word) passwords.add(word);
    return recognise.call(this, request);
  };
  const known = (): readonly string[] => {
    const all = [
      jellyfin.key,
      emby.key,
      discord.token,
      jellyfin.admin.password,
      readFileSync(join(world.folders.data, 'jellyport-1.key'), 'utf8').trim(),
      ...tokens,
      ...owners,
      ...passwords,
      ...discord.gateway.messages.flatMap(({ content }) => {
        const word = /Password:\s*(\S+)/.exec(content)?.[1];
        return word ? [word, word.replaceAll('\\', '')] : [];
      }),
      ...answers
        .filter(({ route, status }) => status === 200 && route.endsWith('/login/show'))
        .map(({ text }) => (JSON.parse(text) as { password: string }).password),
    ];
    if (all.some((secret) => secret.length < 8)) throw new Error('This is no secret of the world.');
    return [...new Set(all)];
  };
  /** Looks for all that is known now, in each of its forms. */
  const search = () => {
    const forms = [...new Set(known().flatMap(formsOf))];
    return (text: string) => forms.some((form) => text.includes(form));
  };
  const filesWith = (folder: string, isOurs: (name: string) => boolean): string[] => {
    const isIn = search();
    return (readdirSync(folder, { recursive: true }) as string[])
      .filter(isOurs)
      .filter((name) => statSync(join(folder, name), { throwIfNoEntry: false })?.isFile())
      .filter((name) => {
        try {
          return isIn(readFileSync(join(folder, name), 'latin1'));
        } catch (error) {
          // The helper took it away meanwhile.
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
          throw error;
        }
      });
  };

  return {
    known,
    /** `accounts.name`, for each column of our database in which one of them can be read. */
    columns: () => columnsWith(join(world.folders.data, 'jellyport-1.db'), search()),
    /**
     * Each file of the data folder with one, except the key itself. Freed pages are read too. The
     * lock of the folder is left alone: this process holds it, and would lose it by closing the file.
     */
    files: (): string[] =>
      filesWith(
        world.folders.data,
        (name) =>
          /^(backups\/)?jellyport-1\./.test(name) &&
          name !== 'jellyport-1.key' &&
          name !== 'jellyport-1.lock',
      ),
    /** Each file with one in the folder that the app shares with its helper. */
    shared: (): string[] =>
      existsSync(world.folders.snapshots) ? filesWith(world.folders.snapshots, () => true) : [],
    /** Of the log, of `console`, and of the output of the helper. */
    log: (): string[] => [...t.log, ...said()].filter(search()),
    /**
     * Except where the owner asked to see a login, and but for the request token in the field that
     * hands it to the page (E). The cookie beside it has no place in any answer.
     */
    answers: (): string[] => {
      const isIn = search();
      return answers
        .filter(({ route, status }) => !(route.endsWith('/login/show') && status === 200))
        .filter(({ route, text }) =>
          isIn(HAND_OUT.includes(route) ? text.replace(/"token":"[^"]*"/, '') : text),
        )
        .map(({ route }) => route);
    },
  };
}

/** As it is, as JSON or an address has it, and in base64 or hex, also as a part of something longer. */
export function formsOf(secret: string): string[] {
  const bytes = Buffer.from(secret);
  // What stands before it moves it by none, one or two bytes. The letters at the two ends that are
  // made from its neighbours as well are left out.
  const base64 = [0, 1, 2].map((before) => {
    const text = Buffer.concat([Buffer.alloc(before), bytes]).toString('base64');
    return text.slice(Math.ceil((before * 8) / 6), Math.floor(((before + bytes.length) * 8) / 6));
  });
  return [
    secret,
    JSON.stringify(secret).slice(1, -1),
    encodeURIComponent(secret),
    ...base64,
    ...base64.map((text) => text.replaceAll('+', '-').replaceAll('/', '_')),
    bytes.toString('hex'),
  ];
}

export function columnsWith(database: string, isIn: (text: string) => boolean): string[] {
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all();
    const found = new Set<string>();
    let values = 0;
    for (const { name } of tables)
      for (const row of db.prepare(`SELECT * FROM "${String(name)}"`).iterate())
        for (const [column, value] of Object.entries(row)) {
          values += 1;
          const text =
            value instanceof Uint8Array ? Buffer.from(value).toString('latin1') : String(value);
          if (isIn(text)) found.add(`${String(name)}.${column}`);
        }
    if (!values) throw new Error('There is nothing in the records.');
    return [...found].sort();
  } finally {
    db.close();
  }
}
