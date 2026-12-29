import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { writeFileSync, chmodSync, existsSync, readFileSync } from 'node:fs';
import type { Store } from './store.ts';
import { HttpError, type Scheduler } from './scheduler.ts';
import { FILE_RE, type Analyzer } from './analyze.ts';
import { isStuck, nextNightStart, type DevSessions, type DevSession, type DevWhen } from './dev.ts';
import { scanSessions, sessionMessages } from './sessions-scan.ts';
import { VOICE_MAX_BYTES, type VoiceJobs } from './voice.ts';

const PROFILE_HEADER = '# Owner details (for forms and orders)\n\n';

// HTTP API. Bearer routes are for the bot and api containers; /local/* is for the helper
// commands Claude runs (per-run secret). `extra` lets the viewer serve /browser/.

export const VIEWER_TTL_MS = 24 * 3600_000;

export interface ServerDeps {
  store: Store;
  scheduler: Scheduler;
  token: string;
  viewerBase: string;
  extra?: (req: http.IncomingMessage, res: http.ServerResponse) => boolean;
  /** The owner's details file Claude's CLAUDE.md imports (~/browser-agent/OWNER.md). */
  ownerProfilePath?: string;
  /** Reel analysis for collections (no browser). */
  analyzer?: Analyzer;
  /** Claude Code sessions on the repo, started from the MCP server. */
  dev?: DevSessions;
  /** ~/.claude/projects — transcripts of every Claude Code session on this Mac. */
  claudeProjectsDir?: string;
  /** Chrome state for GET /health (tab count, memory, uptime; no URLs). */
  chromeHealth?: () => Promise<unknown>;
  /** Voice recordings (record.py jobs). */
  voice?: VoiceJobs;
}

function startsAt(s: DevSession, now = Date.now()): number {
  const t = Math.max(now, s.notBefore ?? 0);
  return s.night ? nextNightStart(t) : t;
}

function devView(s: DevSession, full = false, dev?: DevSessions) {
  const { activity, prompt, lastText, ...rest } = s;
  return {
    ...rest,
    merged: dev ? dev.isMerged(s) : false,
    // Worktree and branch both deleted: nothing left to answer or approve.
    workGone: dev ? dev.workGone(s) : false,
    stuck: isStuck(s),
    // A queued session: when it may start (night window and/or usage-limit reset).
    startsAt: s.status === 'queued' ? startsAt(s) : null,
    prompt: full ? prompt : prompt.slice(0, 300),
    lastText: full ? lastText : lastText && lastText.slice(0, 600),
    ...(full ? { activity } : { lastActivity: activity.at(-1) ?? null }),
  };
}

/** `when` of a dev session: "now" / "night" (absent = default); anything else is a 400. */
function devWhen(v: unknown): DevWhen | undefined {
  if (v === undefined || v === null) return undefined;
  if (v === 'now' || v === 'night') return v;
  throw new HttpError(400, 'when must be "now" or "night"');
}

const ANALYZE_MAX_BYTES = 40 * 1024 * 1024;

function send(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

async function readJson(req: http.IncomingMessage, maxBytes = 100_000): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > maxBytes) throw new HttpError(413, 'body too large');
    chunks.push(chunk as Buffer);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' ? v : {};
  } catch {
    throw new HttpError(400, 'bad json');
  }
}

function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function str(v: unknown, field: string): string {
  if (typeof v !== 'string' || !v.trim()) throw new HttpError(400, `${field} is required`);
  return v.trim();
}

function num(v: unknown, field: string): number {
  const n = Number(v);
  if (!Number.isInteger(n)) throw new HttpError(400, `${field} must be an integer`);
  return n;
}

