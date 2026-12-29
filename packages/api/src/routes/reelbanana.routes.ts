import { Hono } from 'hono';
import { israelDay } from '../services/reelbanana.service.js';
import { addDays, hitsKey, isDay, siteReport, siteStats, syncHits } from '../services/reelbanana.hits.js';

// reelbanana.com visit counts, read-only: the MCP tool site_stats and the bot's /site. The api is not public
// (LAN / containers only); the bot checks that /site comes from the owner's chat.
const reelbanana = new Hono();

reelbanana.get('/reelbanana/stats', (c) => {
  const today = israelDay(Date.now());
  const until = c.req.query('until') || today;
  const since = c.req.query('since') || addDays(until, -13);
  if (!isDay(since) || !isDay(until)) return c.json({ error: 'since/until must be YYYY-MM-DD' }, 400);
  if (since > until) return c.json({ error: 'since is after until' }, 400);
  if (addDays(since, 400) < until) return c.json({ error: 'at most 400 days' }, 400);
  return c.json(siteStats(since, until));
});

/** The weekly report's text for the last 7 days (today included), after a fresh fetch when possible. */
reelbanana.get('/reelbanana/site-report', async (c) => {
  const key = await hitsKey();
  if (key) await syncHits(key);
  return c.json({ text: siteReport(israelDay(Date.now())) });
});

export { reelbanana };
