// A small Fastify instance with the real guard, stand-in records, a stand-in Jellyfin and stand-in
// routes, for the three tests of task 1.6. Every value is invented.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import staticFiles from '@fastify/static';
import Fastify, { type FastifyInstance, type LightMyRequestResponse } from 'fastify';
import { expect, vi } from 'vitest';
import type {
  AccountList,
  NewHistoryLine,
  ReadAccount,
  Records,
  RecordsChange,
  SettingValues,
} from '../../server/contracts.js';
import {
  ROUTES,
  type PlainText,
  type SettingName,
  type SetupAnswer,
  type SessionAnswer,
} from '../../server/http/answers.js';
import {
  FAILURE_OPTIONS,
  jellyfinRefusal,
  Refused,
  valueOrRefuse,
} from '../../server/http/errors.js';
import { installGuard, type GuardOptions } from '../../server/http/guard.js';
import { fields, secret } from '../../server/http/input.js';
import {
  JellyfinAuthClient,
  JellyfinAuthError,
  type JellyfinAuthentication,
} from '../../server/jellyfin-auth.js';
import { refuse } from '../../server/refuse.js';

export const SERVER_URL = 'http://jellyfin.test:8096';
export const SERVER_ID = 'invented-server-id';
export const API_KEY = 'invented-service-key';
export const PASSWORD = 'invented-administrator-password!42';
export const DEMO_PASSWORD = 'invented-demo-password';
export const PRIVATE = 'invented-private-fact';

type Response = LightMyRequestResponse;
export type Browser = { cookie: string; 'x-csrf-token': string };
type Jellyfin = SettingValues['jellyfin'];

/** Records in memory. A change is kept whole or not at all, as `server/db/` does it. */
function standInRecords(jellyfin: Partial<Jellyfin>, configured: boolean, carried: boolean) {
  let kept = {
    signin: { state: configured ? 'configured' : 'pending' },
    jellyfin: {
      state: 'not_connected',
      url: null,
      key: null,
      server_id: null,
      key_name: null,
      public_url: null,
      template_id: null,
      ...jellyfin,
    },
    first_start: carried
      ? {
          code: 'connections_carried',
          at: '2026-01-02T03:04:05.000Z',
          parts: {
            signin: 'carried',
            jellyfin: 'carried',
            emby: 'absent',
            discord: 'carried',
            plans: 'carried',
            folders: 'unreadable',
          },
          emby_was_cleared: false,
          server_id_disagreed: false,
        }
      : { code: 'new_installation', at: '2026-01-02T03:04:05.000Z' },
  } as unknown as SettingValues;
  const history: NewHistoryLine[] = [];
  const setting = <N extends SettingName>(name: N) => kept[name];
  const records = {
    setting,
    change<T>(write: (records: RecordsChange) => T): T {
      const next = { ...kept };
      const lines: NewHistoryLine[] = [];
      const result = write({
        setting: <N extends SettingName>(name: N) => next[name],
        saveSetting: <N extends SettingName>(name: N, value: SettingValues[N]) => {
          next[name] = value;
        },
        addHistory: (line: NewHistoryLine) => void lines.push(line),
      } as unknown as RecordsChange);
      kept = next;
      history.push(...lines);
      return result;
    },
  } as Pick<Records, 'setting' | 'change'>;
  return {
    records,
    history,
    setting,
    /** As the command in the container does: the key and the pairing go, the address and ID stay. */
    reset(url?: string) {
      kept = {
        ...kept,
        signin: { state: 'pending' },
        jellyfin: {
          ...kept.jellyfin,
          state: 'not_connected',
          key: null,
          url: url ?? kept.jellyfin.url,
        },
      };
    },
  };
}

