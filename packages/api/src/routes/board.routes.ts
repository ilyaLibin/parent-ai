import { Hono, type Context } from 'hono';
import { buildBoard, archiveSession, unarchiveSession, type BoardDeps } from '../services/board.service.js';
import {
  browserRunnerConfigured, getDevSession, messageDevSession, stopDevSession,
} from '../services/browser-runner.client.js';
import { accessToken, verifyAccess, type AccessResult } from '../services/cf-access.js';

// The dashboard's task board (/board). GETs are read-only and open like the rest of the dashboard.
// The actions (answer / approve / stop / archive) drive Claude Code with shell access on the Mac,
// so they only take requests that came through Cloudflare Access on brain.chia.so: a valid Access
// JWT (team keys, the brain app's audience), a same-origin Origin header and a JSON body. Requests
// straight on the LAN (brain.local, :3333, :3033) have no JWT and are refused.

export const BOARD_ORIGINS = (process.env.BOARD_ALLOWED_ORIGINS || 'https://brain.chia.so').split(',').map((s) => s.trim()).filter(Boolean);

/** What the owner's "Approve: merge & deploy" button sends. */
export const PRESETS: Record<string, string> = {
  'approve-merge-deploy':
    'Approved: merge to main, deploy (browser-runner detached only when no session is running, with a rollback point), then delete your worktree and branch.',
  continue: 'Continue where you left off and finish the task, then end with the usual short report.',
  yes: 'Yes, go ahead.',
};

const MAX_TEXT = 4000;

export interface BoardRouteDeps extends BoardDeps {
  verify?: (token: string | null | undefined) => Promise<AccessResult>;
  message?: typeof messageDevSession;
  stop?: typeof stopDevSession;
  origins?: string[];
}

