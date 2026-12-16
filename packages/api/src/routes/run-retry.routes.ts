import { Hono } from 'hono';
import { accessGuard, accessToken, verifyAccess, type AccessResult } from '../services/cf-access.js';
import { startRetry, type RetryDeps } from '../services/run-retry.js';

// Retrying a failed run re-runs an agent / Claude with the owner's tools, so like the board's
// actions it only takes requests that came through Cloudflare Access on brain.chia.so (Access
// JWT, same-origin Origin, JSON body). On the LAN the dashboard shows the button disabled.

export interface RetryRouteDeps extends RetryDeps {
  verify?: (token: string | null | undefined) => Promise<AccessResult>;
  origins?: string[];
}

export function retryRoutes(deps: RetryRouteDeps = {}) {
  const r = new Hono();
  const verify = deps.verify ?? verifyAccess;
  const guard = accessGuard({ verify, origins: deps.origins });

  /** Whether this browser may use the dashboard's actions (checked by the page, client side). */
  r.get('/actions/access', async (c) => {
    c.header('Cache-Control', 'no-store');
    const auth = await verify(accessToken(c.req.raw.headers));
    return c.json(auth.ok ? { enabled: true, email: auth.identity.email, reason: null } : { enabled: false, email: null, reason: auth.reason });
  });

  /** Re-run a failed run with the same inputs → `{ runId, taskId }` of the new run (still running). */
  r.post('/task-runs/:id/retry', async (c) => {
    const g = await guard(c);
    if (g instanceof Response) return g;
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id <= 0) return c.json({ error: 'bad run id' }, 400);
    const res = await startRetry(id, deps);
    console.log(`[retry] run #${id} by ${g.email ?? '?'}: ${res.ok ? `→ #${res.runId}` : res.error}`);
    if (!res.ok) return c.json({ error: res.error, runId: res.runId ?? null }, res.status);
    return c.json(res);
  });

  return r;
}

export const runRetry = retryRoutes();