export function fakeAuthentication() {
  const behavior = {
    validationError: undefined as JellyfinAuthError | undefined,
    keyValidationError: undefined as JellyfinAuthError | undefined,
    keyValidationGate: undefined as ((key: string) => Promise<void>) | undefined,
    revoked: new Set<string>(),
    tokens: [] as string[],
  };
  const auth = {
    authenticate: vi.fn<JellyfinAuthentication['authenticate']>(
      async (_url, username, password, expectedServerId) => {
        if (expectedServerId !== SERVER_ID)
          throw new JellyfinAuthError('Another invented server.', 502);
        if (password !== PASSWORD)
          throw new JellyfinAuthError('Jellyfin rejected the credentials.', 401);
        if (username === 'member')
          throw new JellyfinAuthError('An enabled administrator account is required.', 403);
        const accessToken = `interactive-secret-${behavior.tokens.length + 1}`;
        behavior.tokens.push(accessToken);
        return { serverId: SERVER_ID, userId: `${username}-id`, username, accessToken };
      },
    ),
    validateSession: vi.fn<JellyfinAuthentication['validateSession']>(
      async (_url, accessToken, serverId, userId) => {
        if (behavior.validationError) throw behavior.validationError;
        if (behavior.revoked.has(accessToken))
          throw new JellyfinAuthError('Jellyfin rejected the session.', 401);
        return { serverId, userId, username: userId.replace(/-id$/, ''), accessToken };
      },
    ),
    signOut: vi.fn<JellyfinAuthentication['signOut']>(async (_url, accessToken) => {
      behavior.revoked.add(accessToken);
    }),
    validateApiKey: vi.fn<JellyfinAuthentication['validateApiKey']>(async (_url, apiKey) => {
      if (behavior.keyValidationError) throw behavior.keyValidationError;
      await behavior.keyValidationGate?.(apiKey);
      return { serverId: SERVER_ID, apiKeyName: 'Invented key name' };
    }),
  } satisfies JellyfinAuthentication;
  return { auth, behavior };
}

/** An account as the media gate reads it. */
export const account = (id: string, name: string, usable_as_template: boolean) =>
  ({
    account_id: id,
    name,
    is_on: true,
    protected: false,
    usable_as_template,
  }) as ReadAccount<'jellyfin'>;

const running: Array<() => Promise<void>> = [];
export async function closeAll(): Promise<void> {
  for (const close of running.splice(0)) await close();
}

export interface FixtureOptions {
  /** Paired already, so that an administrator can sign in. */
  configured?: boolean;
  jellyfin?: Partial<Jellyfin>;
  carried?: boolean;
  demo?: boolean;
  secureCookie?: boolean;
  allowedHosts?: string[];
  /** The real sign-in client, against a server on this machine. */
  realClient?: boolean;
  gate?: GuardOptions['gate'];
  /** More routes, added after the guard. */
  routes?: (app: FastifyInstance) => void;
}

