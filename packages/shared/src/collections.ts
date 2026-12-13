import { db } from './db.js';
import { buildFtsQuery } from './recipes.js';

// Collections: open-ended lists built from reels — places for a trip, things to do with
// the kids, gear, restaurants, DIY. Fixed columns for what every consumer needs (title,
// type, place, status, votes); everything else goes in `details` (free JSON) so new kinds
// of lists need no schema change. Foreign keys are not enforced in this DB, so deletes
// clean up child rows explicitly.

export const ITEM_STATUSES = ['idea', 'shortlist', 'planned', 'done', 'rejected'] as const;
export type ItemStatus = (typeof ITEM_STATUSES)[number];

export interface Collection {
  id: number;
  name: string;
  kind: string;
  description: string | null;
  meta: Record<string, unknown>;
  itemCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface CollectionSource {
  id: number;
  url: string;
  site: string;
  sourceId: string | null;
  author: string | null;
  caption: string | null;
  transcript: string | null;
  durationSec: number | null;
  hint: string | null;
  note: string | null;
  /** Frame files kept in <data>/collections/sources/<id>/, with their time in the reel. */
  frames: { file: string; tSec: number | null }[];
  createdAt: number;
}

export interface ItemMedia {
  id: number;
  sourceId: number | null;
  file: string;
  tSec: number | null;
  caption: string | null;
}

export interface Vote {
  voter: string;
  value: number;
  comment: string | null;
  updatedAt: number;
}

export interface ItemInput {
  type?: string;
  title: string;
  summary?: string | null;
  status?: ItemStatus;
  tags?: string[];
  details?: Record<string, unknown>;
  region?: string | null;
  address?: string | null;
  lat?: number | null;
  lon?: number | null;
  mapsUrl?: string | null;
  url?: string | null;
  /** collection_item_media id of the cover; defaults to the first image. */
  coverMediaId?: number | null;
}

export interface Item {
  id: number;
  collectionId: number;
  type: string;
  title: string;
  summary: string | null;
  status: ItemStatus;
  tags: string[];
  details: Record<string, unknown>;
  region: string | null;
  address: string | null;
  lat: number | null;
  lon: number | null;
  mapsUrl: string | null;
  url: string | null;
  coverMediaId: number | null;
  sources: { id: number; url: string; note: string | null }[];
  media: ItemMedia[];
  votes: Vote[];
  score: number;
  createdAt: number;
  updatedAt: number;
}

interface CollectionRow {
  id: number; name: string; kind: string; description: string | null; meta_json: string;
  created_at: number; updated_at: number; item_count?: number;
}
interface ItemRow {
  id: number; collection_id: number; type: string; title: string; summary: string | null; status: ItemStatus;
  tags_json: string; details_json: string; region: string | null; address: string | null;
  lat: number | null; lon: number | null; maps_url: string | null; url: string | null; cover_media_id: number | null;
  created_at: number; updated_at: number;
}
interface SourceRow {
  id: number; url: string; site: string; source_id: string | null; author: string | null; caption: string | null;
  transcript: string | null; duration_sec: number | null; hint: string | null; note: string | null;
  frames_json: string; created_at: number;
}

const parse = <T>(s: string, fallback: T): T => {
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
};

function toCollection(r: CollectionRow): Collection {
  return {
    id: r.id, name: r.name, kind: r.kind, description: r.description, meta: parse(r.meta_json, {}),
    itemCount: r.item_count ?? 0, createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

function toSource(r: SourceRow): CollectionSource {
  return {
    id: r.id, url: r.url, site: r.site, sourceId: r.source_id, author: r.author, caption: r.caption,
    transcript: r.transcript, durationSec: r.duration_sec, hint: r.hint, note: r.note,
    frames: parse(r.frames_json, []), createdAt: r.created_at,
  };
}

function toItem(r: ItemRow): Item {
  const sources = db.prepare(`
    SELECT s.id, s.url, x.note FROM collection_item_sources x JOIN collection_sources s ON s.id = x.source_id
    WHERE x.item_id = ? ORDER BY s.id
  `).all(r.id) as { id: number; url: string; note: string | null }[];
  const media = (db.prepare('SELECT id, source_id, file, t_sec, caption FROM collection_item_media WHERE item_id = ? ORDER BY id')
    .all(r.id) as { id: number; source_id: number | null; file: string; t_sec: number | null; caption: string | null }[])
    .map((m) => ({ id: m.id, sourceId: m.source_id, file: m.file, tSec: m.t_sec, caption: m.caption }));
  const votes = (db.prepare('SELECT voter, value, comment, updated_at FROM collection_votes WHERE item_id = ? ORDER BY updated_at')
    .all(r.id) as { voter: string; value: number; comment: string | null; updated_at: number }[])
    .map((v) => ({ voter: v.voter, value: v.value, comment: v.comment, updatedAt: v.updated_at }));
  return {
    id: r.id, collectionId: r.collection_id, type: r.type, title: r.title, summary: r.summary, status: r.status,
    tags: parse(r.tags_json, []), details: parse(r.details_json, {}), region: r.region, address: r.address,
    lat: r.lat, lon: r.lon, mapsUrl: r.maps_url, url: r.url,
    coverMediaId: r.cover_media_id ?? media[0]?.id ?? null,
    sources, media, votes, score: votes.reduce((a, v) => a + v.value, 0),
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

// --- collections -------------------------------------------------------------

export function listCollections(): Collection[] {
  return (db.prepare(`
    SELECT c.*, (SELECT COUNT(*) FROM collection_items i WHERE i.collection_id = c.id) AS item_count
    FROM collections c ORDER BY c.updated_at DESC
  `).all() as CollectionRow[]).map(toCollection);
}

export function getCollection(id: number): Collection | null {
  const r = db.prepare(`
    SELECT c.*, (SELECT COUNT(*) FROM collection_items i WHERE i.collection_id = c.id) AS item_count
    FROM collections c WHERE c.id = ?
  `).get(id) as CollectionRow | undefined;
  return r ? toCollection(r) : null;
}

export function findCollectionByName(name: string): Collection | null {
  const r = db.prepare('SELECT id FROM collections WHERE name = ? COLLATE NOCASE').get(name.trim()) as { id: number } | undefined;
  return r ? getCollection(r.id) : null;
}

export function createCollection(c: { name: string; kind?: string; description?: string | null; meta?: Record<string, unknown> }): Collection {
  const now = Date.now();
  const r = db.prepare(`INSERT INTO collections (name, kind, description, meta_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(c.name.trim(), c.kind?.trim() || 'other', c.description ?? null, JSON.stringify(c.meta ?? {}), now, now);
  return getCollection(Number(r.lastInsertRowid))!;
}

export function updateCollection(id: number, patch: { name?: string; kind?: string; description?: string | null; meta?: Record<string, unknown> }): Collection | null {
  const cur = getCollection(id);
  if (!cur) return null;
  db.prepare('UPDATE collections SET name = ?, kind = ?, description = ?, meta_json = ?, updated_at = ? WHERE id = ?').run(
    patch.name?.trim() || cur.name, patch.kind?.trim() || cur.kind,
    patch.description !== undefined ? patch.description : cur.description,
    JSON.stringify(patch.meta ?? cur.meta), Date.now(), id,
  );
  return getCollection(id);
}

function touchCollection(id: number): void {
  db.prepare('UPDATE collections SET updated_at = ? WHERE id = ?').run(Date.now(), id);
}

export const deleteCollection = (id: number): boolean => db.transaction(() => {
  const ids = (db.prepare('SELECT id FROM collection_items WHERE collection_id = ?').all(id) as { id: number }[]).map((r) => r.id);
  for (const itemId of ids) deleteItemRows(itemId);
  return db.prepare('DELETE FROM collections WHERE id = ?').run(id).changes > 0;
})();

// --- sources -----------------------------------------------------------------

export function findSource(by: { url?: string; site?: string; sourceId?: string | null }): CollectionSource | null {
  let r: SourceRow | undefined;
  if (by.url) r = db.prepare('SELECT * FROM collection_sources WHERE url = ?').get(by.url) as SourceRow | undefined;
  if (!r && by.site && by.sourceId) {
    r = db.prepare('SELECT * FROM collection_sources WHERE site = ? AND source_id = ?').get(by.site, by.sourceId) as SourceRow | undefined;
  }
  return r ? toSource(r) : null;
}

export function getSource(id: number): CollectionSource | null {
  const r = db.prepare('SELECT * FROM collection_sources WHERE id = ?').get(id) as SourceRow | undefined;
  return r ? toSource(r) : null;
}

export type SourceInput = Omit<CollectionSource, 'id' | 'createdAt'>;

/** Insert, or overwrite the row with the same url / (site, source_id) — a re-analysis. */
export function upsertSource(s: SourceInput): CollectionSource {
  const existing = findSource({ url: s.url, site: s.site, sourceId: s.sourceId });
  const params = [s.url, s.site, s.sourceId, s.author, s.caption, s.transcript, s.durationSec, s.hint, s.note, JSON.stringify(s.frames)];
  if (existing) {
    db.prepare(`UPDATE collection_sources SET url = ?, site = ?, source_id = ?, author = ?, caption = ?, transcript = ?,
      duration_sec = ?, hint = ?, note = ?, frames_json = ? WHERE id = ?`).run(...params, existing.id);
    return getSource(existing.id)!;
  }
  const r = db.prepare(`INSERT INTO collection_sources (url, site, source_id, author, caption, transcript, duration_sec, hint, note, frames_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(...params, Date.now());
  return getSource(Number(r.lastInsertRowid))!;
}

/** Items that came from a source, with their collection. */
export function itemsForSource(sourceId: number): Item[] {
  return (db.prepare(`
    SELECT i.* FROM collection_items i JOIN collection_item_sources x ON x.item_id = i.id
    WHERE x.source_id = ? ORDER BY i.id
  `).all(sourceId) as ItemRow[]).map(toItem);
}

// --- items -------------------------------------------------------------------

function writeSearch(id: number): void {
  const r = db.prepare('SELECT * FROM collection_items WHERE id = ?').get(id) as ItemRow | undefined;
  db.prepare('DELETE FROM collection_items_fts WHERE rowid = ?').run(id);
  if (!r) return;
  const details = Object.values(parse<Record<string, unknown>>(r.details_json, {}))
    .map((v) => (typeof v === 'string' ? v : Array.isArray(v) ? v.filter((x) => typeof x === 'string').join(' ') : ''))
    .join(' ');
  db.prepare('INSERT INTO collection_items_fts (rowid, title, summary, tags, place, details) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, r.title, r.summary ?? '', parse<string[]>(r.tags_json, []).join(' '), [r.region, r.address].filter(Boolean).join(' '), details);
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export const createItem = (collectionId: number, it: ItemInput): Item => db.transaction(() => {
  const now = Date.now();
  const r = db.prepare(`
    INSERT INTO collection_items (collection_id, type, title, summary, status, tags_json, details_json, region, address, lat, lon, maps_url, url, cover_media_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    collectionId, it.type?.trim() || 'other', it.title.trim(), it.summary ?? null, it.status ?? 'idea',
    JSON.stringify(it.tags ?? []), JSON.stringify(it.details ?? {}), it.region ?? null, it.address ?? null,
    num(it.lat), num(it.lon), it.mapsUrl ?? null, it.url ?? null, it.coverMediaId ?? null, now, now,
  );
  const id = Number(r.lastInsertRowid);
  writeSearch(id);
  touchCollection(collectionId);
  return getItem(id)!;
})();

/** Patch semantics: fields left undefined keep their value; `details` is merged key by key. */
export const updateItem = (id: number, patch: Partial<ItemInput> & { collectionId?: number }): Item | null => db.transaction(() => {
  const cur = getItem(id);
  if (!cur) return null;
  const pick = <T>(v: T | undefined, c: T): T => (v !== undefined ? v : c);
  db.prepare(`
    UPDATE collection_items SET collection_id = ?, type = ?, title = ?, summary = ?, status = ?, tags_json = ?, details_json = ?,
      region = ?, address = ?, lat = ?, lon = ?, maps_url = ?, url = ?, cover_media_id = ?, updated_at = ? WHERE id = ?
  `).run(
    pick(patch.collectionId, cur.collectionId), patch.type?.trim() || cur.type, patch.title?.trim() || cur.title,
    pick(patch.summary, cur.summary), pick(patch.status, cur.status), JSON.stringify(pick(patch.tags, cur.tags)),
    JSON.stringify(patch.details ? { ...cur.details, ...patch.details } : cur.details),
    pick(patch.region, cur.region), pick(patch.address, cur.address),
    patch.lat !== undefined ? num(patch.lat) : cur.lat, patch.lon !== undefined ? num(patch.lon) : cur.lon,
    pick(patch.mapsUrl, cur.mapsUrl), pick(patch.url, cur.url),
    patch.coverMediaId !== undefined ? patch.coverMediaId : (db.prepare('SELECT cover_media_id c FROM collection_items WHERE id = ?').get(id) as { c: number | null }).c,
    Date.now(), id,
  );
  writeSearch(id);
  touchCollection(pick(patch.collectionId, cur.collectionId));
  return getItem(id);
})();

export function getItem(id: number): Item | null {
  const r = db.prepare('SELECT * FROM collection_items WHERE id = ?').get(id) as ItemRow | undefined;
  return r ? toItem(r) : null;
}

export function listItems(collectionId: number, opts: { type?: string; status?: string; tag?: string; query?: string; limit?: number } = {}): Item[] {
  const where = ['i.collection_id = ?'];
  const params: unknown[] = [collectionId];
  if (opts.type) {
    where.push('i.type = ?');
    params.push(opts.type);
  }
  if (opts.status) {
    where.push('i.status = ?');
    params.push(opts.status);
  }
  if (opts.tag) {
    where.push('EXISTS (SELECT 1 FROM json_each(i.tags_json) WHERE value = ?)');
    params.push(opts.tag);
  }
  const fts = opts.query ? buildFtsQuery(opts.query) : null;
  if (fts) {
    where.push('i.id IN (SELECT rowid FROM collection_items_fts WHERE collection_items_fts MATCH ?)');
    params.push(fts);
  }
  const limit = Math.min(Math.max(opts.limit ?? 500, 1), 2000);
  return (db.prepare(`SELECT i.* FROM collection_items i WHERE ${where.join(' AND ')} ORDER BY i.id LIMIT ?`)
    .all(...params, limit) as ItemRow[]).map(toItem);
}

/** Compact view for prompts: what's already in a collection, to merge duplicates. */
export function itemIndex(collectionId: number): { id: number; type: string; title: string; region: string | null }[] {
  return db.prepare('SELECT id, type, title, region FROM collection_items WHERE collection_id = ? ORDER BY id')
    .all(collectionId) as { id: number; type: string; title: string; region: string | null }[];
}

function deleteItemRows(id: number): void {
  db.prepare('DELETE FROM collection_item_sources WHERE item_id = ?').run(id);
  db.prepare('DELETE FROM collection_item_media WHERE item_id = ?').run(id);
  db.prepare('DELETE FROM collection_votes WHERE item_id = ?').run(id);
  db.prepare('DELETE FROM collection_items_fts WHERE rowid = ?').run(id);
  db.prepare('DELETE FROM collection_items WHERE id = ?').run(id);
}

export const deleteItem = (id: number): boolean => db.transaction(() => {
  const cur = getItem(id);
  if (!cur) return false;
  deleteItemRows(id);
  touchCollection(cur.collectionId);
  return true;
})();

export function linkItemSource(itemId: number, sourceId: number, note: string | null = null): void {
  db.prepare(`INSERT INTO collection_item_sources (item_id, source_id, note) VALUES (?, ?, ?)
    ON CONFLICT (item_id, source_id) DO UPDATE SET note = COALESCE(excluded.note, note)`).run(itemId, sourceId, note);
}

export function addItemMedia(itemId: number, m: { sourceId: number | null; file: string; tSec?: number | null; caption?: string | null }): void {
  db.prepare('INSERT OR IGNORE INTO collection_item_media (item_id, source_id, file, t_sec, caption) VALUES (?, ?, ?, ?, ?)')
    .run(itemId, m.sourceId, m.file, m.tSec ?? null, m.caption ?? null);
}

export function getItemMedia(mediaId: number): (ItemMedia & { itemId: number }) | null {
  const m = db.prepare('SELECT id, item_id, source_id, file, t_sec, caption FROM collection_item_media WHERE id = ?').get(mediaId) as
    { id: number; item_id: number; source_id: number | null; file: string; t_sec: number | null; caption: string | null } | undefined;
  return m ? { id: m.id, itemId: m.item_id, sourceId: m.source_id, file: m.file, tSec: m.t_sec, caption: m.caption } : null;
}

// --- votes -------------------------------------------------------------------

/** value: 1 (up), -1 (down), 0 (removes the vote). */
export function setVote(itemId: number, voter: string, value: number, comment: string | null = null): Item | null {
  if (!getItem(itemId)) return null;
  const v = Math.sign(value);
  if (v === 0 && !comment) db.prepare('DELETE FROM collection_votes WHERE item_id = ? AND voter = ?').run(itemId, voter.trim());
  else {
    db.prepare(`INSERT INTO collection_votes (item_id, voter, value, comment, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (item_id, voter) DO UPDATE SET value = excluded.value, comment = excluded.comment, updated_at = excluded.updated_at`)
      .run(itemId, voter.trim(), v, comment, Date.now());
  }
  return getItem(itemId);
}

// --- export ------------------------------------------------------------------

/** Everything about a collection in one object — what a mini app or Claude builds from. */
export function exportCollection(id: number): { collection: Collection; items: Item[]; sources: CollectionSource[] } | null {
  const collection = getCollection(id);
  if (!collection) return null;
  const items = listItems(id, { limit: 2000 });
  const sourceIds = [...new Set(items.flatMap((i) => i.sources.map((s) => s.id)))];
  const sources = sourceIds.map((sid) => getSource(sid)).filter((s): s is CollectionSource => !!s);
  return { collection, items, sources };
}
