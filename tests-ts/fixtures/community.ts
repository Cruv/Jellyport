// Empty installation with real pairing, authentication, Discord and SQLite.
// Server-side data is synthetic. All HTTP services bind ephemeral loopback ports.
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp, type JellyportApp } from '../../server/main.js';
import { DemoServers } from '../../server/demo.js';
import { startGateway, type PrivateMessage } from './gateway.js';

export async function startCommunity() {
  const inherited = Object.entries(process.env).filter(([key]) => key.startsWith('JELLYPORT_'));
  for (const [key] of inherited) delete process.env[key];
  const dir = await mkdtemp(join(tmpdir(), 'jellyport-community-'));
  const gateway = await startGateway();
  const media = new DemoServers();
  const admin = { username: 'admin', password: randomUUID(), apiKey: randomUUID() };
  media.users.jellyfin.push({
    Id: 'admin',
    Name: admin.username,
    Policy: { IsAdministrator: true, IsDisabled: false },
  });
  const passwords = new Map<string, string>([['admin', admin.password]]);
  const sessions = new Map<string, string>();
  const ServerId = 'demo-jellyfin';
  const auth = createServer(async (req, res) => {
    const json = (payload: unknown, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    if (req.url === '/System/Info/Public') return json({ Id: ServerId });
    if (req.url === '/Users/AuthenticateByName' && req.method === 'POST') {
      const data: Buffer[] = [];
      for await (const chunk of req) data.push(chunk);
      const { Username, Pw } = JSON.parse(Buffer.concat(data).toString());
      const User = media.users.jellyfin.find((row) => row.Name === Username);
      if (!User || User.Policy?.IsDisabled || !Pw || passwords.get(User.Id) !== Pw)
        return json({}, 401);
      const AccessToken = randomUUID();
      sessions.set(AccessToken, User.Id);
      return json({ ServerId, User, AccessToken });
    }
    const token = /Token="([^"]+)"/.exec(req.headers.authorization ?? '')?.[1];
    if (token === admin.apiKey) {
      if (req.url === '/System/Info') return json({ Id: ServerId });
      if (req.url === '/Auth/Keys')
        return json({ Items: [{ AppName: 'Synthetic', AccessToken: token }] });
    }
    if (token && sessions.has(token)) {
      if (req.url === '/Users/Me')
        return json(media.users.jellyfin.find((row) => row.Id === sessions.get(token)));
      if (req.url === '/Sessions/Logout') {
        sessions.delete(token);
        return json({}, 204);
      }
    }
    return json({}, 401);
  });
  let app: JellyportApp | undefined;
  const close = async () => {
    try {
      await app?.close();
    } finally {
      auth.closeAllConnections();
      await new Promise<void>((resolve) => auth.close(() => resolve()));
      for (const [key, value] of inherited) process.env[key] = value;
      await rm(dir, { recursive: true, force: true });
      await gateway.close();
    }
  };
  try {
    await new Promise<void>((resolve, reject) =>
      auth.on('error', reject).listen(0, '127.0.0.1', resolve),
    );
    const address = auth.address();
    if (!address || typeof address === 'string') throw Error('Expected Jellyfin loopback port');
    const jellyfinUrl = 'http://127.0.0.1:' + address.port;
    const creates: string[] = [];
    let lost: string | undefined;
    const loseNextCreateFor = (name: string) => {
      lost = name;
    };
    app = await createApp({
      demo: false,
      dataDir: dir,
      secureCookie: false,
      allowedHosts: ['127.0.0.1'],
      clientFactory: (url, key, kind) => {
        const client = media.factory(url, key, kind);
        const create = client.createUser.bind(client);
        const change = client.setPassword.bind(client);
        client.createUser = async (name, password) => {
          creates.push(name);
          const row = await create(name, password);
          passwords.set(row.Id, password);
          if (name === lost) {
            lost = undefined;
            throw new Error('Response lost after synthetic creation.');
          }
          return row;
        };
        client.setPassword = async (id, password) => {
          await change(id, password);
          passwords.set(id, password);
        };
        return client;
      },
    });
    const url = await app.listen({ host: '127.0.0.1', port: 0 });
    // Feed the actual private message back into synthetic Jellyfin's HTTP sign-in.
    // No password or session ever leaves this function in a test assertion.
    async function signIn(message: PrivateMessage) {
      if (message.outcome === 'refused') return null;
      const Username = /Username:\s*(\S+)/.exec(message.content)?.[1]?.replaceAll('\\', '');
      const Pw = /Password:\s*(\S+)/.exec(message.content)?.[1];
      const response = await fetch(jellyfinUrl + '/Users/AuthenticateByName', {
        method: 'POST',
        body: JSON.stringify({ Username, Pw }),
      });
      const result = await response.json();
      if (!response.ok || !result.AccessToken) return null;
      const current = await fetch(jellyfinUrl + '/Users/Me', {
        headers: { Authorization: 'MediaBrowser Token="' + result.AccessToken + '"' },
      });
      const user = await current.json();
      return current.ok && user.Id === result.User.Id && user.Policy.IsAdministrator === false
        ? user.Name
        : null;
    }
    return {
      url,
      jellyfinUrl,
      app,
      admin,
      media,
      gateway,
      creates,
      signIn,
      loseNextCreateFor,
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
export type Community = Awaited<ReturnType<typeof startCommunity>>;
