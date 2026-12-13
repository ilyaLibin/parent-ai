import { Hono } from 'hono';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  listCollections, getCollection, createCollection, updateCollection, deleteCollection, findCollectionByName,
  listItems, getItem, createItem, updateItem, deleteItem, setVote, getItemMedia, exportCollection,
  ITEM_STATUSES, type ItemInput, type Item,
} from '@parent-ai/shared';
import { ingestReel, sourceDir, CollectError } from '../services/collect.service.js';
import { collectionFeed } from '../services/collect.feed.js';
import { RecipeImportError, fetcherIgLogin } from '../services/fetcher.client.js';
import { autoRelogin } from '../services/instagram.relogin.js';

// Collections (see shared/src/collections.ts): reels → items, plus a plain CRUD/vote API for
// mini apps and for Claude to build on. Media: GET /collection-media/:id.

export const collections = new Hono();

const id = (raw: string): number | null => (/^\d+$/.test(raw) ? Number(raw) : null);
const body = async (c: { req: { json: <T>() => Promise<T> } }) =>
  c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));

/** Media URLs next to each item, so a client needs nothing else to show it. */
function withUrls(it: Item) {
  return {
    ...it,
    media: it.media.map((m) => ({ ...m, path: `/collection-media/${m.id}` })),
    coverPath: it.coverMediaId ? `/collection-media/${it.coverMediaId}` : null,
  };
}

function itemInput(b: Record<string, unknown>): Partial<ItemInput> {
  const out: Partial<ItemInput> = {};
  for (const k of ['type', 'title', 'summary', 'region', 'address', 'mapsUrl', 'url'] as const) {
    if (typeof b[k] === 'string' || b[k] === null) (out as Record<string, unknown>)[k] = b[k];
  }
  for (const k of ['lat', 'lon', 'coverMediaId'] as const) {
    if (typeof b[k] === 'number' || b[k] === null) (out as Record<string, unknown>)[k] = b[k];
  }
  if (typeof b.status === 'string' && (ITEM_STATUSES as readonly string[]).includes(b.status)) out.status = b.status as ItemInput['status'];
  if (Array.isArray(b.tags)) out.tags = b.tags.filter((t): t is string => typeof t === 'string');
  if (b.details && typeof b.details === 'object' && !Array.isArray(b.details)) out.details = b.details as Record<string, unknown>;
  return out;
}

// --- ingest ------------------------------------------------------------------

collections.post('/collect', async (c) => {
  const b = await body(c);
  if (typeof b.url !== 'string' || !b.url.trim()) return c.json({ error: 'bad_request' }, 400);
  const hint = typeof b.hint === 'string' ? b.hint.slice(0, 300) : null;
  try {
    const r = await ingestReel(b.url, { hint, force: b.force === true });
    if (r.route === 'collection') return c.json({ ...r, added: r.added.map(withUrls), merged: r.merged.map(withUrls) });
    if (r.route === 'duplicate') return c.json({ ...r, items: r.items.map(withUrls) });
    return c.json(r);
  } catch (err) {
    if (err instanceof CollectError) return c.json({ error: err.code }, err.code === 'analyzer_unavailable' ? 503 : 422);
    if (err instanceof RecipeImportError) {
      let error: string = err.code;
      if (err.code === 'login_required' && err.site === 'instagram' && (await autoRelogin(fetcherIgLogin))) error = 'relogin_started';
      return c.json({ error, ...(err.site ? { site: err.site } : {}) }, err.code === 'fetcher_down' ? 503 : 422);
    }
    throw err;
  }
});

// --- collections -------------------------------------------------------------

collections.get('/collections', (c) => c.json({ collections: listCollections() }));

collections.post('/collections', async (c) => {
  const b = await body(c);
  if (typeof b.name !== 'string' || !b.name.trim()) return c.json({ error: 'name is required' }, 400);
  if (findCollectionByName(b.name)) return c.json({ error: 'exists' }, 409);
  return c.json(createCollection({
    name: b.name, kind: typeof b.kind === 'string' ? b.kind : undefined,
    description: typeof b.description === 'string' ? b.description : null,
    meta: b.meta && typeof b.meta === 'object' ? (b.meta as Record<string, unknown>) : undefined,
  }), 201);
});

/**
 * Swipe feed of items for the Mini App (dashboard /ideas): ?kind=kids (all collections of
 * that kind), or ?c=<id>; without either, everything. Rejected items are left out.
 */
collections.get('/collections/feed', (c) => {
  const cid = c.req.query('c');
  return c.json(collectionFeed({
    kind: c.req.query('kind') || undefined,
    collectionId: cid && /^\d+$/.test(cid) ? Number(cid) : undefined,
    seed: c.req.query('seed') || 'feed',
  }));
});

collections.get('/collections/:id', (c) => {
  const cid = id(c.req.param('id'));
  const coll = cid === null ? null : getCollection(cid);
  if (!coll) return c.json({ error: 'Not found' }, 404);
  const items = listItems(coll.id, {
    type: c.req.query('type'), status: c.req.query('status'), tag: c.req.query('tag'), query: c.req.query('q'),
  });
  return c.json({ collection: coll, items: items.map(withUrls) });
});

