// The six structure tests of decision J (docs/rewrite/design/04-architecture.md), task 3.4. Each
// reads every source file below `server/`, whatever is there: a new file is read by all of them
// without being named here. Only the homes, which are the exceptions the design names, and the few
// places that are right although they look wrong are written down. Each of those must still be there
// and still be needed, or the test fails. The import rules of the three shared files are in
// `contracts.test.ts`.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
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
const child = (node: Node | null | undefined, field: string) => node?.[field] as Node | undefined;
const list = (node: Node | null | undefined, field: string) =>
  (node?.[field] ?? []) as readonly Node[];
/** Of an identifier, or of a name in quotes. */
const nameOf = (node: Node | null | undefined) => String(node?.name ?? node?.value ?? '');

interface Found {
  readonly node: Node;
  /** From the nearest one outwards. */
  readonly above: readonly Node[];
}
interface Source {
  readonly file: string;
  readonly text: string;
  readonly nodes: readonly Found[];
  /** What a name is given where it is declared. `null` when it is declared more than once. */
  readonly consts: ReadonlyMap<string, Node | null>;
  readonly code: (node: Node) => string;
  /** The place and the beginning of what stands there, for a failure. */
  readonly at: (node: Node) => string;
}
const SERVER = join(import.meta.dirname, '../server');
const read = (file: string): Source => {
  const text = readFileSync(join(SERVER, file), 'utf8');
  const { program, errors } = parseSync(file, text, { lang: 'ts', sourceType: 'module' });
  if (errors.length) throw new Error(`${file} cannot be read: ${errors[0]!.message}`);
  const nodes: Found[] = [];
  const consts = new Map<string, Node | null>();
  const visit = (value: unknown, above: readonly Node[]): void => {
    if (Array.isArray(value)) for (const one of value) visit(one, above);
    else if (isNode(value)) {
      nodes.push({ node: value, above });
      if (value.type === 'VariableDeclarator') {
        const name = nameOf(child(value, 'id'));
        const once = above[0]!.kind === 'const' && !consts.has(name);
        consts.set(name, once ? (child(value, 'init') ?? null) : null);
      }
      const inside = [value, ...above];
      for (const part of Object.values(value)) visit(part, inside);
    }
  };
  visit(program, []);
  const code = (node: Node) => text.slice(node.start, node.end).replace(/\s+/g, ' ');
  const at = (node: Node) =>
    `${file}:${text.slice(0, node.start).split('\n').length} ${code(node).slice(0, 90)}`;
  return { file, text, nodes, consts, code, at };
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

// --- what a text says -----------------------------------------------------------------------------

const WRAPPED = /^(ParenthesizedExpression|TS(As|Satisfies|NonNull)Expression|TSTypeAssertion)$/;
/** Without brackets, and without what only the compiler reads. */
function bare(node: Node | null | undefined): Node | undefined {
  let inside = node ?? undefined;
  while (inside && WRAPPED.test(inside.type)) inside = child(inside, 'expression');
  return inside;
}
/** Of `x.name`, `x[name]` and `name`: the name, when it is written out. */
function calledAs(source: Source, callee: Node | undefined): string {
  const inside = bare(callee?.type === 'ChainExpression' ? child(callee, 'expression') : callee);
  if (inside?.type !== 'MemberExpression') return nameOf(inside);
  const key = child(inside, 'property')!;
  return inside.computed ? (written(source, key) ?? '') : nameOf(key);
}

/** Stands in a text for a part that only the running app knows. */
const VALUE = '¤';
/** The text that an expression makes, however it is put together. */
function textOf(source: Source, node: Node | null | undefined, inside: readonly Node[] = []) {
  const deep = (one: Node | null | undefined): string => {
    const it = bare(one);
    if (!it || inside.includes(it)) return VALUE;
    const args = list(it, 'arguments');
    switch (it.type) {
      case 'Literal':
        return typeof it.value === 'string' || typeof it.value === 'number'
          ? String(it.value)
          : VALUE;
      case 'TemplateLiteral':
        return list(it, 'quasis')
          .map(({ value }) => (value as { cooked: string }).cooked)
          .reduce((all, more, n) => all + deep(list(it, 'expressions')[n - 1]) + more);
      case 'BinaryExpression':
        return it.operator === '+' ? deep(child(it, 'left')) + deep(child(it, 'right')) : VALUE;
      case 'Identifier': {
        const value = bare(source.consts.get(nameOf(it)));
        const isText = /^(Literal|TemplateLiteral|BinaryExpression|CallExpression)$/;
        return value && isText.test(value.type) ? textOf(source, value, [it, ...inside]) : VALUE;
      }
      case 'CallExpression': {
        const callee = child(it, 'callee');
        const on = child(callee, 'object');
        if (joins(it) === 'concat') return [on, ...args].map(deep).join('');
        if (joins(it) !== 'join') return VALUE;
        const parts = bare(on);
        const array = parts?.type === 'Identifier' ? bare(source.consts.get(nameOf(parts))) : parts;
        if (array?.type !== 'ArrayExpression') return VALUE;
        return list(array, 'elements')
          .map(deep)
          .join(args[0] ? deep(args[0]) : ',');
      }
      default:
        return VALUE;
    }
  };
  return deep(node);
}
/** `join` or `concat`, when it is called on something. */
function joins(node: Node | undefined): 'join' | 'concat' | null {
  if (node?.type !== 'CallExpression' || child(node, 'callee')?.type !== 'MemberExpression')
    return null;
  const name = nameOf(child(child(node, 'callee'), 'property'));
  return name === 'join' || name === 'concat' ? name : null;
}
/** The text, when all of it is known. */
function written(source: Source, node: Node | null | undefined): string | null {
  const text = textOf(source, node);
  return text.includes(VALUE) ? null : text;
}
/** Every text of a file, each one whole. A part of one is not listed by itself. */
const texts = (() => {
  const known = new Map<Source, readonly (Found & { readonly text: string })[]>();
  const isPart = (above: readonly Node[]): boolean => {
    const [first, second, third] = above.filter(({ type }) => !WRAPPED.test(type));
    if (first?.type === 'TemplateLiteral') return true;
    if (first?.type === 'BinaryExpression') return first.operator === '+';
    if (first?.type === 'CallExpression') return joins(first) !== null;
    if (first?.type === 'MemberExpression') return joins(second) !== null;
    return first?.type === 'ArrayExpression' && joins(third) === 'join';
  };
  return (source: Source) => {
    if (!known.has(source))
      known.set(
        source,
        source.nodes.flatMap(({ node, above }) => {
          const isText =
            (node.type === 'Literal' && typeof node.value === 'string') ||
            node.type === 'TemplateLiteral' ||
            (node.type === 'BinaryExpression' && node.operator === '+') ||
            joins(node) !== null;
          return isText && !isPart(above) ? [{ node, above, text: textOf(source, node) }] : [];
        }),
      );
    return known.get(source)!;
  };
})();

// --- what a file loads ----------------------------------------------------------------------------

/** Every module that a file names. A name that is not written out is `null`. */
function modules(source: Source) {
  return source.nodes.flatMap(({ node }): { from: string | null; node: Node }[] =>
    /^(Import|Export(Named|All))Declaration$|^ImportExpression$|^TSImportType$/.test(node.type) &&
    node.source
      ? [{ from: written(source, child(node, 'source')), node }]
      : [],
  );
}
/** The file of the server that it is, as `media.ts`. */
const fileOf = ({ file }: Source, from: string) =>
  from.startsWith('.')
    ? posix
        .relative('/app/server', posix.join('/app/server', posix.dirname(file), from))
        .replace(/\.js$/, '.ts')
    : from;
/**
 * Loading a module in any other way than by `import` with its name written out: the tests about
 * modules could not see which. Nothing in the server needs one.
 */
function hidden(source: Source): string[] {
  const { nodes, at } = source;
  const loads = /^(require|createRequire|getBuiltinModule|dlopen|eval)$/;
  return [
    ...modules(source)
      .filter(({ from }) => from === null || /^(node:)?(module|vm)$/.test(from))
      .map(({ node }) => at(node)),
    ...nodes
      .filter(
        ({ node }) =>
          (node.type === 'Identifier' && loads.test(nameOf(node))) ||
          (node.type === 'NewExpression' && nameOf(child(node, 'callee')) === 'Function'),
      )
      .map(({ node, above }) => at(above[0] ?? node)),
    ...texts(source)
      .filter(({ text }) => loads.test(text))
      .map(({ node }) => at(node)),
  ];
}
/** The values that a file hands out. A type makes nothing. */
function exported({ nodes }: Source): string[] {
  return nodes.flatMap(({ node }) => {
    if (node.type === 'ExportDefaultDeclaration') return ['default'];
    if (node.type === 'ExportAllDeclaration') return node.exportKind === 'type' ? [] : ['*'];
    if (node.type !== 'ExportNamedDeclaration' || node.exportKind === 'type') return [];
    const made = child(node, 'declaration');
    if (made?.type.startsWith('TS')) return [];
    return [
      ...list(node, 'specifiers')
        .filter(({ exportKind }) => exportKind !== 'type')
        .map((one) => nameOf(child(one, 'exported'))),
      ...(made ? [made, ...list(made, 'declarations')] : [])
        .filter((one) => one.id)
        .map((one) => nameOf(child(one, 'id'))),
    ];
  });
}

// --- 1 --------------------------------------------------------------------------------------------

/** What the gate hands out. A client is not among it, and neither is a way to make one. */
const FROM_THE_GATE = ['MarkRefusedError', 'StepSentTwiceError', 'createMediaGate'];

describe('1. Only the gate and the backup client get `MediaClient`', () => {
  const inFile = (name: string) => SOURCES.find(({ file }) => file === name)!;
  /** Each place that says a name, in a text too, but for those that import it. */
  const said = (source: Source, name: string) => [
    ...source.nodes.filter(
      ({ node, above }) =>
        node.type === 'Identifier' &&
        node.name === name &&
        !above.some(({ type }) => type === 'ImportDeclaration'),
    ),
    ...texts(source).filter(({ text }) => text === name),
  ];

  it('from its module, which loads in no hidden way', () => {
    expect(SOURCES.flatMap(hidden)).toEqual([]);
    const found = SOURCES.filter(({ file }) => file !== 'media.ts').flatMap((source) =>
      modules(source)
        .filter(({ from }) => from && /^(.*\/)?media(\.[cm]?[jt]s)?$/.test(fileOf(source, from)))
        .filter(({ from }) => !from!.startsWith('.') || fileOf(source, from!) === 'media.ts')
        .filter(({ node }) => {
          const names = (node.specifiers ?? null) as readonly Node[] | null;
          // Without names, or with all of them under one, the class comes along.
          if (!names?.length) return true;
          return names.some(
            (one) =>
              !/^Import(Default)?Specifier$|^ExportSpecifier$/.test(one.type) ||
              nameOf(child(one, one.type === 'ExportSpecifier' ? 'local' : 'imported')) ===
                'MediaClient',
          );
        })
        .map(() => source.file),
    );
    // `jellyfin-auth.ts` has a client of its own. The one of the backups is made in `main.ts`, in
    // `backupClients` alone (its `CONTRACT:`), because the two classes are given a factory.
    expect(found).toEqual(['main.ts', 'media-gate.ts']);
  });

  it('and none of the three hands it on, or something that makes one', () => {
    // `media.ts` says the name once, where it declares the class: it has no factory of its own.
    expect(said(inFile('media.ts'), 'MediaClient').map(({ above }) => above[0]!.type)).toEqual([
      'ClassDeclaration',
    ]);
    expect(exported(inFile('media-gate.ts')).sort()).toEqual(FROM_THE_GATE);
    // Under another name it could not be followed here.
    for (const { node } of SOURCES.flatMap(({ nodes }) => nodes))
      if (node.type === 'ImportSpecifier' && nameOf(child(node, 'imported')) === 'MediaClient')
        expect(nameOf(child(node, 'local'))).toBe('MediaClient');

    const used = said(inFile('main.ts'), 'MediaClient');
    expect(used.length).toBeGreaterThan(0);
    for (const { above } of used)
      expect(above.some((one) => nameOf(child(one, 'id')) === 'backupClients')).toBe(true);
    // Declared, and given once to the two classes of the nightly files.
    const factory = SOURCES.flatMap((source) =>
      said(source, 'backupClients').map(({ above }) =>
        above[0]!.type === 'FunctionDeclaration'
          ? `${source.file} declares it`
          : `${source.file} ${source.code(above[1]!)}`,
      ),
    );
    expect(factory).toEqual([
      'main.ts clientFactory: backupClients(client_factory, observe_only)',
      'main.ts declares it',
    ]);
  });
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
/** All that the other files take from them, types aside. None of it is a database or returns one. */
const FROM_THE_DATABASES = [
  'OwnCopy',
  'dataFiles',
  'inspectJellyfinBackupManifest',
  'openRecords',
  'verifyBackup',
];

/** What a home hands out that is a database, or returns one. */
function handedOut(source: Source): string[] {
  const { nodes, consts } = source;
  const isType = (node: unknown) => typesIn(node).has('DatabaseSync');
  const declared = new Set(
    nodes
      .filter(({ node }) => node.type === 'Identifier' && isType(node.typeAnnotation))
      .map(({ node }) => nameOf(node)),
  );
  const functions = nodes.filter(({ node }) => /Function(Declaration|Expression)$/.test(node.type));
  const returns = (made: Node): boolean => {
    if (made.returnType) return isType(made.returnType);
    const body = child(made, 'body');
    if (body?.type !== 'BlockStatement') return isOne(body);
    return nodes.some(
      ({ node, above }) =>
        node.type === 'ReturnStatement' &&
        above.find(({ type }) => /Function(Declaration|Expression)$/.test(type)) === made &&
        isOne(child(node, 'argument')),
    );
  };
  const asked = new Set<Node>();
  const isOne = (value: Node | null | undefined): boolean => {
    const it = bare(value);
    if (!it || asked.has(it)) return false;
    asked.add(it);
    const parts = ['properties', 'elements', 'expressions'].flatMap((field) => list(it, field));
    const deeper = ['value', 'argument', 'consequent', 'alternate', 'left', 'right'];
    let found: boolean;
    if (it.type === 'Identifier')
      found =
        nameOf(it) === 'DatabaseSync' || declared.has(nameOf(it)) || isOne(consts.get(nameOf(it)));
    else if (it.type === 'NewExpression') found = nameOf(child(it, 'callee')) === 'DatabaseSync';
    else if (it.type === 'CallExpression')
      found = functions.some(
        ({ node, above }) =>
          nameOf(child(node, 'id') ?? child(above[0], 'id')) === nameOf(child(it, 'callee')) &&
          returns(node),
      );
    else if (/Function(Declaration|Expression)$/.test(it.type)) found = returns(it);
    else if (/^(Object|Array|Conditional|Logical|Await|Sequence)Expression$/.test(it.type))
      found = [...parts, ...deeper.map((field) => child(it, field))].some(
        (one) => isNode(one) && isOne(one.type === 'Property' ? child(one, 'value') : one),
      );
    else found = false;
    asked.delete(it);
    return found;
  };
  return nodes
    .flatMap(({ node, above }) => {
      const wrong = [node];
      if (/^Export(Named|All)Declaration$/.test(node.type)) {
        const made = child(node, 'declaration');
        if (/^(node:)?sqlite$/.test(nameOf(child(node, 'source')))) return wrong;
        if (list(node, 'specifiers').some((one) => isOne(child(one, 'local')))) return wrong;
        if (made?.type === 'FunctionDeclaration') return returns(made) ? wrong : [];
        return list(made, 'declarations').some(
          (one) => isType(child(one, 'id')?.typeAnnotation) || isOne(child(one, 'init')),
        )
          ? wrong
          : [];
      }
      if (node.type === 'ExportDefaultDeclaration')
        return isOne(child(node, 'declaration')) ? wrong : [];
      // What a class that goes out shows of itself.
      const shown =
        !/^(private|protected)$/.test(String(node.accessibility)) &&
        child(node, 'key')?.type !== 'PrivateIdentifier' &&
        above.some(({ type }) => /^Export/.test(type));
      if (!shown) return [];
      if (node.type === 'MethodDefinition') return returns(child(node, 'value')!) ? wrong : [];
      if (node.type === 'TSParameterProperty')
        return isType(child(node, 'parameter')?.typeAnnotation) ? wrong : [];
      return node.type === 'PropertyDefinition' &&
        (isType(node.typeAnnotation) || isOne(child(node, 'value')))
        ? wrong
        : [];
    })
    .map(source.at);
}

describe('2. Only the records, the two copies and the helper open a database', () => {
  it('and nobody else names the module, in whatever way', () => {
    expect(SOURCES.flatMap(hidden)).toEqual([]);
    const found = SOURCES.filter((source) =>
      texts(source).some(({ text }) => /^¤?(node:)?(better-)?sqlite3?$/i.test(text)),
    ).map(({ file }) => file);
    expect(found.filter((file) => !inOneOf(file, DATABASE_HOMES))).toEqual([]);
    // A home that opens none any more would only be a hole.
    for (const home of DATABASE_HOMES)
      expect(
        found.some((file) => inOneOf(file, [home])),
        home,
      ).toBe(true);
  });

  it('and none of them hands one out', () => {
    const homes = SOURCES.filter(({ file }) => inOneOf(file, DATABASE_HOMES));
    expect(homes.flatMap(handedOut)).toEqual([]);
    const taken = SOURCES.filter((source) => !homes.includes(source)).flatMap((source) =>
      modules(source)
        .filter(({ from }) => from && inOneOf(fileOf(source, from), DATABASE_HOMES))
        .filter(({ node }) => (node.importKind ?? node.exportKind) !== 'type')
        .flatMap(({ node }) => {
          const names = list(node, 'specifiers').filter(({ importKind }) => importKind !== 'type');
          return names.length
            ? names.map((one) => nameOf(child(one, 'imported') ?? child(one, 'local')))
            : [source.at(node)];
        }),
    );
    expect([...new Set(taken)].sort()).toEqual(FROM_THE_DATABASES);
  });
});

// --- 3 --------------------------------------------------------------------------------------------

/** The words for people: of the two private messages (G). Those of the interface are not here. */
const WORDS = ['discord/messages.ts', 'credential-message.ts'];
/** What is read in a terminal, by whoever starts one of these. */
const TERMINAL = ['index.ts', 'startup.ts', 'reset-auth.ts', 'verify-backup-cli.ts'];
/**
 * The carried modules, with texts for a developer that no answer has: the routes ask for codes. The
 * last test looks at the answers themselves. `demo.ts` has the names of the pretend world. Each may
 * have as many as it has today, not counting those of errors that are thrown. If you take one away,
 * count down. If you need one more, write a code and let the interface have the sentence.
 */
const DEVELOPER: Readonly<Record<string, number>> = {
  'backup-verification.ts': 6,
  'credentials.ts': 2,
  'demo.ts': 22,
  'destination-catalog-files.ts': 12,
  'destination-catalog-helper.ts': 2,
  'destination-catalogs.ts': 14,
  'emby-snapshot-reader.ts': 4,
  'jellyfin-auth.ts': 4,
  'jellyfin-backup-retention.ts': 1,
  'matching.ts': 15,
  'media.ts': 11,
  'migration.ts': 3,
  'migration-verification.ts': 1,
  'snapshot-files.ts': 2,
  'snapshot-helper.ts': 2,
  'snapshot-worker.ts': 4,
  'source-snapshots.ts': 14,
};
/** Texts with a gap in them that are no sentence. `¤` is a part that only the running app knows. */
const NO_SENTENCE: Readonly<Record<string, readonly string[]>> = {
  // A header, and the first lines of an answer that is written by hand.
  'http/errors.ts': ['application/json; charset=utf-8', 'HTTP/1.1 ¤ ¤\r\n¤\r\n¤'],
  // Parts of keys that are only compared.
  'people/links.ts': ['unknown ¤'],
  'people/seen.ts': ['setting ¤'],
  'work/move.ts': ['slot ¤'],
  // The header that Discord wants.
  'setup-discord.ts': ['Bot ¤'],
};
/** Who reads the text of an error: into a log, a terminal or a state that no answer shows. */
const READS_ERRORS: Readonly<Record<string, number>> = {
  'credentials.ts': 2,
  'destination-catalogs.ts': 1,
  'http/errors.ts': 5,
  'media.ts': 1,
  'migration.ts': 1,
  'reset-auth.ts': 1,
  'verify-backup-cli.ts': 1,
};

/**
 * Two words one after the other are no code any more, and neither is a word beside a gap. Numbers
 * and signs may stand between them.
 */
const TWO_WORDS = /(?:\p{L}[\p{L}’']*|¤)[^\p{L}\s¤]*\s[^\p{L}¤]*(?:\p{L}[\p{L}’']*|¤)/u;
/** A piece of SQL, by how it begins. Only the homes of the databases have any. */
const SQL =
  /^[\s(¤]*(?:(?:SELECT|INSERT|UPDATE|DELETE|CREATE|DROP|ATTACH|DETACH|PRAGMA|WHERE|ORDER BY|BEGIN|COMMIT|VACUUM|AND)\b|[A-Za-z_]+ ?(?:[=>]|IN\b))/;
/** A route, or a request to a media server: a method and an address. */
const REQUEST = /^(GET|POST|PUT|PATCH|DELETE) [\w/:.-]+$/;

/** An error that somebody catches. Its text is read by nobody but `READS_ERRORS`. */
function isThrown(source: Source, above: readonly Node[]): boolean {
  const made = above.findIndex(
    (one) =>
      child(one, 'callee')?.type === 'Super' ||
      (one.type === 'NewExpression' && /Error$/.test(calledAs(source, child(one, 'callee')))),
  );
  if (made < 0) return false;
  if (child(above[made], 'callee')?.type === 'Super') {
    const home = above.find(({ type }) => /^Class(Declaration|Expression)$/.test(type));
    return /Error$/.test(nameOf(child(home, 'superClass')));
  }
  const goesTo = (around: readonly Node[]) =>
    around.find(
      ({ type }) => !WRAPPED.test(type) && !/^(Conditional|Logical)Expression$/.test(type),
    )!;
  const isGiven = (to: Node) =>
    to.type === 'CallExpression' && /^(reject|fail)/.test(calledAs(source, child(to, 'callee')));
  const to = goesTo(above.slice(made + 1));
  if (/^(Throw|Return)Statement$|^ArrowFunctionExpression$/.test(to.type)) return true;
  if (isGiven(to)) return true;
  // Given a name first, and thrown by it.
  const name =
    to.type === 'VariableDeclarator'
      ? nameOf(child(to, 'id'))
      : to.type === 'AssignmentExpression'
        ? nameOf(child(to, 'left'))
        : '';
  return (
    name !== '' &&
    source.nodes.some(({ node, above: around }) => {
      if (node.type !== 'Identifier' || node.name !== name) return false;
      const end = goesTo(around);
      return end.type === 'ThrowStatement' || isGiven(end);
    })
  );
}

function sentences(source: Source): string[] {
  return texts(source).flatMap(({ node, above, text }) => {
    if (!TWO_WORDS.test(text) || !/\p{L}/u.test(text) || REQUEST.test(text)) return [];
    if (inOneOf(source.file, DATABASE_HOMES) && SQL.test(text)) return [];
    if (text.startsWith("default-src 'self'; ")) return [];
    if (NO_SENTENCE[source.file]?.includes(text)) return [];
    // A line of the log is for a developer.
    const isLogged = above.some(
      (one) => one.type === 'CallExpression' && calledAs(source, child(one, 'callee')) === 'log',
    );
    return isLogged || isThrown(source, above) ? [] : [`${source.at(node)} ${text}`];
  });
}

/** Where the text of an error is read, by its name or by making a text of the whole error. */
function errorsRead(source: Source): string[] {
  return source.nodes
    .flatMap(({ node, above }) => {
      const wrong = [above[0] ?? node];
      if (node.type === 'MemberExpression' && /^(message|stack)$/.test(calledAs(source, node)))
        return wrong;
      if (node.type === 'Property' && above[0]!.type === 'ObjectPattern')
        return /^(message|stack)$/.test(nameOf(child(node, 'key'))) ? wrong : [];
      if (node.type !== 'Identifier') return [];
      const isCaught = above.some(
        (one) => one.type === 'CatchClause' && nameOf(child(one, 'param')) === node.name,
      );
      const [user] = above.filter(({ type }) => !WRAPPED.test(type));
      const isText =
        user?.type === 'TemplateLiteral' ||
        (user?.type === 'BinaryExpression' && user.operator === '+') ||
        (user?.type === 'CallExpression' && calledAs(source, child(user, 'callee')) === 'String') ||
        (user?.type === 'MemberExpression' && calledAs(source, user) === 'toString');
      return isCaught && isText ? wrong : [];
    })
    .map(source.at);
}

/** How many each file has, without those that have none. */
const counted = (find: (source: Source) => string[], homes: readonly string[]) =>
  Object.fromEntries(
    SOURCES.filter(({ file }) => homes.includes(file))
      .map((source) => [source.file, find(source).length] as const)
      .filter(([, count]) => count > 0),
  );

let s: Scenario | undefined;
afterEach(async () => {
  await s?.close();
  s = undefined;
});

describe('3. No sentence for people outside their homes', () => {
  it('stands in the server', () => {
    const homes = [...WORDS, ...TERMINAL, ...Object.keys(DEVELOPER)];
    const found = SOURCES.filter(({ file }) => !homes.includes(file)).flatMap(sentences);
    expect(found).toEqual([]);
    expect(counted(sentences, Object.keys(DEVELOPER))).toEqual(DEVELOPER);
    // The search does find them where they are.
    for (const file of [...WORDS, ...TERMINAL])
      expect(sentences(SOURCES.find((source) => source.file === file)!), file).not.toEqual([]);
    for (const [file, allowed] of Object.entries(NO_SENTENCE))
      for (const one of allowed)
        expect(
          texts(SOURCES.find((source) => source.file === file)!).map(({ text }) => text),
          file,
        ).toContain(one);
  });

  it('comes out of an error', () => {
    const found = SOURCES.filter(({ file }) => !(file in READS_ERRORS)).flatMap(errorsRead);
    expect(found).toEqual([]);
    expect(counted(errorsRead, Object.keys(READS_ERRORS))).toEqual(READS_ERRORS);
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
/** Where `playlists` is the name of a kind of read, and not of a method. */
const READ_KINDS = ['media.ts', 'media-workload.ts'];

/** Called by a name out of a table of functions, which is no client. */
const TABLES: Readonly<Record<string, readonly string[]>> = {
  'http/routes/setup.ts': ['SETTINGS_BODIES[route]'],
};

/** The types of a client, and of something that makes one. */
const CLIENTS = ['MediaAPI', 'MediaClient', 'TransferClient', 'TransferReader', 'ClientFactory'];
/** The names that hold a client: in this file, and as a part of something in any file. */
const clientNames = (() => {
  const isClient = (type: unknown): boolean =>
    isNode(type) &&
    (type.type === 'TSTypeAnnotation'
      ? isClient(type.typeAnnotation)
      : type.type === 'TSUnionType'
        ? list(type, 'types').some(isClient)
        : type.type === 'TSTypeReference' &&
          (CLIENTS.includes(nameOf(child(type, 'typeName'))) ||
            list(child(type, 'typeArguments'), 'params').some(isClient)));
  const parts = new Set<string>();
  const own = new Map<Source, Set<string>>();
  for (const source of SOURCES) {
    const names = new Set<string>();
    own.set(source, names);
    for (const { node, above } of source.nodes) {
      if (node.type === 'Identifier' && isClient(node.typeAnnotation)) names.add(nameOf(node));
      if (isClient(node.returnType)) names.add(nameOf(child(node, 'id') ?? child(above[0], 'key')));
      if (/^(TSPropertySignature|PropertyDefinition)$/.test(node.type))
        if (isClient(node.typeAnnotation)) parts.add(nameOf(child(node, 'key')));
      if (node.type === 'TSParameterProperty' && isClient(child(node, 'parameter')?.typeAnnotation))
        parts.add(nameOf(child(node, 'parameter')));
    }
  }
  return { parts, own };
})();
/** Whether an expression is a client, by the names on the way to it. */
function isClient(source: Source, node: Node | undefined, above: readonly Node[]): boolean {
  const it = bare(node?.type === 'ChainExpression' ? child(node, 'expression') : node);
  const own = clientNames.own.get(source)!;
  switch (it?.type) {
    case 'Identifier': {
      if (own.has(nameOf(it))) return true;
      const made = source.consts.get(nameOf(it));
      return !!made && isClient(source, made, []);
    }
    case 'ThisExpression':
      return above.some(
        (one) =>
          one.type === 'ClassDeclaration' &&
          list(one, 'implements').some(
            (type) =>
              source.file === 'media.ts' && nameOf(child(type, 'expression')) === 'MediaAPI',
          ),
      );
    case 'MemberExpression': {
      const name = calledAs(source, it);
      return clientNames.parts.has(name) || own.has(name);
    }
    case 'NewExpression':
      return nameOf(child(it, 'callee')) === 'MediaClient';
    case 'CallExpression':
      return isClient(source, child(it, 'callee'), above);
    case 'AwaitExpression':
      return isClient(source, child(it, 'argument'), above);
    case 'LogicalExpression':
      return ['left', 'right'].some((side) => isClient(source, child(it, side), above));
    case 'ConditionalExpression':
      return ['consequent', 'alternate'].some((side) => isClient(source, child(it, side), above));
    default:
      return false;
  }
}

describe('5. Nothing calls what the media client can do and the app does not need', () => {
  const used = (name: string, source: Source) => [
    ...source.nodes.flatMap(({ node, above }) => {
      const key = child(node, node.type === 'MemberExpression' ? 'property' : 'key');
      const by_name =
        (node.type === 'MemberExpression' && !node.computed && nameOf(key) === name) ||
        (node.type === 'Property' && above[0]?.type === 'ObjectPattern' && nameOf(key) === name);
      return by_name ? [`${source.at(node)} ${name}`] : [];
    }),
    ...texts(source)
      .filter(({ text }) => text === name)
      .filter(({ node }) => !(name === 'playlists' && node.type === 'Literal' && isKind(source)))
      .map(({ node }) => `${source.at(node)} ${name}`),
  ];
  const isKind = ({ file }: Source) => READ_KINDS.includes(file);

  it('by its name, in whatever way that is written', () => {
    const client = SOURCES.find(({ file }) => file === 'media.ts')!;
    const methods = client.nodes.flatMap(({ node, above }) =>
      node.type === 'MethodDefinition' &&
      node.accessibility !== 'private' &&
      node.kind === 'method' &&
      nameOf(
        child(
          above.find(({ type }) => type === 'ClassDeclaration'),
          'id',
        ),
      ) === 'MediaClient'
        ? [nameOf(child(node, 'key'))]
        : [],
    );
    // The client itself is looked at too: it could call one for somebody who may not.
    expect(NEVER_CALLED.flatMap((name) => SOURCES.flatMap((one) => used(name, one)))).toEqual([]);
    // Each is still there, and whatever the app does not use is on the list.
    const others = SOURCES.filter((source) => source !== client);
    const unused = methods.filter((name) => others.every((one) => !used(name, one).length));
    expect(unused.sort()).toEqual(NEVER_CALLED);
    for (const [file, places] of Object.entries(TABLES)) {
      const { nodes, code } = SOURCES.find((source) => source.file === file)!;
      for (const place of places)
        expect(
          nodes.some(({ node }) => code(node) === place),
          `${file} ${place}`,
        ).toBe(true);
    }
    for (const file of READ_KINDS)
      expect(
        texts(SOURCES.find((source) => source.file === file)!).map(({ text }) => text),
        file,
      ).toContain('playlists');
  });

  it('by a name that is found out only when it runs', () => {
    const found = SOURCES.flatMap((source) =>
      source.nodes
        .flatMap(({ node, above }) => {
          const wrong = [node];
          if (node.type === 'MemberExpression' && node.computed) {
            if (child(node, 'property')?.type === 'Literal') return [];
            // Of anything, when it is called there and then.
            const isCalled = above[0]?.type === 'CallExpression' && above[0].callee === node;
            if (isClient(source, child(node, 'object'), above)) return wrong;
            return isCalled && !TABLES[source.file]?.includes(source.code(node)) ? wrong : [];
          }
          // `const { [name]: call } = client`
          return node.type === 'Property' && node.computed && above[0]?.type === 'ObjectPattern'
            ? wrong
            : [];
        })
        .map(source.at),
    );
    expect(found).toEqual([]);
    // It does know a client where one is.
    const gate = SOURCES.find(({ file }) => file === 'media-gate.ts')!;
    const known = gate.nodes.filter(
      ({ node, above }) =>
        node.type === 'MemberExpression' && isClient(gate, child(node, 'object'), above),
    );
    expect(known.length).toBeGreaterThan(10);
  });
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

/**
 * The names of the types in this one, without what they are made of. Not `whole`: only those that
 * it can be itself, and not those of its parts.
 */
function typesIn(node: unknown, whole = true, found = new Set<string>()): Set<string> {
  if (Array.isArray(node)) for (const one of node) typesIn(one, whole, found);
  else if (isNode(node)) {
    if (!whole && /^TS(TypeLiteral|InterfaceBody|MappedType|FunctionType)$/.test(node.type))
      return found;
    const named =
      node.type === 'TSTypeReference'
        ? child(node, 'typeName')
        : node.type === 'TSInterfaceHeritage'
          ? child(node, 'expression')
          : // `import('./answers.js').PersonId` names one too.
            child(node, 'qualifier');
    if (named) found.add(nameOf(child(named, 'right') ?? named));
    for (const part of Object.values(node)) typesIn(part, whole, found);
  }
  return found;
}

/**
 * What the types of the server are made of. A type is `file#name`, so that two of one name in two
 * files are two, and one that was imported under another name is still the one it is.
 */
const TYPES = (() => {
  const made = new Map<string, Set<string>>();
  const same = new Map<string, Set<string>>();
  const came = new Map<string, string>();
  for (const source of SOURCES)
    for (const { node } of source.nodes) {
      const { file } = source;
      if (/^TS(TypeAlias|Interface)Declaration$/.test(node.type)) {
        const key = `${file}#${nameOf(child(node, 'id'))}`;
        for (const [map, whole] of [
          [made, true],
          [same, false],
        ] as const)
          map.set(
            key,
            new Set([
              ...(map.get(key) ?? []),
              ...typesIn([node.typeAnnotation, node.body, node.extends], whole),
            ]),
          );
      }
      const from = written(source, child(node, 'source'));
      if (/^(Import|ExportNamed)Declaration$/.test(node.type) && node.source && from)
        for (const one of list(node, 'specifiers')) {
          const [here, there] = one.imported ? ['local', 'imported'] : ['exported', 'local'];
          came.set(
            `${file}#${nameOf(child(one, here!) ?? child(one, 'local'))}`,
            `${fileOf(source, from)}#${nameOf(child(one, there!))}`,
          );
        }
    }
  const origin = (file: string, name: string): string => {
    let key = `${file}#${name}`;
    for (let n = 0; n < 10 && !made.has(key) && came.has(key); n++) key = came.get(key)!;
    return key;
  };
  return { made, same, origin };
})();

/**
 * Which of ours a type is, or has somewhere in it, by whatever name and however deep. Not `whole`:
 * only which it is.
 */
function oursIn({ file }: Source, node: unknown, whole = true): string[] {
  const found = new Set<string>();
  const seen = new Set<string>();
  const follow = (from: string, name: string): void => {
    const key = TYPES.origin(from, name);
    if (seen.has(key)) return;
    seen.add(key);
    const [there, real] = key.split('#') as [string, string];
    if (real in CAST_HOMES) found.add(real);
    // Its own parts are made where it is made.
    else for (const part of TYPES[whole ? 'made' : 'same'].get(key) ?? []) follow(there, part);
  };
  for (const name of typesIn(node, whole)) follow(file, name);
  return [...found];
}
const mayMake = ({ file }: Source, names: readonly string[]) =>
  names.every((name) => inOneOf(file, CAST_HOMES[name]!));

/** The type that a name was declared with: a parameter around it, or a variable of the file. */
function declaredType({ nodes }: Source, name: string, above: readonly Node[]): Node | undefined {
  for (const one of above)
    for (const param of list(one, 'params')) {
      const given = param.type === 'AssignmentPattern' ? child(param, 'left') : param;
      if (nameOf(given) === name && given!.typeAnnotation) return child(given, 'typeAnnotation');
    }
  const variable = nodes.find(
    ({ node, above: around }) =>
      node.type === 'Identifier' &&
      node.name === name &&
      node.typeAnnotation &&
      around[0]?.type === 'VariableDeclarator',
  );
  return child(variable?.node, 'typeAnnotation');
}
/** Names that stand for any type in the functions around a place, and what each must be. */
const anyTypes = (above: readonly Node[]) =>
  new Map(
    above
      .flatMap((one) => list(child(one, 'typeParameters'), 'params'))
      .map((one) => [nameOf(child(one, 'name')), child(one, 'constraint')] as const),
  );

/**
 * Casts to something that has one of ours in it, outside the homes, and two functions that say it of
 * what they are given. Each joins what the compiler cannot follow over the two servers, or over the
 * kinds of work or of questions, and all that goes in has its right type already. A new one belongs
 * in a home, or here with its text.
 */
const JOINED: Readonly<Record<string, readonly string[]>> = {
  'http/routes/actions.ts': [
    "{ ...wanted, person_id, by: 'owner', request_id } as NewWork",
    '(offers.next.find((one) => one.code === code)?.facts ?? null) as NextFacts[C] | null',
    '(offers.by_hand.find((one) => one.code === code)?.facts ?? null) as ByHandFacts[C] | null',
  ],
  'media-gate.ts': [
    'setting as unknown as Connected<S>',
    '{ whole: false, server, read_at, refusal } as AccountList<S>',
    '{ whole: true, server, server_id: link.server_id, read_at: list.read_at, accounts: list.value.map((user) => this.describe(server, user)), } as unknown as AccountList<S>',
  ],
  'people/questions.ts': ["matches as Partial<Pick<MatchesAnswer, 'fits_several'>>"],
  'readings.ts': ['{ ...read, server, server_id } as AccountRead'],
  'transfer.ts': ['error is GateRefused'],
  'work/access.ts': [
    '({ server, server_id, account_id, name }) as Target',
    "came as Ended<A>['outcome']",
    "step as SwitchStep & { readonly state: 'unknown' }",
  ],
  'work/engine.ts': ['says as Halt', 'send.target as Target'],
  'work/move.ts': [
    'target as Target',
    '(records .view() .accounts.find( (each) => each.server === server && each.server_id === server_id && each.account_id === account_id, ) ?? null) as AccountOn<S> | null',
    'chosen is Halt',
  ],
};
/** Untyped values that end in no type of ours: a body for the pretend servers. */
const UNTYPED: Readonly<Record<string, readonly string[]>> = {
  'demo.ts': ['JSON.parse(init.body)'],
};
/** Copies of plain objects in the carried modules and in the demo, and the client that only reads. */
const COPIES: Readonly<Record<string, number>> = {
  'demo.ts': 8,
  'destination-catalogs.ts': 1,
  'matching.ts': 1,
  'media.ts': 4,
  'observe.ts': 1,
  'source-snapshots.ts': 1,
};

function forged(source: Source): string[] {
  const { file, nodes, code } = source;
  return nodes
    .flatMap(({ node, above }): Node[] => {
      const wrong = [node];
      if (node.type === 'TSAnyKeyword') return wrong;
      // The compiler hardly compares an overload with what is done, so the function that does it must
      // say the same type.
      if (/^TS(DeclareFunction|EmptyBodyFunctionExpression)$/.test(node.type)) {
        if (above[0]!.type.startsWith('TSAbstract')) return [];
        const called = (one: Node, around: readonly Node[]) =>
          nameOf(child(one, 'id') ?? child(around[0], 'key'));
        const done = nodes.find(
          (one) =>
            /^Function(Declaration|Expression)$/.test(one.node.type) &&
            called(one.node, one.above) === called(node, above),
        );
        const says = (one: Node | undefined) => [...typesIn(one?.returnType)].sort().join();
        if (says(done?.node) === says(node)) return [];
        const isAny = [...typesIn(node.returnType)].some((name) => anyTypes([node]).has(name));
        return isAny || !mayMake(source, oursIn(source, node.returnType)) ? wrong : [];
      }
      // A function that says of anything that it is one of ours. Of a known type it only chooses.
      if (node.type === 'TSTypePredicate') {
        const from = list(
          above.find((one) => Array.isArray(one.params)),
          'params',
        ).map((one) => child(child(one, 'typeAnnotation'), 'typeAnnotation'));
        const anything = from.some(
          (one) => one && /^TS(Unknown|String|Number|Any|Object)Keyword$/.test(one.type),
        );
        // Without a type it is one of a list, which has one: there it may choose, but not make.
        const whole = anything || code(node).includes('[');
        return from.every(
          (one) => one && !/^TS(Unknown|String|Number|Any|Object)Keyword$/.test(one.type),
        ) ||
          mayMake(source, oursIn(source, node.typeAnnotation, whole)) ||
          JOINED[file]?.includes(code(node))
          ? []
          : wrong;
      }
      if (node.type !== 'TSAsExpression' && node.type !== 'TSTypeAssertion') return [];
      const from = bare(child(node, 'expression'));
      const type = child(node, 'typeAnnotation')!;
      if (type.type === 'TSNeverKeyword')
        return child(node, 'expression')!.value === null ? [] : wrong;
      // An empty list has none of them in it.
      if (from?.type === 'ArrayExpression' && !list(from, 'elements').length) return [];
      // `as T`, `as T | null`, `as Promise<T>`: whatever the caller likes.
      const generic = anyTypes(above);
      const given = code(type)
        .replace(
          /\b(Promise|Readonly|ReadonlyArray|Array|Awaited|Partial|NonNullable)<|[>()[\]]/g,
          '',
        )
        .split(/[|&]/)
        .map((one) => one.replace('readonly ', '').trim())
        .filter((name) => generic.has(name));
      if (given.length && !inOneOf(file, GENERIC_HOMES)) {
        // The one in the gate chooses between the two servers, by a word that is no type of ours.
        const isServer = (name: string) =>
          nameOf(child(generic.get(name), 'typeName')) === 'MediaServer';
        return given.every(isServer) ? [] : wrong;
      }
      // `as typeof other`: whatever type that has.
      const other = nodes.find(
        (one) => one.node.type === 'TSTypeQuery' && [one.node, ...one.above].includes(type),
      );
      if (other && nameOf(child(other.node, 'exprName')) !== 'setTimeout') return wrong;
      const ours = oursIn(source, type);
      if (!ours.length || JOINED[file]?.includes(code(node))) return [];
      // A home makes what it is the home of. What only has one in it is put together in `db/`.
      const plainly = [...typesIn(type)].some(
        (name) => TYPES.origin(file, name).split('#')[1]! in CAST_HOMES,
      );
      return mayMake(source, ours) && (plainly || file.startsWith('db/')) ? [] : wrong;
    })
    .map(source.at);
}

/** What has no type at all, so that the compiler lets it be anything: it must be given one. */
function untyped(source: Source): string[] {
  const { file, nodes, code, at } = source;
  if (file.startsWith('db/')) return [];
  const makes =
    /^(JSON\.parse|Object\.(create|getPrototypeOf)|Reflect\.(get|apply|construct|getPrototypeOf))$/;
  const isFine = (type: Node | undefined) => !!type && mayMake(source, oursIn(source, type));
  return nodes.flatMap(({ node, above }) => {
    if (node.type !== 'CallExpression') return [];
    const callee = child(node, 'callee')!;
    const is_answer = callee.type === 'MemberExpression' && calledAs(source, callee) === 'json';
    if (!makes.test(code(callee)) && !is_answer) return [];
    const inner = (one: Node) =>
      /^(Parenthesized|Conditional|Logical|Await|TSNonNull|Chain)Expression$/.test(one.type);
    const place = above.findIndex((one) => !inner(one));
    const to = above[place]!;
    const around = above.slice(place);
    const made = around.find(({ type }) => /Function(Declaration|Expression)$/.test(type));
    const fine =
      to.type === 'ExpressionStatement' ||
      // The cast itself is looked at in `forged`.
      /^TS(AsExpression|TypeAssertion)$/.test(to.type) ||
      (to.type === 'VariableDeclarator' && isFine(child(child(to, 'id'), 'typeAnnotation'))) ||
      (to.type === 'AssignmentExpression' &&
        isFine(declaredType(source, nameOf(child(to, 'left')), around))) ||
      (/^(ReturnStatement|ArrowFunctionExpression)$/.test(to.type) &&
        isFine(child(made, 'returnType'))) ||
      UNTYPED[file]?.includes(code(node));
    return fine ? [] : [at(node)];
  });
}

/** Whatever would keep the proof when a step is changed or read back, where a spread loses it. */
function copied(source: Source): string[] {
  const { file, nodes, code } = source;
  if (file.startsWith('db/')) return [];
  return nodes
    .flatMap(({ node, above }) => {
      const wrong = [node];
      // Not only where it is called: `const again = Object.assign` is the same.
      if (node.type === 'Identifier' && node.name === 'structuredClone') return wrong;
      // With a name that is not written out it could be any of them.
      if (
        node.type === 'MemberExpression' &&
        /^(globalThis\.)?Object$/.test(code(child(node, 'object')!))
      )
        return /^(assign|create|defineProperties|setPrototypeOf|)$/.test(calledAs(source, node)) &&
          !/^\(null\)/.test(source.text.slice(node.end))
          ? wrong
          : [];
      if (node.type === 'NewExpression' && nameOf(child(node, 'callee')) === 'Proxy') return wrong;
      if (node.type === 'VariableDeclarator')
        return /^(Object|Reflect|JSON|globalThis)$/.test(nameOf(child(node, 'init'))) ? wrong : [];
      // Of a type that stands for any other, a spread does not lose it.
      if (node.type !== 'SpreadElement' || above[0]?.type !== 'ObjectExpression') return [];
      const type = declaredType(source, nameOf(bare(child(node, 'argument'))), above);
      return [...typesIn(type)].some((name) => anyTypes(above).has(name)) ? wrong : [];
    })
    .map(source.at);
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

  it('are not made of something that has no type', () => {
    expect(SOURCES.flatMap(untyped)).toEqual([]);
  });

  it('are not made where the compiler was told to look away', () => {
    const found = SOURCES.flatMap(({ file, text }) =>
      text
        .split('\n')
        .flatMap((line, n) =>
          /@ts-(expect-error|ignore|nocheck)/.test(line) ? [`${file}:${n + 1} ${line.trim()}`] : [],
        ),
    );
    expect(found).toEqual([]);
  });

  it('are never copied with the proof on them', () => {
    const found = SOURCES.filter(({ file }) => !(file in COPIES)).flatMap(copied);
    expect(found).toEqual([]);
    expect(counted(copied, Object.keys(COPIES))).toEqual(COPIES);
  });

  it('have no exception that is not needed any more', () => {
    for (const [file, places] of [...Object.entries(JOINED), ...Object.entries(UNTYPED)]) {
      const { nodes, code } = SOURCES.find((source) => source.file === file)!;
      for (const place of places)
        expect(
          nodes.some(({ node }) => code(node) === place),
          `${file} ${place}`,
        ).toBe(true);
    }
  });
});

// --- the homes ------------------------------------------------------------------------------------

it('names no home that is not there', () => {
  const homes = [
    ...DATABASE_HOMES,
    ...WORDS,
    ...TERMINAL,
    ...READ_KINDS,
    ...Object.values(CAST_HOMES).flat(),
    ...GENERIC_HOMES,
    ...[DEVELOPER, NO_SENTENCE, READS_ERRORS, TABLES, JOINED, UNTYPED, COPIES].flatMap((each) =>
      Object.keys(each),
    ),
  ];
  expect(homes.filter((home) => !existsSync(join(SERVER, home)))).toEqual([]);
});