export function boardRoutes(deps: BoardRouteDeps = {}) {
  const board = new Hono();
  const verify = deps.verify ?? verifyAccess;
  const origins = deps.origins ?? BOARD_ORIGINS;
  const configured = deps.runnerConfigured ?? browserRunnerConfigured;

  /** Refuses anything that didn't come through Access from the board page itself. */
  async function guard(c: Context): Promise<{ email: string | null } | Response> {
    const auth = await verify(accessToken(c.req.raw.headers));
    if (!auth.ok) return c.json({ error: `actions need Cloudflare Access (brain.chia.so): ${auth.reason}` }, 401);
    const origin = c.req.header('origin');
    if (!origin || !origins.includes(origin)) return c.json({ error: 'cross-origin request refused' }, 403);
    const site = c.req.header('sec-fetch-site');
    if (site && site !== 'same-origin') return c.json({ error: 'cross-site request refused' }, 403);
    if (!/^application\/json\b/i.test(c.req.header('content-type') ?? '')) return c.json({ error: 'JSON body required' }, 415);
    return { email: auth.identity.email };
  }

  async function body(c: Context): Promise<Record<string, unknown>> {
    try {
      const b = await c.req.json();
      return b && typeof b === 'object' ? (b as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }

  board.get('/board', async (c) => {
    c.header('Cache-Control', 'no-store');
    const [data, auth] = await Promise.all([buildBoard(deps), verify(accessToken(c.req.raw.headers))]);
    return c.json({
      ...data,
      actions: auth.ok
        ? { enabled: true, email: auth.identity.email, reason: null }
        : { enabled: false, email: null, reason: auth.reason },
    });
  });

  /** One session: the full last reply and recent activity (runner) or the transcript's last messages (local). */
  board.get('/board/sessions/:key', async (c) => {
    const key = c.req.param('key');
    if (!/^(\d{1,9}|[0-9a-f-]{36})$/.test(key)) return c.json({ error: 'bad session key' }, 400);
    if (!configured()) return c.json({ error: 'browser runner is not configured' }, 503);
    try {
      const s = await (deps.devSession ?? getDevSession)(key);
      if (!s) return c.json({ error: 'not found' }, 404);
      const { prompt, activity, messages, ...rest } = s as Record<string, unknown> & { activity?: unknown[]; messages?: unknown[] };
      return c.json({
        ...rest,
        prompt: typeof prompt === 'string' ? prompt.slice(0, 4000) : null,
        activity: Array.isArray(activity) ? activity.slice(-25).reverse() : [],
        messages: Array.isArray(messages) ? messages.slice(-12) : undefined,
      });
    } catch (err) {
      return c.json({ error: `runner: ${(err as Error).message}`.slice(0, 300) }, 502);
    }
  });

  // --- actions (Access only) ----------------------------------------------------------------

  /** Answer / instruct / resume: `{ text }` or `{ preset }`. Continues the same Claude session and worktree. */
  board.post('/board/sessions/:id/message', async (c) => {
    const g = await guard(c);
    if (g instanceof Response) return g;
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id <= 0) return c.json({ error: 'only sessions started by the runner can be answered' }, 400);
    const b = await body(c);
    const text = typeof b.preset === 'string' ? PRESETS[b.preset] : typeof b.text === 'string' ? b.text.trim() : '';
    if (!text) return c.json({ error: typeof b.preset === 'string' ? 'unknown preset' : 'text is required' }, 400);
    if (text.length > MAX_TEXT) return c.json({ error: `text is longer than ${MAX_TEXT} characters` }, 413);
    if (!configured()) return c.json({ error: 'browser runner is not configured' }, 503);
    const r = await (deps.message ?? messageDevSession)(id, text);
    console.log(`[board] message → session ${id} by ${g.email ?? '?'}: ${r.status}${typeof b.preset === 'string' ? ` (${b.preset})` : ''}`);
    if (r.status >= 300) return c.json({ error: String(r.body.error ?? `runner ${r.status}`) }, r.status === 404 || r.status === 409 ? r.status : 502);
    unarchiveSession(String(id));
    return c.json({ ok: true, session: r.body });
  });

  /** Stop (if working) and move to Done. */
  board.post('/board/sessions/:id/stop', async (c) => {
    const g = await guard(c);
    if (g instanceof Response) return g;
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id <= 0) return c.json({ error: 'only sessions started by the runner can be stopped' }, 400);
    if (!configured()) return c.json({ error: 'browser runner is not configured' }, 503);
    const r = await (deps.stop ?? stopDevSession)(id);
    console.log(`[board] stop → session ${id} by ${g.email ?? '?'}: ${r.status}`);
    if (r.status >= 300) return c.json({ error: String(r.body.error ?? `runner ${r.status}`) }, r.status === 404 ? 404 : 502);
    archiveSession(String(id), Number(r.body.updatedAt) || Date.now(), 'stopped by you', g.email);
    return c.json({ ok: true, session: r.body });
  });

  /** Move a card to Done by hand (`{ note? }`); new activity on the session brings it back. */
  board.post('/board/sessions/:key/archive', async (c) => {
    const g = await guard(c);
    if (g instanceof Response) return g;
    const key = c.req.param('key');
    if (!/^(\d{1,9}|[0-9a-f-]{36})$/.test(key)) return c.json({ error: 'bad session key' }, 400);
    const b = await body(c);
    const note = typeof b.note === 'string' && b.note.trim() ? b.note.trim().slice(0, 200) : null;
    archiveSession(key, Date.now(), note, g.email);
    console.log(`[board] archive ${key} by ${g.email ?? '?'}`);
    return c.json({ ok: true });
  });

  board.post('/board/sessions/:key/unarchive', async (c) => {
    const g = await guard(c);
    if (g instanceof Response) return g;
    const key = c.req.param('key');
    if (!/^(\d{1,9}|[0-9a-f-]{36})$/.test(key)) return c.json({ error: 'bad session key' }, 400);
    unarchiveSession(key);
    return c.json({ ok: true });
  });

  return board;
}

export const board = boardRoutes();
