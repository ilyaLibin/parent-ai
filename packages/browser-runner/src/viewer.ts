import type http from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import type { Store } from './store.ts';
import type { Scheduler } from './scheduler.ts';
import type { LiveView, Viewport } from './live.ts';
import { toCdp, type ViewerMsg } from './viewer-input.ts';

export type { LiveView } from './live.ts';

// The live viewer (phone or desktop): /browser/ serves the page; /browser/ws?t=<token> streams
// the live tab and takes input, only while no claude run is active. The page is sized to one
// viewer — the last one that sent a size or input — so a phone and a desktop open together
// don't fight. A desktop size stays while Claude works; a phone size (mobile layout) is dropped.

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
  const sizes = new Map<WebSocket, Viewport | null>(); // open viewers, oldest first
  let owner: WebSocket | null = null;

  const applySize = () => {
    const v = owner ? sizes.get(owner) ?? null : null;
    void live.setViewport(v && (scheduler.inputEnabled() || !v.mobile) ? v : null);
  };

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
    let last = '';
    sizes.set(ws, null);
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
      applySize();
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
        owner = ws; // this viewer is the one being used now
        if (msg.t === 'size') {
          const mobile = msg.mobile !== false;
          const dpr = mobile ? Math.min(3, Math.max(1, Number(msg.dpr) || 1)) : 1;
          sizes.set(ws, { w: Math.max(100, Math.round(msg.w)), h: Math.max(100, Math.round(msg.h)), dpr, mobile });
          return syncMode();
        }
        applySize();
        if (!scheduler.inputEnabled()) return; // Claude is working: watch only
        if (msg.t === 'tab') return void live.switchTab(msg.targetId);
        void live.input(toCdp(msg, 1));
      } catch (err) {
        send({ t: 'error', message: err instanceof Error ? err.message : String(err) });
      }
    });

    ws.on('close', () => {
      clearInterval(timer);
      sizes.delete(ws);
      if (owner === ws) owner = [...sizes.keys()].at(-1) ?? null;
      applySize();
      unsubscribe();
    });
  }
}
