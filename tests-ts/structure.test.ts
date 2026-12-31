// The six structure tests of decision J (docs/rewrite/design/04-architecture.md), task 3.4. Each
// reads every source file below `server/`, whatever is there; only the homes, which are the
// exceptions the design names, are written down here. The import rules of the three shared files
// are in `contracts.test.ts`.
import { readdirSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { parseSync } from 'vite';
import { afterEach, describe, expect, it } from 'vitest';
import { startScenario, uuid, type Scenario } from './scenarios/scenario.js';
import { watchSecrets } from './scenarios/secrets.js';

// --- reading the sources ------------------------------------------------------------------------

/** A node of the syntax tree of a file, with what is asked of it here. */
interface Node {
  readonly type: string;
  readonly start: number;
  readonly end: number;
  readonly [field: string]: unknown;
}
const isNode = (value: unknown): value is Node =>
  typeof value === 'object' && value !== null && typeof (value as Node).type === 'string';
const child = (node: Node | undefined, field: string) => node?.[field] as Node | undefined;

interface Found {
  readonly node: Node;
  /** From the nearest one outwards. */
  readonly above: readonly Node[];
}
interface Source {
  readonly file: string;
  readonly text: string;
  readonly nodes: readonly Found[];
  readonly code: (node: Node) => string;
  readonly line: (node: Node) => string;
}
const SERVER = join(import.meta.dirname, '../server');
const read = (file: string): Source => {
  const text = readFileSync(join(SERVER, file), 'utf8');
  const { program, errors } = parseSync(file, text, { lang: 'ts', sourceType: 'module' });
  if (errors.length) throw new Error(`${file} cannot be read: ${errors[0]!.message}`);
  const nodes: Found[] = [];
  const visit = (value: unknown, above: readonly Node[]): void => {
    if (Array.isArray(value)) for (const one of value) visit(one, above);
    else if (isNode(value)) {
      nodes.push({ node: value, above });
      const inside = [value, ...above];
      for (const part of Object.values(value)) visit(part, inside);
    }
  };
  visit(program, []);
  const code = (node: Node) => text.slice(node.start, node.end).replace(/\s+/g, ' ');
  const line = (node: Node) => `${file}:${text.slice(0, node.start).split('\n').length}`;
  return { file, text, nodes, code, line };
};
const SOURCES = (readdirSync(SERVER, { recursive: true }) as string[])
  .map((file) => file.replaceAll('\\', '/'))
  .filter((file) => /\.[cm]?tsx?$/.test(file))
  .sort()
  .map(read);
const inOneOf = (file: string, homes: readonly string[]) =>
  homes.some((home) => (home.endsWith('/') ? file.startsWith(home) : file === home));

it('reads the server that is there', () => {
  const files = SOURCES.map(({ file }) => file);
  expect(files).toEqual(
    expect.arrayContaining(['main.ts', 'media-gate.ts', 'http/routes/work.ts']),
  );
  // Nothing beside TypeScript is part of the server, or these tests would not see it.
  const others = (
    readdirSync(SERVER, { recursive: true, withFileTypes: true }) as unknown as {
      name: string;
      isFile(): boolean;
    }[]
  ).filter((each) => each.isFile() && !each.name.endsWith('.ts'));
  expect(others.map(({ name }) => name)).toEqual([]);
});

/** Every module that a file names, and how. A name that is not written out is `null`. */
function modules({ nodes }: Source) {
  return nodes.flatMap(({ node }): { from: string | null; node: Node }[] => {
    const literal = (value: Node | undefined) =>
      value?.type === 'Literal' && typeof value.value === 'string' ? value.value : null;
    switch (node.type) {
      case 'ImportDeclaration':
      case 'ExportNamedDeclaration':
      case 'ExportAllDeclaration':
      case 'ImportExpression':
      case 'TSImportType':
        return node.source ? [{ from: literal(child(node, 'source')), node }] : [];
      case 'CallExpression': {
        const callee = child(node, 'callee');
        const name = String(callee?.name ?? child(callee, 'property')?.name ?? '');
        if (name !== 'require' && name !== 'getBuiltinModule') return [];
        return [{ from: literal((node.arguments as Node[])[0]), node }];
      }
      default:
        return [];
    }
  });
}

// --- 1 --------------------------------------------------------------------------------------------

it('1. only the gate and the backup client get `MediaClient`', () => {
  const found = SOURCES.filter(({ file }) => file !== 'media.ts').flatMap((source) =>
    modules(source)
      .filter(({ from }) => from && posix.join(posix.dirname(source.file), from) === 'media.js')
      .filter(({ node }) => {
        const names = (node.specifiers ?? null) as readonly Node[] | null;
        // Without names, or with all of them under one, the class comes along.
        if (!names?.length) return true;
        return names.some(
          (one) =>
            !/^Import(Default)?Specifier$|^ExportSpecifier$/.test(one.type) ||
            child(one, one.type === 'ExportSpecifier' ? 'local' : 'imported')?.name ===
              'MediaClient',
        );
      })
      .map(() => source.file),
  );
  // `jellyfin-auth.ts` has a client of its own. The one of the backups is made in `main.ts`, in
  // `backupClients` alone (its `CONTRACT:`), because the two classes are given a factory.
  expect(found).toEqual(['main.ts', 'media-gate.ts']);
  const main = SOURCES.find(({ file }) => file === 'main.ts')!;
  const used = main.nodes.filter(
    ({ node, above }) =>
      node.type === 'Identifier' &&
      node.name === 'MediaClient' &&
      !above.some(({ type }) => type === 'ImportDeclaration'),
  );
  expect(used.length).toBeGreaterThan(0);
  for (const { above } of used)
    expect(above.some((one) => child(one, 'id')?.name === 'backupClients')).toBe(true);
});

// --- 2 --------------------------------------------------------------------------------------------

/** Those that open a database: ours, its copies, and the files that only the backup helper reads. */
const DATABASE_HOMES = [
  'db/',
  'own-copy.ts',
  'backup-verification.ts',
  'emby-snapshot-reader.ts',
  'jellyfin-backup-reader.ts',
  'jellyfin-catalog-index.ts',
  'plugin-backup.ts',
  'snapshot-copy.ts',
  'snapshot-worker.ts',
];

it('2. only the records, the two copies and the helper open a database', () => {
  const found = SOURCES.filter((source) =>
    modules(source).some(({ from }) => from === null || /^(node:)?sqlite$/.test(from)),
  ).map(({ file }) => file);
  expect(found.filter((file) => !inOneOf(file, DATABASE_HOMES))).toEqual([]);
  // A home that opens none any more would only be a hole.
  for (const home of DATABASE_HOMES)
    expect(
      found.some((file) => inOneOf(file, [home])),
      home,
    ).toBe(true);
});

// --- 3 --------------------------------------------------------------------------------------------

/** The words for people: of the interface, and of the two private messages (G). */
const WORDS = ['words.ts', 'discord/messages.ts', 'credential-message.ts'];
/** What is read in a terminal, by whoever starts one of these. */
const TERMINAL = ['index.ts', 'startup.ts', 'reset-auth.ts', 'verify-backup-cli.ts'];
/**
 * The carried modules, with texts for a developer that no answer has: the routes ask for codes. The
 * second test looks at the answers themselves. `demo.ts` has the names of the pretend world.
 */
const DEVELOPER = [
  'backup-verification.ts',
  'credentials.ts',
  'demo.ts',
  'destination-catalog-files.ts',
  'destination-catalog-helper.ts',
  'destination-catalogs.ts',
  'emby-snapshot-reader.ts',
  'jellyfin-auth.ts',
  'jellyfin-backup-retention.ts',
  'matching.ts',
  'media.ts',
  'migration.ts',
  'migration-verification.ts',
  'snapshot-files.ts',
  'snapshot-helper.ts',
  'snapshot-worker.ts',
  'source-snapshots.ts',
];
/** Two words one after the other are no code any more. */
const TWO_WORDS = /[A-Za-z][a-z’']+[,;:.!?]*\s+[A-Za-z][a-z’']+/;
const SQL =
  /\b(SELECT|INSERT|UPDATE|DELETE|CREATE|PRAGMA|WHERE|ORDER BY|BEGIN|VACUUM|AND|IS NOT)\b/;

function sentences(source: Source): string[] {
  return source.nodes.flatMap(({ node, above }) => {
    const { value } = node;
    const text =
      node.type === 'Literal'
        ? value
        : node.type === 'TemplateElement'
          ? (value as { cooked: string }).cooked
          : null;
    if (typeof text !== 'string' || !TWO_WORDS.test(text) || SQL.test(text)) return [];
    if (text.startsWith("default-src 'self'; ")) return [];
    // An error ends in the log as a code and a module, and a line of the log is for a developer.
    const goesNowhere = above.some((one) => {
      const callee = child(one, 'callee');
      const name = String(callee?.name ?? child(callee, 'property')?.name ?? '');
      if (callee?.type === 'Super') return true;
      if (one.type === 'NewExpression') return /Error$/.test(name);
      return one.type === 'CallExpression' && (name === 'log' || /Error$/.test(name));
    });
    // A header of an answer, by its name.
    const [property] = above;
    const isHeader =
      property?.type === 'Property' && /^[A-Z][\w-]+$/.test(String(child(property, 'key')?.value));
    return goesNowhere || isHeader ? [] : [`${source.line(node)} ${JSON.stringify(text)}`];
  });
}

let s: Scenario | undefined;
afterEach(async () => {
  await s?.close();
  s = undefined;
});

describe('3. No sentence for people outside their homes', () => {
  it('stands in the server', () => {
    const homes = [...WORDS, ...TERMINAL, ...DEVELOPER];
    const found = SOURCES.filter(({ file }) => !inOneOf(file, homes)).flatMap(sentences);
    expect(found).toEqual([]);
    // The search does find them where they are.
    for (const file of ['discord/messages.ts', 'credential-message.ts', ...DEVELOPER])
      expect(sentences(SOURCES.find((source) => source.file === file)!), file).not.toEqual([]);
  });

  it('is in an answer: only codes, times, IDs and the names of others', async () => {
    s = await startScenario({ prepare: (_change, world) => world.files.makeEmby() });
    // As many different answers as this world has, the refused ones too.
    s.world.inject({
      service: 'jellyfin',
      call: 'make_account',
      fault: { kind: 'status', status: 403 },
    });
    await s.makes('pepper_moth', 1);
    await s.makes('cobalt', 1);
    await s.makes('shut_door', 1);
    s.world.emby.state.get('juniper').policy.IsAdministrator = true;
    await s.pass(5);
    for (const file of ['jellyfin', 'emby_history'] as const)
      await s.ask('POST /api/backups/run', { file });
    await s.t.until(
      async () => (await s!.settings()).backups.status.jellyfin.last_made_at !== null,
      15_000,
    );
    const { people } = await s.state();
    for (const { id } of people) await s.ask('GET /api/people/:id', undefined, { id });
    await s.ask('GET /api/matches');
    await s.ask('GET /api/history', undefined, { query: '?find=moth' });
    await s.ask('GET /api/people/:id', undefined, { id: 99_999 });
    await s.ask('POST /api/people', { request_id: uuid(), name: ' Not a name / ' });
    await s.ask('POST /api/people', { request_id: 'no', name: 5 });
    await s.ask('PUT /api/settings/emby', { seen: 'old', url: 'not an address', key: null });
    const { token } = s.world.discord;
    await s.ask('POST /api/settings/discord/look', { token, server_id: null });
    await s.t.send('GET', '/api/no-such-route', { headers: s.t.mine() });

    /** Names that others gave: people, accounts, roles, servers, plans. */
    const { jellyfin, emby, discord } = s.world;
    const names = new Set<string>([
      ...[...jellyfin.state.accounts.values(), ...emby.state.accounts.values()].map(
        ({ name }) => name,
      ),
      ...[...discord.gateway.members.values()].flatMap(({ username, nick }) => [
        username,
        nick ?? username,
      ]),
      ...(await s.settings()).plans.plans.map(({ name }) => name),
      // The display name of somebody in Discord, by whom an account is found (`demo.ts`).
      'Sable Finch',
    ]);
    const wrong: string[] = [];
    const look = (value: unknown, field: string, route: string): void => {
      if (typeof value === 'string') {
        // Of a second and a third account, the name with its number.
        if (/^\S*$/.test(value) || names.has(value.replace(/_[23]$/, ''))) return;
        // What Discord says about its servers and roles in "look", and nothing else.
        if (field === 'name' && route.endsWith('/look')) return;
        wrong.push(`${route} ${field}: ${value}`);
      } else if (Array.isArray(value)) for (const one of value) look(one, field, route);
      else if (value && typeof value === 'object')
        for (const [name, one] of Object.entries(value)) look(one, name, route);
    };
    for (const { route, text } of s.answers) look(JSON.parse(text), '', route);
    expect(wrong).toEqual([]);
    expect(new Set(s.answers.map(({ status }) => status)).size).toBeGreaterThan(3);
  }, 40_000);
});

// --- 4 --------------------------------------------------------------------------------------------

it('4. no known password, key or token can be read in a column of the records', async () => {
  s = await startScenario();
  const secrets = watchSecrets(s);
  // One login arrived, one was refused and is kept, and one has no known result.
  await s.makes('pepper_moth', 1);
  await s.makes('shut_door', 1);
  s.world.inject({ service: 'jellyfin', call: 'make_account', fault: { kind: 'lost' } });
  s.world.inject({
    service: 'jellyfin',
    call: 'sign_in',
    times: Infinity,
    when: ({ target }) => target === 'cobalt',
    fault: { kind: 'status', status: 503 },
  });
  await s.makes('cobalt', 1);
  const body = { seen: s.t.seen('shut_door'), account: s.ids('jellyfin', 'shut_door')[0] };
  const { id } = s.t.person('shut_door');
  expect((await s.ask('POST /api/people/:id/login/show', body, { id })).status).toBe(200);
  await s.t.signIn();
  // Two keys, the token of the bot, the owner's password, our key, two passwords, two sessions.
  expect(secrets.known().length).toBeGreaterThanOrEqual(9);
  expect(secrets.columns()).toEqual([]);
  expect(secrets.files()).toEqual([]);
  expect(secrets.log()).toEqual([]);
  expect(secrets.answers()).toEqual([]);
  // They are there all the same, for the app, and are found where they are not hidden.
  expect(s.t.records().setting('emby').key).toBe(s.world.emby.key);
}, 30_000);

// --- 5 --------------------------------------------------------------------------------------------

/** What `server/media.ts` can do and the new app never does: this list, and nothing beside it. */
const NEVER_CALLED = [
  'addPlaylistItems',
  'catalogItems',
  'clonePlayedItems',
  'createPlaylist',
  'markFavorite',
  'markPlayed',
  'migrationItems',
  'migrationState',
  'playlistItems',
  'playlists',
  'renameUser',
  'setPassword',
  'setUserImage',
  'userImage',
  'watchedItems',
];

it('5. nothing calls what the media client can do and the app does not need', () => {
  const client = SOURCES.find(({ file }) => file === 'media.ts')!;
  const methods = client.nodes.flatMap(({ node, above }) =>
    node.type === 'MethodDefinition' &&
    node.accessibility !== 'private' &&
    node.kind === 'method' &&
    child(
      above.find(({ type }) => type === 'ClassDeclaration'),
      'id',
    )?.name === 'MediaClient'
      ? [String(child(node, 'key')!.name)]
      : [],
  );
  // Each is still there, and whatever the app does not use is on the list.
  const used = (name: string, { file, nodes, line }: Source) =>
    nodes.flatMap(({ node, above }) => {
      const key = child(node, node.type === 'MemberExpression' ? 'property' : 'key');
      const by_name =
        (node.type === 'MemberExpression' && !node.computed && key?.name === name) ||
        (node.type === 'Property' && above[0]?.type === 'ObjectPattern' && key?.name === name) ||
        (node.type === 'Literal' && node.value === name);
      // The name of a kind of read there, not of a method.
      const other = file === 'media-workload.ts' && name === 'playlists' && node.type === 'Literal';
      return by_name && !other ? [`${line(node)} ${name}`] : [];
    });
  const others = SOURCES.filter(({ file }) => file !== 'media.ts');
  const unused = methods.filter((name) => others.every((source) => !used(name, source).length));
  expect(NEVER_CALLED.flatMap((name) => others.flatMap((source) => used(name, source)))).toEqual(
    [],
  );
  expect(unused.sort()).toEqual(NEVER_CALLED);
});

// --- 6 --------------------------------------------------------------------------------------------

const INPUT = 'http/input.ts';
const OUTSIDE = [
  'media-gate.ts',
  'source-snapshots.ts',
  'destination-catalogs.ts',
  'discord/',
  'http/session.ts',
  'http/setup.ts',
];
/** Section 5, "homes for casts": where each of these may be made of something else. */
const CAST_HOMES: Readonly<Record<string, readonly string[]>> = {
  Refusal: ['refuse.ts'],
  Secret: [INPUT, 'db/', 'work/make.ts'],
  PersonId: [INPUT, 'db/'],
  AccountId: [INPUT, 'db/'],
  WorkId: [INPUT, 'db/'],
  HistoryId: [INPUT, 'db/'],
  PlanId: [INPUT, 'db/'],
  Seen: [INPUT, 'people/seen.ts'],
  Occasion: ['db/', 'readings.ts'],
  DiscordId: [INPUT, 'db/', ...OUTSIDE],
  ServerId: [INPUT, 'db/', ...OUTSIDE],
  ServerAccountId: [INPUT, 'db/', ...OUTSIDE],
  FileId: [INPUT, 'db/', ...OUTSIDE],
  Fingerprint: [INPUT, 'db/', ...OUTSIDE],
  StepRef: ['db/'],
  NameFree: ['media-gate.ts'],
};
/** One that turns what it is given into any type: only what decrypts, reads a row or a request. */
const GENERIC_HOMES = ['crypto.ts', 'db/', INPUT, 'snapshot-files.ts'];

/** The names of the types in this one, without what they are made of. */
function typesIn(node: unknown, found = new Set<string>()): Set<string> {
  if (Array.isArray(node)) for (const one of node) typesIn(one, found);
  else if (isNode(node)) {
    if (node.type === 'TSTypeReference') {
      const name = child(node, 'typeName')!;
      found.add(String(name.name ?? child(name, 'right')?.name));
    }
    // `import('./answers.js').PersonId` names one too.
    const { qualifier } = node;
    if (isNode(qualifier)) found.add(String(qualifier.name ?? child(qualifier, 'right')?.name));
    for (const part of Object.values(node)) typesIn(part, found);
  }
  return found;
}
/** Every named type that has one of ours somewhere in it. */
const HOLDERS = (() => {
  const inside = new Map<string, Set<string>>();
  for (const { nodes } of SOURCES)
    for (const { node } of nodes)
      if (node.type === 'TSTypeAliasDeclaration' || node.type === 'TSInterfaceDeclaration') {
        const name = String(child(node, 'id')!.name);
        const parts = typesIn([node.typeAnnotation, node.body, node.extends]);
        for (const one of (node.extends as Node[] | undefined) ?? [])
          parts.add(String(child(one, 'expression')?.name));
        inside.set(name, new Set([...(inside.get(name) ?? []), ...parts]));
      }
  const holders = new Set(Object.keys(CAST_HOMES));
  for (let before = 0; before !== holders.size;) {
    before = holders.size;
    for (const [name, parts] of inside)
      if ([...parts].some((one) => holders.has(one))) holders.add(name);
  }
  return holders;
})();

/**
 * Casts of an object that is written out there and then, whose parts are all of the right type. Each
 * joins what the compiler cannot follow over the two servers, or over the kinds of work.
 */
const JOINED: Readonly<Record<string, readonly string[]>> = {
  'work/access.ts': ['({ server, server_id, account_id, name }) as Target'],
  'http/routes/actions.ts': ["{ ...wanted, person_id, by: 'owner', request_id } as NewWork"],
  'readings.ts': ['{ ...read, server, server_id } as AccountRead'],
};

function forged(source: Source): string[] {
  const { file, nodes, code, line } = source;
  const mayMake = (names: Iterable<string>) =>
    [...names].every((name) => !(name in CAST_HOMES) || inOneOf(file, CAST_HOMES[name]!));
  return nodes.flatMap(({ node, above }): string[] => {
    const wrong = [`${line(node)} ${code(node).slice(0, 90)}`];
    if (node.type === 'TSAnyKeyword') return wrong;
    // A function that says of anything that it is one of ours. Of a known type it only chooses.
    if (node.type === 'TSTypePredicate') {
      const type = typesIn(node.typeAnnotation);
      const of_what = above.find((one) => Array.isArray(one.params))?.params as Node[];
      const from = of_what.map((one) => child(child(one, 'typeAnnotation'), 'typeAnnotation'));
      const anything = from.some(
        (one) => !one || /^TS(Unknown|String|Number|Any|Object)Keyword$/.test(one.type),
      );
      // Two in the server choose among objects by a field, without naming one of ours.
      return anything && !mayMake(type) ? wrong : [];
    }
    if (node.type !== 'TSAsExpression' && node.type !== 'TSTypeAssertion') return [];
    let from = child(node, 'expression')!;
    while (from.type === 'ParenthesizedExpression') from = child(from, 'expression')!;
    const type = child(node, 'typeAnnotation')!;
    const names = typesIn(type);
    if (type.type === 'TSNeverKeyword')
      return child(node, 'expression')!.value === null ? [] : wrong;
    // An empty list has none of them in it.
    if (from.type === 'ArrayExpression' && !(from.elements as unknown[]).length) return [];
    if (!mayMake(names)) return wrong;
    if ([...names].some((name) => name in CAST_HOMES)) return [];
    const generic = above.some((one) =>
      (child(one, 'typeParameters')?.params as Node[] | undefined)?.some(
        ({ name }) => (name as unknown as Node).name === code(type),
      ),
    );
    if (generic && !inOneOf(file, GENERIC_HOMES)) {
      // The one in the gate chooses between the two servers by a word that is no type of ours.
      return from.type === 'Literal' || code(type) === 'S' ? [] : wrong;
    }
    const holds = [...names].some((name) => HOLDERS.has(name));
    // Past `unknown` the compiler checks nothing any more, and in an object not each part.
    const unchecked =
      from.type === 'ObjectExpression' ||
      ((from.type === 'TSAsExpression' || from.type === 'TSTypeAssertion') &&
        code(child(from, 'typeAnnotation')!) === 'unknown');
    if (!holds || !unchecked || inOneOf(file, ['db/', 'media-gate.ts'])) return [];
    return JOINED[file]?.includes(code(node)) ? [] : wrong;
  });
}

/** Whatever would keep the proof when a step is changed or read back, where a spread loses it. */
function copied(source: Source): string[] {
  const { file, nodes, code, line } = source;
  if (file.startsWith('db/')) return [];
  const proofs = /\b(StepRef|NameFree)\b/.test(source.text) || file.startsWith('work/');
  return nodes.flatMap(({ node, above }) => {
    const wrong = [`${line(node)} ${code(node).slice(0, 90)}`];
    const callee = node.type === 'CallExpression' ? code(child(node, 'callee')!) : '';
    if (proofs && /^(Object\.(assign|create|defineProperties)|structuredClone)$/.test(callee))
      return wrong;
    // What was read as text is `unknown` until it was looked at.
    if (proofs && callee === 'JSON.parse' && !/\bas unknown$/.test(code(above[0]!))) return wrong;
    if (proofs && /^Reflect\./.test(callee)) return wrong;
    return [];
  });
}

describe('6. A secret, an ID, an occasion, a refusal and the two proofs', () => {
  it('are made by a cast only in their homes', () => {
    expect(SOURCES.flatMap(forged)).toEqual([]);
    // The two proofs are made once each, and a refusal once.
    const made = (name: string) =>
      SOURCES.flatMap(({ file, nodes }) =>
        nodes.flatMap(({ node }) =>
          node.type === 'TSAsExpression' && typesIn(node.typeAnnotation).has(name) ? [file] : [],
        ),
      );
    expect(made('StepRef')).toEqual(['db/change.ts']);
    expect(made('NameFree')).toEqual(['media-gate.ts']);
    expect(made('Refusal')).toEqual(['refuse.ts']);
  });

  it('are never copied with the proof on them', () => {
    expect(SOURCES.flatMap(copied)).toEqual([]);
  });
});