export async function fixture(options: FixtureOptions = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'jellyport-web-guard-'));
  mkdirSync(join(directory, 'assets'));
  writeFileSync(join(directory, 'index.html'), '<!doctype html><title>Invented page</title>');
  writeFileSync(join(directory, 'assets', 'page.js'), 'export {};');

  const paired: Partial<Jellyfin> = {
    state: 'connected',
    url: SERVER_URL,
    key: API_KEY,
    server_id: SERVER_ID,
  } as Partial<Jellyfin>;
  const store = standInRecords(
    { ...(options.configured ? paired : {}), ...options.jellyfin } as Partial<Jellyfin>,
    options.configured ?? false,
    options.carried ?? false,
  );
  const { auth, behavior } = fakeAuthentication();
  const authClient: JellyfinAuthentication = options.realClient ? new JellyfinAuthClient() : auth;
  const accounts = [
    account('template', 'Invented template', true),
    account('river', 'Invented member', true),
  ];
  const media = {
    asked: 0,
    server_id: SERVER_ID,
    refusal: undefined as Extract<AccountList, { whole: false }>['refusal'] | undefined,
  };
  const gate = {
    accountsAt: async (server: string) => {
      media.asked++;
      const read_at = '2026-01-02T03:04:05.000Z';
      return media.refusal
        ? { whole: false, server, read_at, refusal: media.refusal }
        : { whole: true, server, read_at, server_id: media.server_id, accounts };
    },
  } as unknown as GuardOptions['gate'];
  const logged: string[] = [];
  const onPaired = vi.fn();
  /** Which stand-in routes were reached, past the guard. */
  const reached: string[] = [];
  const routes: string[] = [];

  const app = Fastify({ ...FAILURE_OPTIONS, bodyLimit: 65_536 });
  app.addHook('onRoute', ({ method, url }) => {
    for (const one of [method].flat()) if (one !== 'HEAD') routes.push(`${one} ${url}`);
  });
  running.push(async () => {
    await app.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const guard = await installGuard(app, {
    records: store.records,
    auth_client: authClient,
    gate: options.gate ?? gate,
    secure_cookie: options.secureCookie ?? false,
    demo_password: options.demo ? DEMO_PASSWORD : null,
    allowed_hosts: options.allowedHosts ?? [],
    on_paired: onPaired,
    log: (line) => void logged.push(line),
  });

  await app.register(staticFiles, { root: directory, index: false });
  app.get('/', (_request, reply) => reply.sendFile('index.html'));
  app.get('/health', async () => ({ status: 'ok' }));
  // Like the route of task 3.2: it waits on the server, asks for the session again, then saves.
  app.put('/api/settings/jellyfin', async (request) => {
    reached.push('PUT /api/settings/jellyfin');
    const { key } = fields(request.body, { key: secret(4096) });
    const { url, server_id } = store.setting('jellyfin');
    try {
      await authClient.validateApiKey(url!, key, server_id!);
    } catch (error) {
      const refused = refuse('media_refused', { server: 'jellyfin' });
      throw new Refused(jellyfinRefusal(error, { 400: refused, 403: refused }));
    }
    valueOrRefuse(await guard.stillGood(request)());
    store.records.change((records) => {
      const saved = records.setting('jellyfin');
      records.saveSetting('jellyfin', { ...saved, key } as Jellyfin);
    });
    return { saved: true };
  });
  for (const route of ROUTES) {
    if (routes.includes(route)) continue;
    const [method, url] = route.split(' ') as ['GET' | 'POST' | 'PUT', string];
    app.route({
      method,
      url,
      handler: async () => {
        reached.push(route);
        return { fact: PRIVATE };
      },
    });
  }
  options.routes?.(app);
  await app.ready();
  return { app, guard, auth, behavior, store, accounts, media, logged, onPaired, reached, routes };
}
export type Fixture = Awaited<ReturnType<typeof fixture>>;

export const headers = (response: Response): Browser => {
  const body = response.json() as SessionAnswer | SetupAnswer;
  const cookie =
    response.cookies.find((item) => item.name === 'jellyport_setup_session' && item.value) ??
    response.cookies.find((item) => item.name === 'jellyport_session' && item.value);
  expect(cookie).toBeDefined();
  return {
    cookie: `${cookie!.name}=${cookie!.value}`,
    'x-csrf-token': 'session' in body ? body.session.token : body.token,
  };
};

export async function visit(app: FastifyInstance): Promise<Browser> {
  const response = await app.inject('/api/session');
  expect(response.statusCode).toBe(200);
  return headers(response);
}
export const post = (app: FastifyInstance, url: string, browser: object, payload?: object) =>
  app.inject({ method: 'POST', url, headers: { ...browser }, payload });

export async function connect({ app }: Fixture, browser?: Browser, url: PlainText = SERVER_URL) {
  const initial = browser ?? (await visit(app));
  const response = await post(app, '/api/setup/connect', initial, { url: `${url}/`, key: API_KEY });
  expect(response.statusCode, response.body).toBe(200);
  return { initial, response, current: headers(response) };
}
export const complete = ({ app }: Fixture, browser: Browser) =>
  post(app, '/api/setup/complete', browser, {
    template_id: 'template',
    public_url: 'https://watch.example.test/',
  });
export async function signIn({ app }: Fixture, name = 'administrator', password = PASSWORD) {
  const response = await post(app, '/api/login', await visit(app), { name, password });
  expect(response.statusCode, response.body).toBe(200);
  return { response, current: headers(response) };
}
/** Signed in on a paired installation. */
export async function signedIn(options: FixtureOptions = {}) {
  const value = await fixture({ configured: true, ...options });
  return { ...value, ...(await signIn(value)) };
}
export const settings = (app: FastifyInstance, browser: object = {}) =>
  app.inject({ url: '/api/settings', headers: { ...browser } });

/** A failure answer: this code, and nothing in it but the code and its facts. */
export function expectRefusal(response: Response, status: number, code: string, facts = {}) {
  expect({ status: response.statusCode, body: response.json() }).toEqual({
    status,
    body: { code, facts },
  });
  expect(response.headers['cache-control']).toBe('no-store');
}

/** Holds a call open until it is released. */
export function barrier() {
  let release!: () => void;
  let entered!: () => void;
  const waiting = new Promise<void>((resolve) => (release = resolve));
  const started = new Promise<void>((resolve) => (entered = resolve));
  return {
    started,
    release: () => release(),
    wait: async () => {
      entered();
      await waiting;
    },
  };
}
