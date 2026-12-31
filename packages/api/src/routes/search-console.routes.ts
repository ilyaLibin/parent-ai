import { Hono } from 'hono';
import { gscAuthUrl, gscStatus, MAX_URLS, PagesInputError, realDeps, searchConsole, WHATS, type What } from '../services/search-console.service.js';

// Google Search Console for sc-domain:reelbanana.com, read-only (scope webmasters.readonly): the MCP tool
// search_console. The api is not public (LAN / containers only). The property is fixed in the service.
const searchConsoleRoutes = new Hono();

searchConsoleRoutes.get('/search-console/status', (c) => c.json(gscStatus()));

/** The consent link (only the webmasters.readonly scope); /connect sends the browser straight there. */
searchConsoleRoutes.get('/search-console/auth-url', (c) => {
  try {
    return c.json({ url: gscAuthUrl(c.req.query('login_hint')) });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : 'Failed to generate auth URL' }, 400);
  }
});
searchConsoleRoutes.get('/search-console/connect', (c) => {
  try {
    return c.redirect(gscAuthUrl(c.req.query('login_hint')));
  } catch (err) {
    return c.text(err instanceof Error ? err.message : 'Failed to generate auth URL', 400);
  }
});

/** performance | sitemaps (GET), pages (GET = the two sitemaps, POST { urls } = a list of ≤200 of our addresses). */
searchConsoleRoutes.on(['GET', 'POST'], '/search-console/:what', async (c) => {
  const what = c.req.param('what') as What;
  if (!WHATS.includes(what)) return c.json({ error: `what must be one of ${WHATS.join(', ')}` }, 400);
  let urls: unknown[] | undefined;
  if (c.req.method === 'POST') {
    const body = (await c.req.json().catch(() => null)) as { urls?: unknown } | null;
    if (body?.urls !== undefined) {
      if (what !== 'pages') return c.json({ error: 'urls only go with pages' }, 400);
      if (!Array.isArray(body.urls)) return c.json({ error: 'urls must be a list' }, 400);
      if (body.urls.length > MAX_URLS) return c.json({ error: `At most ${MAX_URLS} addresses in a call, got ${body.urls.length}.` }, 400);
      urls = body.urls;
    }
  }
  try {
    return c.json(await searchConsole(what, realDeps(), urls));
  } catch (err) {
    if (err instanceof PagesInputError) return c.json({ error: err.message }, 400);
    throw err;
  }
});

export { searchConsoleRoutes };
