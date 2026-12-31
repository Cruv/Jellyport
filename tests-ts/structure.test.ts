// The six structure tests of decision J (docs/rewrite/design/04-architecture.md), task 3.4. Each
// reads every source file below `server/`, whatever is there: a new file is read by all of them
// without being named here. Only the homes, which are the exceptions the design names, and the few
// places that are right although they look wrong are written down. Each of those must still be there
// and still be needed, or the test fails. The import rules of the three shared files are in
// `contracts.test.ts`.
//
// These tests catch slips, not intent: somebody who wants to get round them can. When one fails, it
// names the place and says what the rule protects. Then there are two honest ways on. Change the
// code in the way that the sentence names; that is nearly always the shorter one. Or, when the code
// is right and only looks wrong, add it to the list that the sentence names, with a reason.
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
const sourceOf = (name: string) => SOURCES.find(({ file }) => file === name)!;

// --- how a failure is said ------------------------------------------------------------------------

/** Nothing may be found. What is found is printed, after the sentence that says what to do. */
const none = (found: readonly unknown[], what_to_do: string) =>
  expect(found, `\n${what_to_do}\n`).toEqual([]);
/** What is found is just what is listed. */
const just = (found: unknown, listed: unknown, what_to_do: string) =>
  expect(found, `\n${what_to_do}\n`).toEqual(listed);

/** The files that have more or fewer than they are listed with, and every place in them. */
const miscounted = (
  find: (source: Source) => string[],
  listed: Readonly<Record<string, number>>,
): string[] =>
  Object.entries(listed).flatMap(([file, count]) => {
    const source = sourceOf(file);
    const found = source ? find(source) : [];
    return found.length === count
      ? []
      : [`${file} is listed with ${count} and has ${found.length}:`, ...found];
  });
/** The listed texts that do not stand exactly once in their file: a second one is not excused. */
const notOnce = (
  textsOf: (source: Source) => readonly string[],
  listed: Readonly<Record<string, readonly string[]>>,
): string[] =>
  Object.entries(listed).flatMap(([file, wanted]) => {
    const source = sourceOf(file);
    const there = source ? textsOf(source) : [];
    return wanted.flatMap((one) => {
      const count = there.filter((other) => other === one).length;
      return count === 1 ? [] : [`${file} has it ${count} times: ${one}`];
    });
  });

