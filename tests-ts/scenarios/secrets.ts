/**
 * Every password, key and token that the test world knows, and where one of them can be read: in the
 * columns of the records, in the files, in the log and in what the app answered (decision J).
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Scenario } from './scenario.js';

/** Begin right after the start, because a token is known only while its session lasts. */
export function watchSecrets({ t, world, answers }: Scenario) {
  const { jellyfin, emby, discord } = world;
  const tokens = new Set(jellyfin.state.sessions.keys());
  const { sessions } = jellyfin.state;
  const { set } = sessions;
  sessions.set = function (token, account) {
    tokens.add(token);
    return set.call(this, token, account);
  };
  const known = (): readonly string[] => {
    const all = [
      jellyfin.key,
      emby.key,
      discord.token,
      jellyfin.admin.password,
      readFileSync(join(world.folders.data, 'jellyport-1.key'), 'utf8').trim(),
      ...tokens,
      // Each password that was made: it arrived in a message, or the owner had it shown.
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
  const isIn = (text: string) =>
    known().some((secret) => {
      const forms = [secret, JSON.stringify(secret).slice(1, -1), encodeURIComponent(secret)];
      return forms.some((form) => text.includes(form));
    });

  return {
    known,
    /** `accounts.name`, for each column of our database in which one of them can be read. */
    columns: () => columnsWith(join(world.folders.data, 'jellyport-1.db'), isIn),
    /** Each file of the data folder with one, except the key itself. Freed pages are read too. */
    files: (): string[] =>
      (readdirSync(world.folders.data, { recursive: true }) as string[])
        .filter((name) => /^(backups\/)?jellyport-1\./.test(name) && name !== 'jellyport-1.key')
        .filter((name) => isIn(readFileSync(join(world.folders.data, name), 'latin1'))),
    log: (): string[] => t.log.filter(isIn),
    /** Except where the owner asked to see a login. */
    answers: (): string[] =>
      answers
        .filter(({ route, status }) => !(route.endsWith('/login/show') && status === 200))
        .filter(({ text }) => isIn(text))
        .map(({ route }) => route),
  };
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
