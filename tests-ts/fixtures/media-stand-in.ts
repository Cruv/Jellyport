// A small Emby or Jellyfin on 127.0.0.1 for the tests of the media gate. It behaves in the ways
// that matter there: names are unique whatever their letter case, a field without a value is left
// out of the answer, an access schedule gets a new row number at every write, and booleans of the
// home screen come back in title case. Every request is kept. Invented values only.
import { randomUUID } from 'node:crypto';
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import type { JsonObject, MediaItem } from '../../server/media.js';

export interface StandInUser {
  Id: string;
  Name: string;
  Policy?: JsonObject;
  Configuration?: JsonObject;
}
export interface StandInRequest {
  method: string;
  /** Without the query. */
  path: string;
  /** `userId` of the query, for the home screen and the marks. */
  user: string | null;
  /** Address with query, and headers, as they came. */
  url: string;
  headers: IncomingHttpHeaders;
  body: unknown;
  /** The status that was answered, or null if the connection was cut. */
  status: number | null;
}
/**
 * What goes wrong with a request. `lost`: it never takes effect and gets no answer. `lost_answer`:
 * it takes effect, the answer does not arrive. `hangs`: no effect and no answer, the connection stays
 * open. A number: that status, and no effect.
 */
export type Fault = 'lost' | 'hangs' | 'lost_answer' | number | undefined | void;

const without = (value: JsonObject): JsonObject =>
  Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== null));

