import { Hono } from 'hono';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { getRecipe, searchRecipes, listRecipeTags, deleteRecipe } from '@parent-ai/shared';
import { importRecipe, recipeDir, RecipeImportError } from '../services/recipe.service.js';
import { fetcherSessions, fetcherPutSession, fetcherDeleteSession } from '../services/fetcher.client.js';

const recipes = new Hono();

const SITES = new Set(['instagram', 'facebook']);
const MAX_COOKIES_BYTES = 100 * 1024;
const IMAGE_RE = /^[a-z0-9-]+\.jpg$/;

recipes.post('/recipes/import', async (c) => {
  const body = await c.req.json<{ url?: unknown; force?: unknown }>().catch(() => ({} as { url?: unknown; force?: unknown }));
  if (typeof body.url !== 'string' || !body.url.trim()) return c.json({ error: 'bad_request' }, 400);
  try {
    return c.json(await importRecipe(body.url, { force: body.force === true }));
  } catch (err) {
    if (err instanceof RecipeImportError) {
      return c.json({ error: err.code, ...(err.site ? { site: err.site } : {}) }, err.code === 'fetcher_down' ? 503 : 422);
    }
    throw err;
  }
});

recipes.get('/recipes', (c) => {
  const tags = c.req.queries('tag') ?? [];
  const limit = c.req.query('limit') ? Number(c.req.query('limit')) : undefined;
  return c.json({ recipes: searchRecipes({ query: c.req.query('q'), tags, limit }) });
});

recipes.get('/recipes/tags', (c) => c.json({ tags: listRecipeTags() }));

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

recipes.delete('/recipes/:id', (c) => {
  const id = Number(c.req.param('id'));
  if (!deleteRecipe(id)) return c.json({ error: 'Not found' }, 404);
  rmSync(recipeDir(id), { recursive: true, force: true });
  return c.json({ ok: true });
});

export { recipes };
