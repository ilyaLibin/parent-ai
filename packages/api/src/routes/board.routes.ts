import { Hono } from 'hono';
import { buildBoard, type BoardDeps } from '../services/board.service.js';
import { browserRunnerConfigured, getDevSession } from '../services/browser-runner.client.js';

// Read-only data for the dashboard's task board (/board). Nothing here changes anything.

export function boardRoutes(deps: BoardDeps & { devSession?: typeof getDevSession } = {}) {
  const board = new Hono();

  board.get('/board', async (c) => {
    c.header('Cache-Control', 'no-store');
    return c.json(await buildBoard(deps));
  });

  /** One session: the full last reply and recent activity (runner) or the transcript's last messages (local). */
  board.get('/board/sessions/:key', async (c) => {
    const key = c.req.param('key');
    if (!/^(\d{1,9}|[0-9a-f-]{36})$/.test(key)) return c.json({ error: 'bad session key' }, 400);
    if (!(deps.runnerConfigured ?? browserRunnerConfigured)()) return c.json({ error: 'browser runner is not configured' }, 503);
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

  return board;
}

export const board = boardRoutes();
