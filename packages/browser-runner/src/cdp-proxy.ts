import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { WebSocketServer } from 'ws';
import type { CdpHub, HubClient } from './cdp-hub.ts';

// The only way into the agent's Chrome: a local HTTP/WebSocket server whose every path starts
// with a random token (new on each runner start). It listens on 127.0.0.1, which Docker
// containers can reach through host.docker.internal — without the token they get 404 and
// nothing else. The token goes only to the runner's own clients and, per run, to Claude's
// Playwright MCP (--cdp-endpoint). Serves the bits of Chrome's DevTools HTTP API Playwright
// uses (/json/version) plus /json/list, and the browser WebSocket.

const NOT_FOUND = JSON.stringify({ error: 'not found' });

export class CdpProxy {
  private hub: CdpHub;
  private up: () => boolean;
  private server: http.Server;
  private wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 * 1024 });
  readonly token = randomBytes(32).toString('base64url');
  private version: { product?: string; protocolVersion?: string; userAgent?: string; jsVersion?: string } = {};
  port = 0;

  constructor(hub: CdpHub, up: () => boolean) {
    this.hub = hub;
    this.up = up;
    this.server = http.createServer((req, res) => void this.onRequest(req, res));
    this.server.on('upgrade', (req, socket, head) => {
      const rest = this.strip(req.url);
      if (rest === null || !/^\/devtools\/browser(\/[\w-]*)?$/.test(rest) || !this.up()) {
        socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        const client: HubClient = {
          send: (raw) => { if (ws.readyState === ws.OPEN) ws.send(raw); },
          close: () => ws.close(),
        };
        hub.add(client);
        ws.on('message', (d) => hub.fromClient(client, String(d)));
        ws.on('close', () => hub.remove(client));
        ws.on('error', () => ws.close());
      });
    });
  }

  listen(port = 0): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, '127.0.0.1', () => {
        this.port = (this.server.address() as AddressInfo).port;
        resolve();
      });
    });
  }

  close(): Promise<void> {
    return new Promise((r) => this.server.close(() => r()));
  }

  setVersion(v: CdpProxy['version']): void {
    this.version = v ?? {};
  }

  browserWsUrl(): string {
    return `ws://127.0.0.1:${this.port}/${this.token}/devtools/browser`;
  }

  /** The path after the token, or null when the token is missing or wrong. */
  strip(url: string | undefined): string | null {
    const path = (url ?? '/').split('?')[0];
    const m = path.match(/^\/([^/]*)(\/.*)?$/);
    if (!m) return null;
    const got = Buffer.from(m[1]);
    const want = Buffer.from(this.token);
    if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
    return m[2] ?? '/';
  }

  private async onRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const send = (status: number, body: string) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
      res.end(body);
    };
    const rest = this.strip(req.url);
    if (rest === null || req.method !== 'GET' || !this.up()) return send(404, NOT_FOUND);
    const p = rest.replace(/\/+$/, '');
    if (p === '/json/version') {
      return send(200, JSON.stringify({
        Browser: this.version.product ?? 'Chrome', 'Protocol-Version': this.version.protocolVersion ?? '1.3',
        'User-Agent': this.version.userAgent ?? '', 'V8-Version': this.version.jsVersion ?? '',
        webSocketDebuggerUrl: this.browserWsUrl(),
      }));
    }
    if (p === '/json' || p === '/json/list') {
      try {
        const { targetInfos } = await this.hub.call('Target.getTargets');
        return send(200, JSON.stringify((targetInfos as { targetId: string; type: string; title: string; url: string }[])
          .map((t) => ({ id: t.targetId, type: t.type, title: t.title, url: t.url }))));
      } catch {
        return send(502, JSON.stringify({ error: 'Chrome did not answer' }));
      }
    }
    return send(404, NOT_FOUND);
  }
}