it('reads the server that is there', () => {
  const files = SOURCES.map(({ file }) => file);
  none(
    ['main.ts', 'media-gate.ts', 'http/routes/work.ts'].filter((file) => !files.includes(file)),
    'These files were not found, so these tests may be reading the wrong folder. If one was renamed, name it here as it is called now.',
  );
  // Nothing beside TypeScript is part of the server, or these tests would not see it.
  const others = (
    readdirSync(SERVER, { recursive: true, withFileTypes: true }) as unknown as {
      name: string;
      isFile(): boolean;
    }[]
  ).filter((each) => each.isFile() && !each.name.endsWith('.ts'));
  none(
    others.map(({ name }) => name),
    'These tests read TypeScript only and would not see what this file does. Write it as a `.ts` file. If it is no code, keep it outside `server/`.',
  );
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
          // `import media = require('./media.js')`
          node.type === 'TSImportEqualsDeclaration' ||
          (node.type === 'Identifier' && loads.test(nameOf(node))) ||
          (node.type === 'NewExpression' && nameOf(child(node, 'callee')) === 'Function'),
      )
      .map(({ node, above }) => at(above[0] ?? node)),
    ...texts(source)
      .filter(({ text }) => loads.test(text))
      .map(({ node }) => at(node)),
  ];
}
const LOAD_PLAINLY =
  'These tests must be able to see which modules a file loads, or a client or a database could come in unseen. Load it with `import`, and write its name out: `import { x } from "./y.js"`, or `await import("./y.js")`. If one place truly cannot do that, excuse it in `hidden`, with a reason.';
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
    none(SOURCES.flatMap(hidden), LOAD_PLAINLY);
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
    just(
      found,
      ['main.ts', 'media-gate.ts'],
      'Every write to a media server goes through the gate, which looks at the account first. So only `media-gate.ts`, and `main.ts` for the backups, may take `MediaClient` from `media.ts`, once each. Ask the gate instead: if it cannot do what you need, give `MediaGate` a function for it. If you need only a type or a helper of `media.ts`, import that by its name. If the design gives another file a client, add the file here.',
    );
  });

  it('and none of the three hands it on, or something that makes one', () => {
    // `media.ts` says the name once, where it declares the class: it has no factory of its own.
    just(
      said(sourceOf('media.ts'), 'MediaClient').map(({ above }) => above[0]!.type),
      ['ClassDeclaration'],
      '`media.ts` may say `MediaClient` once, where it declares the class. Something that makes one there would hand a client to everybody, past the gate. Make it where it is used: in `media-gate.ts`, or in `backupClients` in `main.ts`.',
    );
    just(
      exported(sourceOf('media-gate.ts')).sort(),
      FROM_THE_GATE,
      'The gate hands out only what is on the list `FROM_THE_GATE`, so that nobody gets a client from it. Reach it through `createMediaGate` and the functions of `MediaGate`. If you export something else that neither is a client nor makes one, add its name to that list.',
    );
    // Under another name it could not be followed here.
    none(
      SOURCES.flatMap(({ nodes, at }) =>
        nodes
          .filter(
            ({ node }) =>
              node.type === 'ImportSpecifier' &&
              nameOf(child(node, 'imported')) === 'MediaClient' &&
              nameOf(child(node, 'local')) !== 'MediaClient',
          )
          .map(({ node }) => at(node)),
      ),
      'Under another name these tests cannot follow the client. Import `MediaClient` by its own name.',
    );
    const main = sourceOf('main.ts');
    none(
      said(main, 'MediaClient')
        .filter(({ above }) => !above.some((one) => nameOf(child(one, 'id')) === 'backupClients'))
        .map(({ node, above }) => main.at(above[0] ?? node)),
      'In `main.ts` only `backupClients` may make a client, because there the one request that writes is locked in an observe-only start. Use the gate for everything else.',
    );
    // Declared, and given once to the two classes of the nightly files.
    const factory = SOURCES.flatMap((source) =>
      said(source, 'backupClients').map(({ above }) =>
        above[0]!.type === 'FunctionDeclaration'
          ? `${source.file} declares it`
          : `${source.file} ${source.code(above[1]!)}`,
      ),
    );
    just(
      factory,
      ['main.ts clientFactory: backupClients(client_factory, observe_only)', 'main.ts declares it'],
      '`backupClients` makes clients that do not go through the gate. It is for the two classes of the nightly files only, and is called once, in `main.ts`. Use the gate for everything else. If only the wording of that call has changed, change it here too.',
    );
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
    none(SOURCES.flatMap(hidden), LOAD_PLAINLY);
    const found = SOURCES.filter((source) =>
      texts(source).some(({ text }) => /^¤?(node:)?(better-)?sqlite3?$/i.test(text)),
    ).map(({ file }) => file);
    none(
      found.filter((file) => !inOneOf(file, DATABASE_HOMES)),
      'Only the files of `DATABASE_HOMES` may open a database, so that every change of the records is one that `server/db/` checks. Use `Records` from `contracts.ts`; if it cannot do what you need, give it a function for it in `server/db/`. If the design gives this file a database of its own, add it to `DATABASE_HOMES`.',
    );
    // A home that opens none any more would only be a hole.
    none(
      DATABASE_HOMES.filter((home) => !found.some((file) => inOneOf(file, [home]))),
      'This file or folder opens no database any more. Take it off `DATABASE_HOMES`.',
    );
  });

  it('and none of them hands one out', () => {
    const homes = SOURCES.filter(({ file }) => inOneOf(file, DATABASE_HOMES));
    none(
      homes.flatMap(handedOut),
      'This gives an open database, or the class that opens one, to whoever imports it. Keep it inside: do not export it, make it `private`, or let the function do the work and return the result.',
    );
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
    just(
      [...new Set(taken)].sort(),
      FROM_THE_DATABASES,
      'The other files take only what is on the list `FROM_THE_DATABASES` from the files that open a database. Use one of those. If you need another that neither is a database nor returns one, add its name to the list. If nobody takes one of them any more, take it off.',
    );
  });
});

