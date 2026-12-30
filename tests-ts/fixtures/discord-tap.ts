// Sits between the app and the stand-in gateway, on 127.0.0.1 as well. It writes down every request
// and what the app sends over the socket, and can spoil any answer. `gateway.ts` stays as it is.
import { createServer, request as httpRequest, type IncomingMessage } from 'node:http';
import { createRequire } from 'node:module';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';

export interface TapRequest {
  method: string;
  /** Without `/api/v10`, with the query. */
  path: string;
  body: any;
}
/** What happens instead of the gateway's own answer. `change` gets that answer first. */
export type TapFault =
  | { status: number; body: unknown; headers?: Record<string, string> }
  | { change: (body: any) => unknown }
  /** The gateway gets the request; the app never hears back. */
  | 'lose'
  /** The answer comes when `release` is called. */
  | 'hold';

export async function startTap() {
  const rest = createRequire(import.meta.url)('@discordjs/rest').DefaultRestOptions;
  const upstream = new URL(rest.api as string);
  if (upstream.hostname !== '127.0.0.1') throw Error('Start the stand-in gateway first');
  const requests: TapRequest[] = [];
  const identified: { intents: number }[] = [];
  const faults: { method: string; path: RegExp; fault: TapFault; times: number }[] = [];
  const held: (() => void)[] = [];
  const pairs = new Map<WebSocket, WebSocket>();
  const upgrades = new Set<Duplex>();
  const control = {
    stallUpgrade: false,
    upgrades: 0,
    /** Answers a resume as Discord does after a short break. Otherwise it is refused. */
    resume: true,
    resumed: 0,
    /** READY and the first server arrive in one piece, as they do when the app is busy. */
    together: false,
    /** READY and all after it wait for `release`. */
    holdReady: false,
  };
  let base = '';

  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const part of req) chunks.push(part);
    const raw = Buffer.concat(chunks);
    const method = req.method!;
    const path = req.url!.replace(/^\/api(\/v\d+)?/, '');
    requests.push({ method, path, body: raw.length ? JSON.parse(raw.toString()) : null });
    const send = (status: number, body: string, headers = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(body);
    };
    const found = faults.find((f) => f.times > 0 && f.method === method && f.path.test(path));
    if (found) found.times--;
    const fault = found?.fault;
    if (typeof fault === 'object' && 'status' in fault)
      return send(
        fault.status,
        typeof fault.body === 'string' ? fault.body : JSON.stringify(fault.body),
        fault.headers,
      );
    const answer = await new Promise<IncomingMessage>((resolve, reject) =>
      httpRequest(
        {
          host: '127.0.0.1',
          port: upstream.port,
          method,
          path: req.url,
          headers: { ...req.headers, host: upstream.host },
        },
        resolve,
      )
        .on('error', reject)
        .end(raw),
    ).catch(() => null);
    if (!answer || fault === 'lose') return req.socket.destroy();
    const parts: Buffer[] = [];
    for await (const part of answer) parts.push(part);
    let text = Buffer.concat(parts).toString();
    if (path === '/gateway/bot') text = text.replaceAll(upstream.host, base);
    if (typeof fault === 'object') text = JSON.stringify(fault.change(JSON.parse(text)));
    if (fault === 'hold') await new Promise<void>((resolve) => held.push(resolve));
    send(answer.statusCode!, text);
  });

  const sockets = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    control.upgrades++;
    upgrades.add(socket);
    socket.on('close', () => upgrades.delete(socket)).on('error', () => {});
    if (control.stallUpgrade) return void socket.on('end', () => socket.end()).resume();
    sockets.handleUpgrade(req, socket, head, (app) => {
      const gateway = new WebSocket('ws://' + upstream.host + '/gateway');
      const waiting: string[] = [];
      let resuming = false;
      let ready = '';
      let holding = false;
      pairs.set(app, gateway);
      gateway.on('open', () => waiting.forEach((frame) => gateway.send(frame)));
      gateway.on('message', (raw) => {
        const frame = raw.toString().replaceAll(upstream.host + '/gateway', base + '/gateway');
        const { t } = JSON.parse(frame);
        if (resuming && t === 'READY') return;
        if (resuming && t === 'GUILD_CREATE') {
          // The gateway began a new session, but the app only hears that the old one goes on.
          resuming = false;
          control.resumed++;
          return app.send(JSON.stringify({ op: 0, t: 'RESUMED', d: {}, s: null }));
        }
        if (control.holdReady && (t === 'READY' || holding)) {
          holding = true;
          return void held.push(() => app.send(frame));
        }
        if (control.together && t === 'READY') return void (ready = frame);
        if (!ready) return app.send(frame);
        socket.cork();
        app.send(ready);
        app.send(frame);
        socket.uncork();
        ready = '';
      });
      gateway.on('close', (code) => app.close(code >= 3000 ? code : 1000)).on('error', () => {});
      app.on('message', (raw) => {
        let frame = raw.toString();
        const { op, d } = JSON.parse(frame);
        if (op === 2) identified.push({ intents: d.intents });
        if (op === 6 && control.resume) {
          resuming = true;
          frame = JSON.stringify({ op: 2, d: { token: d.token } });
        }
        if (gateway.readyState === WebSocket.OPEN) gateway.send(frame);
        else waiting.push(frame);
      });
      app.on('close', () => {
        pairs.delete(app);
        gateway.close();
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Expected a loopback port');
  base = '127.0.0.1:' + address.port;
  const oldApi = rest.api;
  rest.api = 'http://' + base + '/api';

  return {
    requests,
    identified,
    control,
    /** Sockets of the app that are open or being opened. */
    get open() {
      return upgrades.size;
    },
    /** How many answers are being held back. */
    get held() {
      return held.length;
    },
    count: (method: string, path: RegExp) =>
      requests.filter((r) => r.method === method && path.test(r.path)).length,
    fault(method: string, path: RegExp, fault: TapFault, times = 1) {
      faults.push({ method, path, fault, times });
    },
    release() {
      for (const go of held.splice(0)) go();
    },
    /** An event as Discord would send it. */
    event(t: string, d: unknown) {
      for (const app of pairs.keys()) app.send(JSON.stringify({ op: 0, t, d, s: null }));
    },
    /** Discord ends the connection with this code. */
    end(code: number) {
      for (const app of pairs.keys()) app.close(code);
    },
    async close() {
      rest.api = oldApi;
      for (const go of held.splice(0)) go();
      for (const [app, gateway] of pairs) {
        app.terminate();
        gateway.terminate();
      }
      for (const socket of upgrades) socket.destroy();
      sockets.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
export type Tap = Awaited<ReturnType<typeof startTap>>;
