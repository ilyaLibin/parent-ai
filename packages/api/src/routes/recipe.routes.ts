import { Hono, type Context } from 'hono';
import { createReadStream, existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { listPendingImports, getRecipe, searchRecipes, listRecipeTags, deleteRecipe, listRecipesForFeed, createChecklistItem, deleteChecklistItems } from '@parent-ai/shared';
import { parseRange, seededShuffle, feedItems, buildCookMessages, MAX_CHECKLIST_BUTTONS } from '../services/recipe.feed.js';
import { sendTelegramPlain, sendTelegramWithKeyboard } from '../services/telegram.service.js';
import { importRecipe, recipeDir, RecipeImportError } from '../services/recipe.service.js';
import {
  fetcherSessions, fetcherPutSession, fetcherDeleteSession, fetcherIgCredentials, fetcherIgLogin, fetcherIgCode, fetcherIgScreenshot,
} from '../services/fetcher.client.js';
import { autoRelogin } from '../services/instagram.relogin.js';
import { trackPending, withReadiness } from '../services/recipe.pending.js';

const recipes = new Hono();

const SITES = new Set(['instagram', 'facebook']);
const MAX_COOKIES_BYTES = 100 * 1024;
const IMAGE_RE = /^[a-z0-9-]+\.jpg$/;

recipes.post('/recipes/import', async (c) => {
  const body = await c.req.json<{ url?: unknown; force?: unknown; chatId?: unknown }>().catch(() => ({} as Record<string, unknown>));
  if (typeof body.url !== 'string' || !body.url.trim()) return c.json({ error: 'bad_request' }, 400);
  const url = body.url;
  const force = body.force === true;
  const chatId = typeof body.chatId === 'number' && Number.isSafeInteger(body.chatId) ? body.chatId : null;
  const startedAt = Date.now();
  try {
    const result = await importRecipe(url, { force });
    trackPending({ url, force, chatId, startedAt });
    return c.json(result);
  } catch (err) {
    if (err instanceof RecipeImportError) {
      let error: string = err.code;
      if (err.code === 'login_required' && err.site === 'instagram' && (await autoRelogin(fetcherIgLogin))) {
        error = 'relogin_started';
      }
      const pending = trackPending({ url, force, chatId, error, site: err.site, startedAt });
      const status = err.code === 'fetcher_down' ? 503 : 422;
      return c.json({ error, ...(err.site ? { site: err.site } : {}), ...(pending ? { pending: true } : {}) }, status);
    }
    trackPending({ url, force, chatId, error: 'unexpected', startedAt }); // keep a waiting reel, no retry loop
    throw err;
  }
});

// Reels waiting for a renewed login (see services/recipe.pending.ts). ?ready=1 → only those
// whose site's cookies were saved after their last try. The bot retries those.
recipes.get('/recipes/pending', async (c) => {
  let sessions: unknown = null;
  try {
    const res = await fetcherSessions();
    if (res.status === 200) sessions = res.data;
  } catch {
    // fetcher down: nothing is ready
  }
  const rows = withReadiness(listPendingImports(), sessions);
  return c.json({ pending: c.req.query('ready') === '1' ? rows.filter((r) => r.ready) : rows });
});

recipes.get('/recipes', (c) => {
  const tags = c.req.queries('tag') ?? [];
  const limit = c.req.query('limit') ? Number(c.req.query('limit')) : undefined;
  return c.json({ recipes: searchRecipes({ query: c.req.query('q'), tags, limit }) });
});

recipes.get('/recipes/tags', (c) => c.json({ tags: listRecipeTags() }));

// Swipe feed: every matching recipe, shuffled by a per-session seed so the order is
// stable while scrolling and fresh each time the feed opens.
recipes.get('/recipes/feed', (c) => {
  const tags = c.req.queries('tag') ?? [];
  const seed = c.req.query('seed') || randomUUID();
  return c.json({ recipes: feedItems(seededShuffle(listRecipesForFeed({ tags }), seed)) });
});

// Session management for the Settings page — passed straight through to the fetcher,
// which alone stores the cookies. Never logged or kept here.
recipes.get('/recipes/sessions', async (c) => {
  try {
    const { status, data } = await fetcherSessions();
    return c.json(data as object, status as 200);
  } catch {
    return c.json({ error: 'fetcher_down' }, 503);
  }
});

// Instagram login with username + password; the code step is answered by the user
// (Settings or the bot). Registered before the generic /:site routes.
async function passThrough(c: Context, run: () => Promise<{ status: number; data: unknown }>) {
  try {
    const { status, data } = await run();
    return c.json(data as object, status as 200);
  } catch {
    return c.json({ error: 'fetcher_down' }, 503);
  }
}

recipes.put('/recipes/sessions/instagram/credentials', async (c) => {
  const body = await c.req.json<{ username?: unknown; password?: unknown }>().catch(() => ({} as Record<string, unknown>));
  return passThrough(c, () => fetcherIgCredentials(body.username, body.password));
});

recipes.post('/recipes/sessions/instagram/login', (c) => passThrough(c, () => fetcherIgLogin(false)));

recipes.post('/recipes/sessions/instagram/login/code', async (c) => {
  const body = await c.req.json<{ code?: unknown }>().catch(() => ({} as Record<string, unknown>));
  return passThrough(c, () => fetcherIgCode(body.code));
});

recipes.get('/recipes/sessions/instagram/login/screenshot', async (c) => {
  try {
    const res = await fetcherIgScreenshot();
    if (!res.ok) return c.json({ error: 'not_found' }, 404);
    return new Response(await res.arrayBuffer(), { headers: { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' } });
  } catch {
    return c.json({ error: 'fetcher_down' }, 503);
  }
});

recipes.put('/recipes/sessions/:site', async (c) => {
  const site = c.req.param('site');
  if (!SITES.has(site)) return c.json({ error: 'bad_request' }, 400);
  const raw = await c.req.text();
  if (raw.length > MAX_COOKIES_BYTES * 2) return c.json({ error: 'File is too large for a cookies.txt.' }, 400);
  let cookies: unknown;
  try {
    cookies = (JSON.parse(raw) as { cookies?: unknown }).cookies;
  } catch {
    return c.json({ error: 'bad_request' }, 400);
  }
  if (typeof cookies !== 'string') return c.json({ error: 'Paste the cookies.txt contents.' }, 400);
  try {
    const { status, data } = await fetcherPutSession(site, cookies);
    return c.json(data as object, status as 200);
  } catch {
    return c.json({ error: 'fetcher_down' }, 503);
  }
});

recipes.delete('/recipes/sessions/:site', async (c) => {
  const site = c.req.param('site');
  if (!SITES.has(site)) return c.json({ error: 'bad_request' }, 400);
  try {
    const { status, data } = await fetcherDeleteSession(site);
    return c.json(data as object, status as 200);
  } catch {
    return c.json({ error: 'fetcher_down' }, 503);
  }
});

recipes.get('/recipes/:id', (c) => {
  const recipe = getRecipe(Number(c.req.param('id')));
  return recipe ? c.json(recipe) : c.json({ error: 'Not found' }, 404);
});

recipes.get('/recipes/:id/thumbnails/:file', (c) => {
  const id = Number(c.req.param('id'));
  const file = c.req.param('file');
  if (!Number.isInteger(id) || !IMAGE_RE.test(file)) return c.json({ error: 'bad_request' }, 400);
  const path = join(recipeDir(id), file);
  if (!existsSync(path)) return c.json({ error: 'Not found' }, 404);
  return c.body(readFileSync(path), 200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=86400' });
});

function recipeId(raw: string): number | null {
  return /^\d+$/.test(raw) ? Number(raw) : null;
}

recipes.get('/recipes/:id/video', (c) => {
  const id = recipeId(c.req.param('id'));
  if (id === null) return c.json({ error: 'bad_request' }, 400);
  const path = join(recipeDir(id), 'video.mp4');
  if (!existsSync(path)) return c.json({ error: 'Not found' }, 404);
  const size = statSync(path).size;
  const range = parseRange(c.req.header('range'), size);
  const common = { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=86400' };
  if (range === 'invalid') {
    return c.body(null, 416, { ...common, 'Content-Range': `bytes */${size}` });
  }
  if (range === 'none') {
    const stream = Readable.toWeb(createReadStream(path)) as ReadableStream;
    return c.body(stream, 200, { ...common, 'Content-Length': String(size) });
  }
  const stream = Readable.toWeb(createReadStream(path, { start: range.start, end: range.end })) as ReadableStream;
  return c.body(stream, 206, {
    ...common,
    'Content-Range': `bytes ${range.start}-${range.end}/${size}`,
    'Content-Length': String(range.end - range.start + 1),
  });
});

// "I'll make this": ingredients as a tappable checklist, then the steps, to the user's chat.
recipes.post('/recipes/:id/cook', async (c) => {
  const id = recipeId(c.req.param('id'));
  if (id === null) return c.json({ error: 'bad_request' }, 400);
  const recipe = getRecipe(id);
  if (!recipe) return c.json({ error: 'Not found' }, 404);
  const ids = recipe.ingredients.slice(0, MAX_CHECKLIST_BUTTONS).map((ing) =>
    createChecklistItem({ label: ing.text, entity_type: 'recipe', entity_id: String(recipe.id) }).id);
  const { checklist, steps } = buildCookMessages(recipe, ids);
  try {
    await sendTelegramWithKeyboard(checklist.text, checklist.keyboard);
  } catch (err) {
    deleteChecklistItems(ids); // nothing reached the chat — don't leave orphan rows
    console.error('[recipes] cook: checklist send failed:', err instanceof Error ? err.message : err);
    return c.json({ error: 'telegram_failed' }, 502);
  }
  // The checklist is in the chat; a failed steps message shouldn't invite a retry that
  // would send a second checklist.
  try {
    for (const message of steps) await sendTelegramPlain(message);
  } catch (err) {
    console.error('[recipes] cook: steps send failed:', err instanceof Error ? err.message : err);
    return c.json({ ok: true, partial: true });
  }
  return c.json({ ok: true });
});

recipes.delete('/recipes/:id', (c) => {
  const id = Number(c.req.param('id'));
  if (!deleteRecipe(id)) return c.json({ error: 'Not found' }, 404);
  rmSync(recipeDir(id), { recursive: true, force: true });
  return c.json({ ok: true });
});

export { recipes };