// --- 3 --------------------------------------------------------------------------------------------

/** The words for people: of the two private messages (G). Those of the interface are not here. */
const WORDS = ['discord/messages.ts', 'credential-message.ts'];
/** What is read in a terminal, by whoever starts one of these. */
const TERMINAL = ['index.ts', 'startup.ts', 'reset-auth.ts', 'verify-backup-cli.ts'];
/**
 * The carried modules, with texts for a developer that no answer has: the routes ask for codes. The
 * last test looks at the answers themselves. Each may have as many as it has today, not counting
 * those of errors that are thrown. If you take one away, count down. If you need one more in a
 * carried module, write a code and let the interface have the sentence.
 *
 * Pretend data is something else: the people, servers and titles of the demo have names, and a name
 * may have two words. A file that holds such data, as `demo.ts` does, is listed with its count. If
 * it gets one more name, count up.
 */
const DEVELOPER: Readonly<Record<string, number>> = {
  'backup-verification.ts': 6,
  'credentials.ts': 2,
  'demo.ts': 22,
  'destination-catalog-files.ts': 12,
  'destination-catalog-helper.ts': 2,
  'destination-catalogs.ts': 12,
  // The name of the pretend Discord server.
  'discord/demo.ts': 1,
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
    (one, n) =>
      child(one, 'callee')?.type === 'Super' ||
      (one.type === 'NewExpression' &&
        (/Error$/.test(calledAs(source, child(one, 'callee'))) ||
          // Whatever its name is.
          above[n + 1]?.type === 'ThrowStatement')),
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
    return isLogged || isThrown(source, above) ? [] : [`${source.at(node).split(' ')[0]!} ${text}`];
  });
}

