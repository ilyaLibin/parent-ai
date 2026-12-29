import { Hono } from 'hono';
import { israelDay } from '../services/reelbanana.service.js';
import { LIVE_DAYS, liveStats } from '../services/reelbanana.live.js';
import { addDays, isDay, lastFetchAt, refreshNow, siteReport, siteStats, updatedLine } from '../services/reelbanana.hits.js';

// reelbanana.com visit counts, read-only: the MCP tool site_stats and the bot's /site. The api is not public
// (LAN / containers only); the bot checks that /site comes from the owner's chat.
const reelbanana = new Hono();

reelbanana.get('/reelbanana/stats', async (c) => {
  const today = israelDay(Date.now());
  const until = c.req.query('until') || today;
  const since = c.req.query('since') || addDays(until, -13);
  if (!isDay(since) || !isDay(until)) return c.json({ error: 'since/until must be YYYY-MM-DD' }, 400);
  if (since > until) return c.json({ error: 'since is after until' }, 400);
  if (addDays(since, 400) < until) return c.json({ error: 'at most 400 days' }, 400);
  const r = await refreshNow();
  const stats = siteStats(since, until);
  return c.json({
    fresh: r.fresh,
    ...(r.error ? { fetchError: r.error } : {}),
    updatedAtIsrael: stats.updatedAt ? new Date(stats.updatedAt).toLocaleString('sv-SE', { timeZone: 'Asia/Jerusalem' }) : null,
    ...stats,
  });
});

/** /site: the last 7 days (today included), fetched fresh first (8 s; else from what is stored), with the update time. */
reelbanana.get('/reelbanana/site-report', async (c) => {
  const r = await refreshNow();
  const text = siteReport(israelDay(Date.now())) + '\n\n' + updatedLine(r.fresh, lastFetchAt());
  return c.json({ text, fresh: r.fresh, ...(r.error ? { fetchError: r.error } : {}) });
});

/** The dashboard's /site page (behind Cloudflare Access): live numbers for today, 7 or 30 days. */
reelbanana.get('/reelbanana/live', async (c) => {
  const days = Number(c.req.query('days'));
  if (!(LIVE_DAYS as readonly number[]).includes(days)) return c.json({ error: 'days must be 1, 7 or 30' }, 400);
  const r = await refreshNow();
  return c.json(liveStats(days, r.fresh));
});

export { reelbanana };
