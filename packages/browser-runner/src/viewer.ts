import type http from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import type { Store } from './store.ts';
import type { Scheduler } from './scheduler.ts';
import type { LiveView, Viewport } from './live.ts';
import { toCdp, type ViewerMsg } from './viewer-input.ts';

export type { LiveView } from './live.ts';

// The phone viewer: /browser/ serves the page; /browser/ws?t=<token> streams the live tab
// and takes input. Input (and phone-size emulation) only while no claude run is active.

const MAX_BUFFERED = 2_000_000;

export function viewerHttp(publicDir: string): (req: http.IncomingMessage, res: http.ServerResponse) => boolean {
  return (req, res) => {
    const path = new URL(req.url ?? '/', 'http://local').pathname;
    if (req.method !== 'GET') return false;
    if (path === '/browser') {
      res.writeHead(301, { location: '/browser/' + (req.url?.slice('/browser'.length) ?? '') });
      res.end();
      return true;
    }
    if (path !== '/browser/' && path !== '/browser/index.html') return false;
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(readFileSync(join(publicDir, 'viewer.html')));
    return true;
  };
}

interface Mode { t: 'mode'; input: boolean; running: boolean; waitingLogin: boolean; site: string | null }

function modeOf(store: Store, scheduler: Scheduler): Mode {
  const login = store.list({ active: true }).find((t) => t.status === 'waiting_login');
  return {
    t: 'mode',
    input: scheduler.inputEnabled(),
    running: scheduler.currentTaskId() !== null,
    waitingLogin: !!login,
    site: login?.question ?? null,
  };
}

export function attachViewer(
  server: http.Server,
  deps: { store: Store; scheduler: Scheduler; live: LiveView; pollMs?: number },
): void {
  const { store, scheduler, live } = deps;
  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://local');
    if (url.pathname !== '/browser/ws') {
      socket.end('HTTP/1.1 404 Not Found\r\n\r\n');
      return;
    }
    if (!store.checkViewerToken(url.searchParams.get('t') ?? '')) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => onViewer(ws));
  });

  function onViewer(ws: WebSocket): void {
    let size: Viewport | null = null;
    let last = '';
    const send = (m: unknown) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(m));
    };

    const syncMode = () => {
      const mode = modeOf(store, scheduler);
      const key = JSON.stringify(mode);
      if (key !== last) {
        last = key;
        send(mode);
      }
      void live.setViewport(mode.input && size ? size : null);
    };

    const unsubscribe = live.subscribe({
      frame: (f) => {
        if (ws.bufferedAmount < MAX_BUFFERED) send({ t: 'frame', ...f });
      },
      tabs: (t) => send({ t: 'tabs', ...t }),
    });
    syncMode();
    const timer = setInterval(syncMode, deps.pollMs ?? 1000);

    ws.on('message', (raw) => {
      let msg: ViewerMsg;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      try {
        if (msg.t === 'done') {
          const t = store.list({ active: true }).find((x) => x.status === 'waiting_login');
          if (t) scheduler.loginDone(t.id);
          return syncMode();
        }
        if (msg.t === 'stop') {
          const id = scheduler.currentTaskId();
          if (id !== null) scheduler.cancel(id);
          return syncMode();
        }
        if (msg.t === 'size') {
          size = { w: Math.round(msg.w), h: Math.round(msg.h), dpr: Math.min(3, Math.max(1, msg.dpr || 1)) };
          return syncMode();
        }
        if (!scheduler.inputEnabled()) return; // Claude is working: watch only
        if (msg.t === 'tab') return void live.switchTab(msg.targetId);
        void live.input(toCdp(msg, 1));
      } catch (err) {
        send({ t: 'error', message: err instanceof Error ? err.message : String(err) });
      }
    });

    ws.on('close', () => {
      clearInterval(timer);
      unsubscribe();
    });
  }
}