/** The function of `.catch(...)`, and the second one of `.then(...)`. */
function isGivenAnError(source: Source, made: Node, call: Node | undefined): boolean {
  if (call?.type !== 'CallExpression') return false;
  const name = calledAs(source, child(call, 'callee'));
  const [first, second] = list(call, 'arguments').map(bare);
  return (name === 'catch' && first === made) || (name === 'then' && second === made);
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
        (one, n) =>
          (one.type === 'CatchClause' && nameOf(child(one, 'param')) === node.name) ||
          (nameOf(list(one, 'params')[0]) === node.name &&
            isGivenAnError(source, one, above[n + 1])),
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

let s: Scenario | undefined;
afterEach(async () => {
  await s?.close();
  s = undefined;
});

describe('3. No sentence for people outside their homes', () => {
  it('stands in the server', () => {
    const homes = [...WORDS, ...TERMINAL, ...Object.keys(DEVELOPER)];
    const found = SOURCES.filter(({ file }) => !homes.includes(file)).flatMap(sentences);
    none(
      found,
      'The server answers with codes, and the interface has every sentence. This text has two words or more (`¤` is a value in it). For people: answer with a code of `http/codes.ts` and write the sentence in the interface. For the log: `log("code module")`. For a check that fails: throw an `Error` with it. If it is no sentence, as a header or a key, add it to `NO_SENTENCE` with a reason. If the file holds the names of a pretend world, list it in `DEVELOPER` with its count.',
    );
    none(
      miscounted(sentences, DEVELOPER),
      'This file may have texts, but only as many as `DEVELOPER` says. If you added a sentence for people: use a code of `http/codes.ts` and let the interface have the sentence. If you added a name to pretend data, or took a text away, change the count.',
    );
    // The search does find them where they are.
    none(
      [...WORDS, ...TERMINAL].filter((file) => !sentences(sourceOf(file)).length),
      'This file has no sentence any more. Take it off `WORDS` or `TERMINAL`.',
    );
    none(
      notOnce((source) => texts(source).map(({ text }) => text), NO_SENTENCE),
      'A text of `NO_SENTENCE` excuses one place. If it is gone, take it off the list. If you need the same text twice, give it a name and use that in both places.',
    );
  });

  it('comes out of an error', () => {
    const found = SOURCES.filter(({ file }) => !(file in READS_ERRORS)).flatMap(errorsRead);
    none(
      found,
      'The text of an error is written for a developer and can hold a name or an address, so nobody reads it. Look at what kind of error it is (`instanceof`, or its `code`), and answer with a code of `http/codes.ts`; `http/errors.ts` does it for a route. If this is no error at all, give the field another name than `message`. If the text goes only to a terminal, list the file in `READS_ERRORS` with its count.',
    );
    none(
      miscounted(errorsRead, READS_ERRORS),
      'This file may read the text of an error, but only as often as `READS_ERRORS` says. Look at the kind of the error or at its `code` instead. If you took one away, or if the new one goes only to a terminal, change the count.',
    );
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
      // What Discord calls the required roles (7, "Sketch check").
      ...(await s.settings()).plans.required_roles.flatMap(({ name }) => name ?? []),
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
    none(
      wrong,
      'This answer has a text with a space in it that nobody typed as a name. The server answers with codes, and the interface has every sentence: answer with a code of `http/codes.ts` and its facts. If it is a name that somebody gave, add it to `names` above.',
    );
    expect(
      new Set(s.answers.map(({ status }) => status)).size,
      '\nThis test asks for too few different answers to say anything. Ask for some that are refused, too.\n',
    ).toBeGreaterThan(3);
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
  just(
    (await s.ask('POST /api/people/:id/login/show', body, { id })).status,
    200,
    'This test needs a login that is shown, and the app refused to. Look at that route first.',
  );
  await s.t.signIn();
  // Two keys, the token of the bot, the owner's password, our key, two passwords, two sessions.
  expect(
    secrets.known().length,
    '\nThis test must know at least nine secrets to look for. Find out which one the world does not make any more.\n',
  ).toBeGreaterThanOrEqual(9);
  none(
    secrets.columns(),
    'A password, a key or a token can be read in this column. Save it only in an `encrypted` column, through `Vault` in `server/db/`, and leave it out of `facts` and of the history. There is no list of exceptions.',
  );
  none(
    secrets.files(),
    'A password, a key or a token can be read in this file. Encrypt it, with `SecretCipher` or `seal`, or do not write it. There is no list of exceptions.',
  );
  none(
    secrets.log(),
    'A password, a key or a token was written to the log. Log a code and a module, and nothing that comes from outside. There is no list of exceptions.',
  );
  none(
    secrets.answers(),
    'A password, a key or a token is in this answer. Say only that it is set. The one route that shows a login is `login/show`.',
  );
  // They are there all the same, for the app, and are found where they are not hidden.
  just(
    s.t.records().setting('emby').key,
    s.world.emby.key,
    'The app cannot read its own key back, so the search above proves nothing. Look at `Vault` in `server/db/` first.',
  );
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
/** A table that is written out, here or where it was imported from: no client. */
function isTable(source: Source, node: Node | undefined): boolean {
  const it = bare(node);
  if (it?.type !== 'Identifier') return false;
  const [file, name] = TYPES.origin(source.file, nameOf(it)).split('#') as [string, string];
  const table = bare(sourceOf(file)?.consts.get(name));
  // With something spread into it, it is not written out.
  return (
    table?.type === 'ObjectExpression' &&
    list(table, 'properties').every(({ type }) => type === 'Property')
  );
}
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
    const client = sourceOf('media.ts');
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
    none(
      NEVER_CALLED.flatMap((name) => SOURCES.flatMap((one) => used(name, one))),
      'The app does not need this method of the media client, and nothing checks what it would write. Use a function of the gate instead. If the design needs the method now, let the gate call it with the checks of 4.1, and take the name off `NEVER_CALLED`. If your text only looks like the name of a method, choose another word.',
    );
    // Each is still there, and whatever the app does not use is on the list.
    const others = SOURCES.filter((source) => source !== client);
    const unused = methods.filter((name) => others.every((one) => !used(name, one).length));
    just(
      unused.sort(),
      NEVER_CALLED,
      'The list `NEVER_CALLED` is just what `MediaClient` can do and nobody calls. If you added a method, let the gate use it, or do not add it. If you took one away, take it off the list.',
    );
    none(
      READ_KINDS.filter((file) => !texts(sourceOf(file)).some(({ text }) => text === 'playlists')),
      'This file has no kind of read named `playlists` any more. Take it off `READ_KINDS`.',
    );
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
            return isCalled && !isTable(source, child(node, 'object')) ? wrong : [];
          }
          // `const { [name]: call } = client`
          return node.type === 'Property' && node.computed && above[0]?.type === 'ObjectPattern'
            ? wrong
            : [];
        })
        .map(source.at),
    );
    none(
      found,
      'By a name that is found out only when it runs, any method of the media client could be called, also one that nothing checks. Write the name out: `client.users()`, or a `switch` with one call for each. A table of functions is fine when it is a `const` object that is written out, with nothing but functions of your own in it.',
    );
    // It does know a client where one is.
    const gate = sourceOf('media-gate.ts');
    const known = gate.nodes.filter(
      ({ node, above }) =>
        node.type === 'MemberExpression' && isClient(gate, child(node, 'object'), above),
    );
    expect(
      known.length,
      '\nThis test does not find the clients in the gate any more, so it would miss a wrong call. If the type of a client has a new name, add it to `CLIENTS`.\n',
    ).toBeGreaterThan(10);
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
      // Of a class, what its objects hold.
      if (node.type === 'ClassDeclaration') {
        const held = list(child(node, 'body'), 'body').filter((one) =>
          one.type === 'PropertyDefinition'
            ? one.typeAnnotation
            : nameOf(child(one, 'key')) === 'constructor',
        );
        const parts = held.flatMap((one) =>
          one.type === 'PropertyDefinition'
            ? [...typesIn(one.typeAnnotation)]
            : [...typesIn(list(child(one, 'value'), 'params'))],
        );
        made.set(`${file}#${nameOf(child(node, 'id'))}`, new Set(parts));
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

/** Each `const` and `let` of a file, by the block that it is in. */
const DECLARED = new Map(
  SOURCES.map((source) => {
    const blocks = new Map<Node, Node[]>();
    for (const { node, above } of source.nodes)
      if (node.type === 'VariableDeclarator') {
        const block = above.find(({ type }) =>
          /^(BlockStatement|Program|For(Of|In)?Statement|SwitchStatement|StaticBlock)$/.test(type),
        )!;
        blocks.set(block, [...(blocks.get(block) ?? []), child(node, 'id')!]);
      }
    return [source, blocks] as const;
  }),
);
const binds = (pattern: Node, name: string): boolean =>
  pattern.type === 'Identifier'
    ? pattern.name === name
    : pattern.type === 'Property'
      ? binds(child(pattern, 'value')!, name)
      : ['properties', 'elements'].some((field) =>
          list(pattern, field).some((one) => one && binds(one, name)),
        ) ||
        ['left', 'argument', 'parameter'].some(
          (field) => pattern[field] && binds(child(pattern, field)!, name),
        );
/** The type that a name was declared with, by the nearest one that has the name. */
function declaredType(source: Source, name: string, above: readonly Node[]): Node | undefined {
  for (const one of above) {
    const caught = one.type === 'CatchClause' && child(one, 'param');
    const near = [
      ...(DECLARED.get(source)!.get(one) ?? []),
      ...list(one, 'params'),
      ...(caught ? [caught] : []),
    ].find((pattern) => isNode(pattern) && binds(pattern, name));
    if (!near) continue;
    const given = near.type === 'AssignmentPattern' ? child(near, 'left')! : near;
    // A part of something that is taken apart has no type of its own here.
    return given.type === 'Identifier' ? child(given, 'typeAnnotation') : undefined;
  }
  return undefined;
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
/**
 * Untyped values that end in no type of ours: a body for the pretend servers. And the name of a
 * place, which is a text and only called as the records call theirs.
 */
const UNTYPED: Readonly<Record<string, readonly string[]>> = {
  'backup-verification.ts': ['place.savedState(String(row.name))'],
  // The fingerprints in it had their type when this app saved it, and nobody else writes there.
  'main.ts': ["records.savedState<EmbyHistoryState>('emby_history')"],
  'demo.ts': ['JSON.parse(init.body)'],
};
/** Copies of plain objects in the carried modules and in the demo, and the client that only reads. */
const COPIES: Readonly<Record<string, number>> = {
  'demo.ts': 7,
  'destination-catalogs.ts': 1,
  // What the pretend template account allows, for a pretend account.
  'discord/demo.ts': 1,
  'matching.ts': 1,
  'media.ts': 3,
  'observe.ts': 1,
  'source-snapshots.ts': 1,
};

/** `X[]`, `readonly X[]`, `[X, Y]` and `Array<X>`, also as one of several. */
const isList = (type: Node | undefined): boolean =>
  !!type &&
  (/^TS(Array|Tuple)Type$/.test(type.type) ||
    /^(Readonly)?Array$/.test(nameOf(child(type, 'typeName'))) ||
    (/^TS(TypeOperator|ParenthesizedType)$/.test(type.type) &&
      isList(child(type, 'typeAnnotation'))) ||
    (/^TS(Union|Intersection)Type$/.test(type.type) && list(type, 'types').some(isList)));
/** `undefined as X | undefined`, and the same with `null`: there is no X in it. */
function isNothing(node: Node): boolean {
  let from = child(node, 'expression')!;
  while (from.type === 'ParenthesizedExpression') from = child(from, 'expression')!;
  const nothing =
    from.type === 'Identifier' && from.name === 'undefined'
      ? 'TSUndefinedKeyword'
      : from.type === 'Literal' && from.value === null && !from.regex
        ? 'TSNullKeyword'
        : null;
  return list(child(node, 'typeAnnotation'), 'types').some(({ type }) => type === nothing);
}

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
        const whole = anything || isList(child(child(node, 'typeAnnotation'), 'typeAnnotation'));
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
      if (isNothing(node)) return [];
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

/**
 * The doors: functions that give whatever type the caller asks for, because the type stands in what
 * they return and in nothing that they take. Found by that, so that a new one is a door by itself.
 * Those of the records stay behind them, but for `Vault.open`.
 */
const DOORS = new Set(
  SOURCES.filter(({ file }) => !file.startsWith('db/')).flatMap(({ nodes }) =>
    nodes.flatMap(({ node, above }) => {
      const taken = typesIn(node.params);
      const given = typesIn(node.returnType);
      const own = list(child(node, 'typeParameters'), 'params').map((one) =>
        nameOf(child(one, 'name')),
      );
      if (!own.some((name) => given.has(name) && !taken.has(name))) return [];
      return [
        nameOf(
          child(node, 'id') ??
            child(node, 'key') ??
            child(above[0], 'key') ??
            child(above[0], 'id'),
        ),
      ];
    }),
  ),
);
/** `JSON.parse`, also as `JSON['parse']` and from `globalThis`. */
function builtIn(source: Source, node: Node | undefined): string {
  if (node?.type !== 'MemberExpression') return '';
  const on = bare(child(node, 'object'));
  const from = on?.type === 'MemberExpression' ? calledAs(source, on) : nameOf(on);
  return `${from}.${calledAs(source, node)}`;
}
const UNTYPED_CALLS =
  /^(JSON\.parse|Object\.(create|getPrototypeOf)|Reflect\.(get|apply|construct|getPrototypeOf))$/;

/** What has no type at all, so that the compiler lets it be anything: it must be given one. */
function untyped(source: Source): string[] {
  const { file, nodes, code, at } = source;
  return nodes.flatMap(({ node, above }) => {
    // Given to somebody else, it cannot be followed.
    if (UNTYPED_CALLS.test(builtIn(source, node)))
      return above[0]?.callee === node || file.startsWith('db/') ? [] : [at(node)];
    if (node.type !== 'CallExpression' || UNTYPED[file]?.includes(code(node))) return [];
    const callee = bare(child(node, 'callee'))!;
    const name = calledAs(source, callee);
    const isDoor =
      DOORS.has(name) ||
      (name === 'open' && /(^|\.)vault$/i.test(code(child(callee, 'object') ?? callee)));
    if (isDoor ? inOneOf(file, GENERIC_HOMES) : file.startsWith('db/')) return [];
    const isAnswer = callee.type === 'MemberExpression' && name === 'json';
    if (!isDoor && !isAnswer && !UNTYPED_CALLS.test(builtIn(source, callee))) return [];
    // Out of a door nothing of ours comes at all, and else only in its home.
    const isFine = (type: Node | undefined) => {
      const ours = oursIn(source, type);
      // `typeof other` is whatever type that has.
      if (!type || /\btypeof\b/.test(code(type))) return false;
      return isDoor ? !ours.length : mayMake(source, ours);
    };
    if (isDoor && node.typeArguments) return isFine(child(node, 'typeArguments')) ? [] : [at(node)];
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
        isFine(child(made, 'returnType')));
    return fine ? [] : [at(node)];
  });
}

/** Types that a route gives to what was sent, which only `http/input.ts` can look at. */
function typedRequests(source: Source): string[] {
  const { file, nodes, at } = source;
  return nodes.flatMap(({ node }) => {
    if (!node.typeArguments) return [];
    if (node.type === 'CallExpression') {
      const callee = bare(child(node, 'callee'));
      const isRoute = /^(get|post|put|patch|delete|head|options|all|route)$/;
      return callee?.type === 'MemberExpression' && isRoute.test(calledAs(source, callee))
        ? [at(node)]
        : [];
    }
    // `(request: FastifyRequest<{ Params: { id: PersonId } }>) => ...`
    const name = node.type === 'TSTypeReference' ? nameOf(child(node, 'typeName')) : '';
    return TYPES.origin(file, name).startsWith('fastify#') &&
      oursIn(source, node.typeArguments).length
      ? [at(node)]
      : [];
  });
}

/** Whatever would keep the proof when a step is changed or read back, where a spread loses it. */
function copied(source: Source): string[] {
  const { file, nodes, code } = source;
  if (file.startsWith('db/')) return [];
  const surroundings = new Map(nodes.map(({ node, above }) => [node, above]));
  /** A call with nothing that could be a step: each part is written out, or its type is known. */
  const isPlain = (call: Node | undefined, callee: Node) =>
    call?.type === 'CallExpression' &&
    call.callee === callee &&
    list(call, 'arguments').every((given, n) => {
      const it = bare(given)!;
      if (it.type === 'ObjectExpression') return n > 0;
      if (it.type !== 'Identifier') return false;
      const around = surroundings.get(call)!;
      const type = child(declaredType(source, nameOf(it), around), 'typeAnnotation');
      if (!type || /^TS(Unknown|Any|Object)Keyword$/.test(type.type)) return false;
      if (/\btypeof\b/.test(code(type))) return false;
      const isAny = [...typesIn(type)].some((name) => anyTypes(around).has(name));
      return !isAny && !oursIn(source, type).some((name) => /^(StepRef|NameFree)$/.test(name));
    });
  return nodes
    .flatMap(({ node, above }) => {
      const wrong = [node];
      // Not only where it is called: `const again = Object.assign` is the same.
      if (node.type === 'Identifier' && node.name === 'structuredClone')
        // The name of a part is looked at below.
        return isPlain(above[0], node) || (above[0]?.property === node && !above[0].computed)
          ? []
          : wrong;
      const name = builtIn(source, node);
      if (name === 'globalThis.structuredClone') return isPlain(above[0], node) ? [] : wrong;
      // With a name that is not written out it could be any of them.
      if (/^Object\.(assign|create|defineProperties|setPrototypeOf|)$/.test(name))
        return /^\(null\)/.test(source.text.slice(node.end)) ||
          (name === 'Object.assign' && isPlain(above[0], node))
          ? []
          : wrong;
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
    none(
      SOURCES.flatMap(forged),
      'A cast, `any`, an overload or a type guard says here that something is a secret, an ID, an occasion, a refusal or a proof, and nobody has looked whether it is. Let the place that looks make it. What was typed or sent: a reader of `http/input.ts`. A row: `server/db/`. A refusal: `refuse()`. A proof: pass on the one that you were given. For a helper that returns any type, take a type that is known. If all that goes in has its right type already and only the compiler cannot follow, add the text to `JOINED` with a reason.',
    );
    // The two proofs are made once each, and a refusal once.
    const made = (name: string) =>
      SOURCES.flatMap(({ file, nodes }) =>
        nodes.flatMap(({ node }) =>
          node.type === 'TSAsExpression' && typesIn(node.typeAnnotation).has(name) ? [file] : [],
        ),
      );
    const once =
      'This is made in one place only, so that having one proves what the design says. Pass on the one that you were given. If its home has moved, or its type has a new name, change it here too.';
    just(made('StepRef'), ['db/change.ts'], once);
    just(made('NameFree'), ['media-gate.ts'], once);
    just(made('Refusal'), ['refuse.ts'], once);
  });

  it('are not made of something that has no type', () => {
    none(
      SOURCES.flatMap(untyped),
      'The compiler believes any type of what comes out of here, also that it is a password, an ID or a proof. Give it `unknown`, as `const read: unknown = JSON.parse(text)`, and look at it. Or give it a type that is written out and has none of ours in it: plain texts and numbers, which `http/input.ts` or `server/db/` turn into ours. If it can end in no type of ours, add the call to `UNTYPED` with a reason.',
    );
    none(
      SOURCES.flatMap(typedRequests),
      'Fastify does not look whether what was sent has this type, so a password or an ID would come in unread. Leave the type away and read the request with `fields(body, { ... })` and the readers of `http/input.ts`. If a reader is missing, add it there. There is no list of exceptions.',
    );
  });

  it('are not made where the compiler was told to look away', () => {
    const found = SOURCES.flatMap(({ file, text }) =>
      text
        .split('\n')
        .flatMap((line, n) =>
          /@ts-(expect-error|ignore|nocheck)/.test(line) ? [`${file}:${n + 1} ${line.trim()}`] : [],
        ),
    );
    none(
      found,
      'Behind this comment anything can be called a secret, an ID or a proof, and the compiler says nothing. Take it away and mend what the compiler says. If a type of a library is wrong, write a small type of your own for it. There is no list of exceptions.',
    );
  });

  it('are never copied with the proof on them', () => {
    none(
      SOURCES.filter(({ file }) => !(file in COPIES)).flatMap(copied),
      'A step that was sent proves that it was saved first. A copy of it that was changed would still count as that proof. If no step can come here, say so with a type: write out the type of what is copied (`const policy: JsonObject = ...`), or name the fields of the new object instead of spreading a type that stands for any other. Or change the object itself, `client.users = ...`. If the type cannot be written out, list the file in `COPIES` with its count.',
    );
    none(
      miscounted(copied, COPIES),
      'This file may copy objects whose type is not written out, but only as many as `COPIES` says. Write out the type of what is copied, or name the fields of the new object. If you took a copy away, or if the new one can never be a step, change the count.',
    );
  });

  it('have no exception that is not needed any more', () => {
    const places = ({ nodes, code }: Source) =>
      nodes
        .filter(({ node }) =>
          /^(TS(As|Satisfies)Expression|TSType(Assertion|Predicate)|CallExpression)$/.test(
            node.type,
          ),
        )
        .map(({ node }) => code(node));
    none(
      [...notOnce(places, JOINED), ...notOnce(places, UNTYPED)],
      'A text of `JOINED` or `UNTYPED` excuses one place, which somebody has looked at. If it is gone or has changed, change the list. If it stands there twice, nobody has looked at the second: put it into one function and call that, or do without the cast.',
    );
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
    ...[DEVELOPER, NO_SENTENCE, READS_ERRORS, JOINED, UNTYPED, COPIES].flatMap((each) =>
      Object.keys(each),
    ),
  ];
  none(
    [...new Set(homes)].filter((home) => !existsSync(join(SERVER, home))),
    'A list of this file names a file or folder that is not in `server/`. A new file of that name would be excused unseen. If it was renamed, write the new name. If it is gone, take it off every list.',
  );
});