export function createServer(deps: ServerDeps): http.Server {
  const { store, scheduler } = deps;

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (deps.extra?.(req, res)) return;
    const url = new URL(req.url ?? '/', 'http://local');
    const path = url.pathname;
    const method = req.method ?? 'GET';

    if (path.startsWith('/local/')) {
      if (method !== 'POST') throw new HttpError(405, 'POST only');
      const taskId = num(req.headers['x-task-id'], 'x-task-id');
      const secret = String(req.headers['x-task-secret'] ?? '');
      const body = await readJson(req);
      if (path === '/local/ask') scheduler.ask(taskId, secret, str(body.question, 'question'));
      else if (path === '/local/need-login') scheduler.needLogin(taskId, secret, str(body.site, 'site'), str(body.what, 'what'));
      else if (path === '/local/notify') scheduler.notify(taskId, secret, str(body.text, 'text'));
      else throw new HttpError(404, 'not found');
      return send(res, 200, { ok: true });
    }

    if (path === '/health' && method === 'GET') {
      const chrome = deps.chromeHealth ? await deps.chromeHealth().catch((e) => ({ error: String(e?.message ?? e) })) : null;
      return send(res, 200, { ok: true, busy: scheduler.currentTaskId() !== null, chrome });
    }

    const auth = String(req.headers.authorization ?? '');
    if (!sameSecret(auth, `Bearer ${deps.token}`)) throw new HttpError(401, 'unauthorized');

    if (path === '/tasks' && method === 'POST') {
      const body = await readJson(req);
      const limit = (v: unknown, field: string, max: number) => {
        if (v === undefined || v === null) return undefined;
        const n = num(v, field);
        if (n < 1 || n > max) throw new HttpError(400, `${field} must be 1..${max}`);
        return n;
      };
      return send(res, 201, scheduler.submit(str(body.chatId, 'chatId'), str(body.prompt, 'prompt'), {
        silent: body.silent === true,
        maxTurns: limit(body.maxTurns, 'maxTurns', 300),
        timeoutMin: limit(body.timeoutMin, 'timeoutMin', 60),
        isolated: body.isolated === true,
      }));
    }
    if (path === '/tasks' && method === 'GET') {
      const recent = Number(url.searchParams.get('recent'));
      if (recent > 0) {
        const limit = Math.min(20, Math.max(1, Number(url.searchParams.get('limit')) || 5));
        return send(res, 200, { tasks: store.recent(Date.now() - recent, limit) });
      }
      return send(res, 200, { tasks: store.list({ active: url.searchParams.get('active') === '1' }) });
    }
    const m = path.match(/^\/tasks\/(\d+)(?:\/([a-z-]+))?$/);
    if (m) {
      const id = Number(m[1]);
      const action = m[2];
      if (!action && method === 'GET') {
        const t = store.get(id);
        if (!t) throw new HttpError(404, 'no such task');
        return send(res, 200, t);
      }
      if (method === 'POST' && action === 'done') return send(res, 200, scheduler.loginDone(id));
      if (method === 'POST' && action === 'cancel') return send(res, 200, scheduler.cancel(id));
      if (method === 'POST' && (action === 'question-message' || action === 'message-ids')) {
        const body = await readJson(req);
        if (!store.get(id)) throw new HttpError(404, 'no such task');
        store.addTaskMessage(id, num(body.messageId, 'messageId'));
        return send(res, 200, { ok: true });
      }
      if (method === 'POST' && action === 'messages') {
        const body = await readJson(req);
        return send(res, 200, scheduler.message(id, str(body.text, 'text')));
      }
    }
    if (path === '/replies' && method === 'POST') {
      const body = await readJson(req);
      const t = store.byMessage(num(body.messageId, 'messageId'));
      if (!t) throw new HttpError(404, 'not a browser task message');
      return send(res, 200, scheduler.message(t.id, str(body.text, 'text')));
    }
    if (path === '/events' && method === 'GET') {
      return send(res, 200, { events: store.events(Number(url.searchParams.get('after') ?? 0) || 0) });
    }
    if (path === '/events/ack' && method === 'POST') {
      const body = await readJson(req);
      store.ack(num(body.upTo, 'upTo'));
      return send(res, 200, { ok: true });
    }
    if (path === '/owner-profile' && method === 'GET') {
      if (!deps.ownerProfilePath) throw new HttpError(404, 'not configured');
      const raw = existsSync(deps.ownerProfilePath) ? readFileSync(deps.ownerProfilePath, 'utf8') : '';
      return send(res, 200, { text: raw.replace(PROFILE_HEADER, '').trim() });
    }
    if (path === '/owner-profile' && method === 'PUT') {
      if (!deps.ownerProfilePath) throw new HttpError(404, 'not configured');
      const body = await readJson(req);
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      if (text.length > 4000) throw new HttpError(413, 'profile too long');
      writeFileSync(deps.ownerProfilePath, `${PROFILE_HEADER}${text}\n`, { mode: 0o600 });
      chmodSync(deps.ownerProfilePath, 0o600);
      return send(res, 200, { ok: true });
    }
    if (path === '/analyze' && method === 'POST') {
      if (!deps.analyzer) throw new HttpError(404, 'not configured');
      const body = await readJson(req, ANALYZE_MAX_BYTES);
      const prompt = str(body.prompt, 'prompt');
      const files = Array.isArray(body.files) ? body.files : [];
      if (files.length > 40) throw new HttpError(400, 'too many files');
      const decoded = files.map((f: { name?: unknown; data?: unknown }) => {
        if (typeof f?.name !== 'string' || !FILE_RE.test(f.name) || typeof f.data !== 'string') throw new HttpError(400, 'bad file');
        return { name: f.name, data: Buffer.from(f.data, 'base64') };
      });
      return send(res, 201, deps.analyzer.submit(prompt, decoded));
    }
    const am = path.match(/^\/analyze\/([0-9a-f-]{36})$/);
    if (am && method === 'GET') {
      const job = deps.analyzer?.get(am[1]);
      if (!job) throw new HttpError(404, 'no such job');
      return send(res, 200, job);
    }
    if (path === '/dev-sessions' && method === 'GET') {
      const hours = Math.min(24 * 14, Math.max(1, Number(url.searchParams.get('hours')) || 24));
      const since = Date.now() - hours * 3600_000;
      const mine = deps.dev?.list(since) ?? [];
      const ids = new Set(mine.map((s) => s.sessionId));
      const others = deps.claudeProjectsDir
        ? scanSessions(deps.claudeProjectsDir, hours * 3600_000).filter((s) => !ids.has(s.sessionId))
        : [];
      return send(res, 200, { sessions: mine.map((s) => devView(s, false, deps.dev)), otherSessions: others });
    }
    if (path === '/dev-sessions' && method === 'POST') {
      if (!deps.dev) throw new HttpError(404, 'not configured');
      const body = await readJson(req);
      try {
        return send(res, 201, devView(deps.dev.start(str(body.prompt, 'prompt'), typeof body.title === 'string' ? body.title : undefined, devWhen(body.when) ?? 'now'), true));
      } catch (err) {
        if (err instanceof HttpError) throw err;
        throw new HttpError(409, (err as Error).message);
      }
    }
    const dm = path.match(/^\/dev-sessions\/([0-9a-f-]{36}|\d+)(?:\/(messages|stop))?$/);
    if (dm) {
      const key = dm[1];
      const s = /^\d+$/.test(key) ? deps.dev?.get(Number(key)) : deps.dev?.bySessionId(key);
      if (!dm[2] && method === 'GET') {
        if (s) return send(res, 200, devView(s, true, deps.dev));
        const messages = deps.claudeProjectsDir ? sessionMessages(deps.claudeProjectsDir, key) : null;
        if (!messages) throw new HttpError(404, 'no such session');
        return send(res, 200, { sessionId: key, external: true, messages });
      }
      if (!s || !deps.dev) throw new HttpError(404, 'no such session (only sessions started here can be continued)');
      try {
        if (dm[2] === 'messages' && method === 'POST') {
          const body = await readJson(req);
          return send(res, 200, devView(deps.dev.message(s.id, str(body.text, 'text'), devWhen(body.when)), true));
        }
        if (dm[2] === 'stop' && method === 'POST') return send(res, 200, devView(deps.dev.stop(s.id), true));
      } catch (err) {
        const status = (err as { status?: number }).status;
        if (status) throw new HttpError(status, (err as Error).message);
        throw err;
      }
    }
    if (path === '/voice-jobs' && method === 'POST') {
      if (!deps.voice) throw new HttpError(404, 'not configured');
      const body = await readJson(req, VOICE_MAX_BYTES + 10_000);
      return send(res, 201, await deps.voice.submit(str(body.text, 'text')));
    }
    const vm = path.match(/^\/voice-jobs\/([^/]+)$/);
    if (vm && method === 'GET') {
      if (!deps.voice) throw new HttpError(404, 'not configured');
      const wait = Number(url.searchParams.get('wait')) || 0;
      return send(res, 200, await deps.voice.status(decodeURIComponent(vm[1]), wait));
    }
    if (path === '/viewer-links' && method === 'POST') {
      const token = store.issueViewerToken(VIEWER_TTL_MS);
      return send(res, 200, { url: `${deps.viewerBase}?t=${token}` });
    }
    throw new HttpError(404, 'not found');
  }

  return http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) console.error('[runner]', err);
      if (!res.headersSent) send(res, status, { error: err instanceof Error ? err.message : String(err) });
    });
  });
}