const partialMarks = (() => {
  const parameters = [
    { name: 'userId', in: 'query', schema: { type: 'string', format: 'uuid' } },
    { name: 'itemId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
  ];
  const body = (name: string) => ({
    content: { 'application/json': { schema: { $ref: `#/components/schemas/${name}` } } },
  });
  return {
    paths: {
      '/UserItems/{itemId}/UserData': {
        get: {
          operationId: 'GetItemUserData',
          parameters,
          responses: { '200': body('UserItemDataDto') },
        },
        post: {
          operationId: 'UpdateItemUserData',
          parameters,
          requestBody: body('UpdateUserItemDataDto'),
        },
      },
    },
    components: {
      schemas: {
        UserItemDataDto: {
          type: 'object',
          properties: { Played: { type: 'boolean' }, IsFavorite: { type: 'boolean' } },
        },
        UpdateUserItemDataDto: {
          type: 'object',
          properties: {
            Played: { type: 'boolean', nullable: true },
            IsFavorite: { type: 'boolean', nullable: true },
          },
        },
      },
    },
  };
})();

export async function startMediaServer(kind: 'emby' | 'jellyfin', server_id = randomUUID()) {
  const tokens = new Map<string, string>();
  let schedule = 100;
  const world = {
    kind,
    server_id: server_id.replaceAll('-', ''),
    url: '',
    users: new Map<string, StandInUser>(),
    passwords: new Map<string, string>(),
    layouts: new Map<string, JsonObject>(),
    marks: new Map<string, JsonObject>(),
    items: [] as MediaItem[],
    requests: [] as StandInRequest[],
    contract: partialMarks as unknown,
    /** Runs before a request is handled: changes the world, and may name a fault. */
    before: (_request: StandInRequest): Fault | Promise<Fault> => undefined,
    /** What the server says about itself to anybody. Undefined: the same ID as with a key. */
    public_info: undefined as unknown,
    /** Jellyfin names its server on every account. False: this one does not. */
    names_server: true,
    /** What a stored policy looks like when it is read. */
    show: (user: StandInUser): JsonObject => ({ ...user }) as JsonObject,
    add(name: string, changes: Partial<StandInUser> & { password?: string } = {}): StandInUser {
      const user: StandInUser = {
        Id: changes.Id ?? randomUUID().replaceAll('-', ''),
        Name: name,
        Policy: {
          IsAdministrator: false,
          IsDisabled: false,
          EnableAllFolders: true,
          EnabledFolders: [],
          MaxParentalRating: null,
          InvalidLoginAttemptCount: 0,
          AuthenticationProviderId: 'Default',
          PasswordResetProviderId: 'Default',
          ...changes.Policy,
        },
        Configuration: { PlayDefaultAudioTrack: true, SubtitleMode: 'Default', OrderedViews: [] },
      };
      if ('Policy' in changes && changes.Policy === undefined) delete user.Policy;
      if (changes.Configuration) user.Configuration = changes.Configuration;
      world.users.set(user.Id, user);
      world.passwords.set(user.Id, changes.password ?? 'invented-other-password');
      return user;
    },
    /** Everything that could change something. */
    writes: () => world.requests.filter(({ method }) => !['GET', 'OPTIONS'].includes(method)),
    wrote: () => world.writes().map(({ method, path }) => `${method} ${path}`),
    async close() {
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };

  const layoutOf = (id: string): JsonObject => {
    const stored = world.layouts.get(id) ?? {};
    const custom = Object.entries((stored.CustomPrefs ?? {}) as JsonObject).map(([key, value]) => [
      key,
      value === 'true' ? 'True' : value === 'false' ? 'False' : value,
    ]);
    return {
      ShowBackdrop: true,
      ...stored,
      Id: `layout-of-${id}`,
      Client: 'emby',
      CustomPrefs: { homesection9: 'none', ...Object.fromEntries(custom) },
    };
  };
  const shown = (user: StandInUser) => {
    const value = world.show(structuredClone(user));
    if (value.Policy) value.Policy = without(value.Policy as JsonObject);
    return world.kind === 'jellyfin' && world.names_server
      ? { ...value, ServerId: world.server_id }
      : value;
  };

  /** The status and the body of the answer. */
  function handle(
    request: IncomingMessage,
    { method, path, user: userId, body }: StandInRequest,
  ): [number, unknown?] {
    const given = (body ?? {}) as JsonObject;
    if (path === '/System/Info/Public' && world.public_info !== undefined)
      return [200, world.public_info];
    if (path === '/System/Info' || path === '/System/Info/Public')
      return [200, { Id: world.server_id, ProductName: 'Jellyfin Server' }];
    if (path === '/Library/VirtualFolders')
      return [200, [{ Name: 'Films', ItemId: 'f'.repeat(32), Locations: [`/${kind}/films`] }]];
    if (path === '/api-docs/openapi.json') return [200, world.contract];
    if (method === 'GET' && path === '/Users') return [200, [...world.users.values()].map(shown)];
    if (path === '/Users/Me') {
      const token = /Token="([^"]+)"/.exec(request.headers.authorization ?? '')?.[1] ?? '';
      const user = world.users.get(tokens.get(token) ?? '');
      return user ? [200, shown(user)] : [401];
    }
    if (path === '/Users/New') {
      const name = String(given.Name);
      if ([...world.users.values()].some((user) => user.Name.toLowerCase() === name.toLowerCase()))
        return [400];
      return [200, shown(world.add(name, { password: String(given.Password) }))];
    }
    if (path === '/Users/AuthenticateByName') {
      const user = [...world.users.values()].find(
        ({ Name }) => Name.toLowerCase() === String(given.Username).toLowerCase(),
      );
      // The password that an API key sets belongs to the built-in provider only.
      const provider = user?.Policy?.AuthenticationProviderId ?? 'Default';
      if (!user || provider !== 'Default' || world.passwords.get(user.Id) !== given.Pw) {
        if (user?.Policy)
          user.Policy.InvalidLoginAttemptCount = Number(user.Policy.InvalidLoginAttemptCount) + 1;
        return [401];
      }
      const token = randomUUID().replaceAll('-', '');
      tokens.set(token, user.Id);
      return [200, { AccessToken: token, ServerId: world.server_id, User: shown(user) }];
    }
    if (path === '/Sessions/Logout') return [204];
    if (path === '/DisplayPreferences/usersettings') {
      if (method === 'GET') return [200, layoutOf(userId!)];
      world.layouts.set(userId!, given);
      return [204];
    }
    const item = /^\/UserItems\/([^/]+)\/UserData$/.exec(path)?.[1];
    if (item) {
      const key = `${userId}/${item}`;
      const state = { Played: false, IsFavorite: false, ...world.marks.get(key) };
      if (method === 'GET') return [200, { ...state, ItemId: item }];
      world.marks.set(key, { ...state, ...given });
      return [204];
    }
    const [, id, part] = /^\/Users\/([^/]+)(?:\/(\w+))?$/.exec(path) ?? [];
    const user = world.users.get(id ?? '');
    if (!user) return [404];
    if (part === 'Items')
      return [
        200,
        {
          Items: world.items.map((entry) => ({
            ...entry,
            UserData: { Played: false, IsFavorite: false, ...world.marks.get(`${id}/${entry.Id}`) },
          })),
        },
      ];
    if (part === 'Policy') {
      const schedules = Array.isArray(given.AccessSchedules) ? given.AccessSchedules : undefined;
      user.Policy = {
        ...given,
        ...(schedules && {
          AccessSchedules: schedules.map((entry) => ({ ...entry, Id: ++schedule, UserId: id })),
        }),
      };
      return [204];
    }
    if (part === 'Configuration') {
      user.Configuration = given;
      return [204];
    }
    return [200, shown(user)];
  }

  const http = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => void answer(request, response, Buffer.concat(chunks)));
  });
  async function answer(request: IncomingMessage, response: ServerResponse, given: Buffer) {
    const url = new URL(request.url!, 'http://127.0.0.1');
    const text = given.toString('utf8');
    const entry: StandInRequest = {
      method: request.method!,
      path: decodeURIComponent(url.pathname),
      user: url.searchParams.get('userId'),
      url: request.url!,
      headers: request.headers,
      body: text ? JSON.parse(text) : null,
      status: null,
    };
    world.requests.push(entry);
    const fault = await world.before(entry);
    if (fault === 'hangs') return;
    if (fault === 'lost') return void request.socket.destroy();
    const [status, body] = typeof fault === 'number' ? [fault] : handle(request, entry);
    if (fault === 'lost_answer') return void request.socket.destroy();
    entry.status = status;
    response.writeHead(status, { 'Content-Type': 'application/json' });
    response.end(body === undefined ? undefined : JSON.stringify(body));
  }
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  world.url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  return world;
}

export type StandIn = Awaited<ReturnType<typeof startMediaServer>>;