collections.put('/collections/:id', async (c) => {
  const cid = id(c.req.param('id'));
  const b = await body(c);
  const out = cid === null ? null : updateCollection(cid, {
    name: typeof b.name === 'string' ? b.name : undefined,
    kind: typeof b.kind === 'string' ? b.kind : undefined,
    description: typeof b.description === 'string' || b.description === null ? (b.description as string | null) : undefined,
    meta: b.meta && typeof b.meta === 'object' ? (b.meta as Record<string, unknown>) : undefined,
  });
  return out ? c.json(out) : c.json({ error: 'Not found' }, 404);
});

collections.delete('/collections/:id', (c) => {
  const cid = id(c.req.param('id'));
  return cid !== null && deleteCollection(cid) ? c.json({ ok: true }) : c.json({ error: 'Not found' }, 404);
});

/** Everything (items with votes and media paths, and the source reels) in one response. */
collections.get('/collections/:id/export', (c) => {
  const cid = id(c.req.param('id'));
  const dump = cid === null ? null : exportCollection(cid);
  if (!dump) return c.json({ error: 'Not found' }, 404);
  return c.json({ ...dump, items: dump.items.map(withUrls) });
});

/** Items with coordinates as GeoJSON points, for maps. */
collections.get('/collections/:id/geojson', (c) => {
  const cid = id(c.req.param('id'));
  if (cid === null || !getCollection(cid)) return c.json({ error: 'Not found' }, 404);
  const features = listItems(cid, { type: c.req.query('type'), status: c.req.query('status') })
    .filter((i) => i.lat !== null && i.lon !== null)
    .map((i) => ({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [i.lon, i.lat] },
      properties: {
        id: i.id, type: i.type, title: i.title, summary: i.summary, status: i.status, tags: i.tags, region: i.region,
        score: i.score, mapsUrl: i.mapsUrl, cover: i.coverMediaId ? `/collection-media/${i.coverMediaId}` : null,
      },
    }));
  return c.json({ type: 'FeatureCollection', features });
});

// --- items -------------------------------------------------------------------

collections.post('/collections/:id/items', async (c) => {
  const cid = id(c.req.param('id'));
  if (cid === null || !getCollection(cid)) return c.json({ error: 'Not found' }, 404);
  const input = itemInput(await body(c));
  if (!input.title?.trim()) return c.json({ error: 'title is required' }, 400);
  return c.json(withUrls(createItem(cid, input as ItemInput)), 201);
});

collections.get('/collection-items/:id', (c) => {
  const iid = id(c.req.param('id'));
  const it = iid === null ? null : getItem(iid);
  return it ? c.json(withUrls(it)) : c.json({ error: 'Not found' }, 404);
});

collections.put('/collection-items/:id', async (c) => {
  const iid = id(c.req.param('id'));
  const b = await body(c);
  const patch: Partial<ItemInput> & { collectionId?: number } = itemInput(b);
  if (typeof b.collectionId === 'number') {
    if (!getCollection(b.collectionId)) return c.json({ error: 'no such collection' }, 400);
    patch.collectionId = b.collectionId;
  }
  const out = iid === null ? null : updateItem(iid, patch);
  return out ? c.json(withUrls(out)) : c.json({ error: 'Not found' }, 404);
});

collections.delete('/collection-items/:id', (c) => {
  const iid = id(c.req.param('id'));
  return iid !== null && deleteItem(iid) ? c.json({ ok: true }) : c.json({ error: 'Not found' }, 404);
});

/** body: { voter, value: 1 | -1 | 0, comment? } — one vote per person per item. */
collections.put('/collection-items/:id/votes', async (c) => {
  const iid = id(c.req.param('id'));
  const b = await body(c);
  if (typeof b.voter !== 'string' || !b.voter.trim() || b.voter.length > 60) return c.json({ error: 'voter is required' }, 400);
  if (typeof b.value !== 'number' || ![1, -1, 0].includes(b.value)) return c.json({ error: 'value must be 1, -1 or 0' }, 400);
  const comment = typeof b.comment === 'string' && b.comment.trim() ? b.comment.trim().slice(0, 500) : null;
  const out = iid === null ? null : setVote(iid, b.voter, b.value, comment);
  return out ? c.json(withUrls(out)) : c.json({ error: 'Not found' }, 404);
});

collections.get('/collection-media/:id', (c) => {
  const mid = id(c.req.param('id'));
  const m = mid === null ? null : getItemMedia(mid);
  if (!m || m.sourceId === null || !/^[a-z0-9-]+\.jpg$/.test(m.file)) return c.json({ error: 'Not found' }, 404);
  const path = join(sourceDir(m.sourceId), m.file);
  if (!existsSync(path)) return c.json({ error: 'Not found' }, 404);
  return c.body(readFileSync(path), 200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=86400' });
});
