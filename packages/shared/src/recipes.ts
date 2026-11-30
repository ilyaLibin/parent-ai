import { db } from './db.js';

export interface Ingredient {
  text: string;
  name: string;
  quantity: number | null;
  quantityMax: number | null;
  unit: string | null;
  note: string | null;
  group: string | null;
}

export interface RecipeInput {
  source: 'instagram' | 'facebook';
  sourceUrl: string;
  sourceId: string | null;
  author: string | null;
  caption: string | null;
  title: string;
  summary: string | null;
  servings: number | null;
  totalMinutes: number | null;
  cuisine: string | null;
  ingredients: Ingredient[];
  steps: string[];
  tags: string[];
  thumbnails: string[];
  usedVideo: boolean;
  durationSec: number | null;
  /** The reel video is stored as video.mp4 in the recipe dir. Defaults to false. */
  hasVideo?: boolean;
}

export interface Recipe extends RecipeInput {
  id: number;
  createdAt: string;
  hasVideo: boolean;
}

export interface RecipeSummary {
  id: number;
  title: string;
  tags: string[];
  totalMinutes: number | null;
  cover: string | null;
}

interface RecipeRow {
  id: number;
  source: 'instagram' | 'facebook';
  source_url: string;
  source_id: string | null;
  author: string | null;
  caption: string | null;
  title: string;
  summary: string | null;
  servings: number | null;
  total_minutes: number | null;
  cuisine: string | null;
  ingredients_json: string;
  steps_json: string;
  thumbnails_json: string;
  used_video: number;
  duration_sec: number | null;
  has_video: number;
  created_at: string;
}

function tagsFor(id: number): string[] {
  return (db.prepare('SELECT tag FROM recipe_tags WHERE recipe_id = ? ORDER BY rowid').all(id) as { tag: string }[]).map((t) => t.tag);
}

function fromRow(row: RecipeRow): Recipe {
  return {
    id: row.id,
    source: row.source,
    sourceUrl: row.source_url,
    sourceId: row.source_id,
    author: row.author,
    caption: row.caption,
    title: row.title,
    summary: row.summary,
    servings: row.servings,
    totalMinutes: row.total_minutes,
    cuisine: row.cuisine,
    ingredients: JSON.parse(row.ingredients_json),
    steps: JSON.parse(row.steps_json),
    tags: tagsFor(row.id),
    thumbnails: JSON.parse(row.thumbnails_json),
    usedVideo: row.used_video === 1,
    durationSec: row.duration_sec,
    hasVideo: row.has_video === 1,
    createdAt: row.created_at,
  };
}

function rowParams(r: RecipeInput) {
  return {
    source: r.source,
    source_url: r.sourceUrl,
    source_id: r.sourceId,
    author: r.author,
    caption: r.caption,
    title: r.title,
    summary: r.summary,
    servings: r.servings,
    total_minutes: r.totalMinutes,
    cuisine: r.cuisine,
    ingredients_json: JSON.stringify(r.ingredients),
    steps_json: JSON.stringify(r.steps),
    thumbnails_json: JSON.stringify(r.thumbnails),
    used_video: r.usedVideo ? 1 : 0,
    duration_sec: r.durationSec,
    has_video: r.hasVideo ? 1 : 0,
  };
}

function writeTagsAndSearch(id: number, r: RecipeInput): void {
  db.prepare('DELETE FROM recipe_tags WHERE recipe_id = ?').run(id);
  const insertTag = db.prepare('INSERT OR IGNORE INTO recipe_tags (recipe_id, tag) VALUES (?, ?)');
  for (const tag of r.tags) insertTag.run(id, tag);
  db.prepare('DELETE FROM recipes_fts WHERE rowid = ?').run(id);
  db.prepare('INSERT INTO recipes_fts (rowid, title, summary, ingredients, tags) VALUES (?, ?, ?, ?, ?)')
    .run(id, r.title, r.summary ?? '', r.ingredients.map((i) => i.name).join(' '), r.tags.join(' '));
}

export const insertRecipe = (r: RecipeInput): Recipe => db.transaction(() => {
  const result = db.prepare(`
    INSERT INTO recipes (source, source_url, source_id, author, caption, title, summary, servings, total_minutes, cuisine,
      ingredients_json, steps_json, thumbnails_json, used_video, duration_sec, has_video)
    VALUES (@source, @source_url, @source_id, @author, @caption, @title, @summary, @servings, @total_minutes, @cuisine,
      @ingredients_json, @steps_json, @thumbnails_json, @used_video, @duration_sec, @has_video)
  `).run(rowParams(r));
  const id = Number(result.lastInsertRowid);
  writeTagsAndSearch(id, r);
  return getRecipe(id)!;
})();

/** Overwrite a recipe in place (re-import): same id, new content, tags and search row. */
export const updateRecipe = (id: number, r: RecipeInput): Recipe => db.transaction(() => {
  db.prepare(`
    UPDATE recipes SET source = @source, source_url = @source_url, source_id = @source_id, author = @author,
      caption = @caption, title = @title, summary = @summary, servings = @servings, total_minutes = @total_minutes,
      cuisine = @cuisine, ingredients_json = @ingredients_json, steps_json = @steps_json,
      thumbnails_json = @thumbnails_json, used_video = @used_video, duration_sec = @duration_sec,
      has_video = @has_video
    WHERE id = @id
  `).run({ ...rowParams(r), id });
  writeTagsAndSearch(id, r);
  return getRecipe(id)!;
})();

export function getRecipe(id: number): Recipe | null {
  const row = db.prepare('SELECT * FROM recipes WHERE id = ?').get(id) as RecipeRow | undefined;
  return row ? fromRow(row) : null;
}

export function findRecipe(by: { sourceUrl?: string; source?: string; sourceId?: string }): Recipe | null {
  let row: RecipeRow | undefined;
  if (by.sourceUrl) {
    row = db.prepare('SELECT * FROM recipes WHERE source_url = ?').get(by.sourceUrl) as RecipeRow | undefined;
  } else if (by.source && by.sourceId) {
    row = db.prepare('SELECT * FROM recipes WHERE source = ? AND source_id = ?').get(by.source, by.sourceId) as RecipeRow | undefined;
  }
  return row ? fromRow(row) : null;
}

/** Turn free user text into a safe FTS5 query: each word quoted, with prefix match. */
export function buildFtsQuery(query: string): string | null {
  // Split on anything that isn't a letter or digit — the same boundaries the unicode61
  // tokenizer indexed with, so ג'ינג'ר matches as ג / ינג / ר.
  const words = query.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  return words.length ? words.map((w) => `"${w}"*`).join(' ') : null;
}

export function searchRecipes(opts: { query?: string; tags?: string[]; limit?: number }): RecipeSummary[] {
  const limit = Math.min(Math.max(opts.limit ?? 20, 1), 50);
  const where: string[] = [];
  const params: unknown[] = [];
  const fts = opts.query ? buildFtsQuery(opts.query) : null;
  if (fts) {
    where.push('r.id IN (SELECT rowid FROM recipes_fts WHERE recipes_fts MATCH ?)');
    params.push(fts);
  }
  for (const tag of opts.tags ?? []) {
    where.push('EXISTS (SELECT 1 FROM recipe_tags t WHERE t.recipe_id = r.id AND t.tag = ?)');
    params.push(tag);
  }
  const rows = db.prepare(`
    SELECT r.id, r.title, r.total_minutes, r.thumbnails_json FROM recipes r
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY r.id DESC LIMIT ?
  `).all(...params, limit) as { id: number; title: string; total_minutes: number | null; thumbnails_json: string }[];
  return rows.map((row) => ({
    id: row.id,
    title: row.title,
    tags: tagsFor(row.id),
    totalMinutes: row.total_minutes,
    cover: (JSON.parse(row.thumbnails_json) as string[])[0] ?? null,
  }));
}

export function listRecipeTags(): { tag: string; count: number }[] {
  return db.prepare('SELECT tag, COUNT(*) AS count FROM recipe_tags GROUP BY tag ORDER BY count DESC, tag').all() as { tag: string; count: number }[];
}

export const deleteRecipe = (id: number): boolean => db.transaction(() => {
  db.prepare('DELETE FROM recipe_tags WHERE recipe_id = ?').run(id);
  db.prepare('DELETE FROM recipes_fts WHERE rowid = ?').run(id);
  return db.prepare('DELETE FROM recipes WHERE id = ?').run(id).changes > 0;
})();

/** Every recipe matching all `tags` (or all recipes), newest first — for the swipe feed. */
export function listRecipesForFeed(opts: { tags?: string[]; limit?: number } = {}): Recipe[] {
  const tags = opts.tags ?? [];
  const where = tags.map(() => 'EXISTS (SELECT 1 FROM recipe_tags t WHERE t.recipe_id = r.id AND t.tag = ?)');
  const rows = db.prepare(`
    SELECT r.* FROM recipes r ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY r.id DESC LIMIT ?
  `).all(...tags, opts.limit ?? 500) as RecipeRow[];
  return rows.map(fromRow);
}

// --- pending imports: reels that failed because the burner login was dead ---

export interface PendingImport {
  url: string;
  force: boolean;
  chatId: number | null;
  site: string;
  error: string;
  /** ms since epoch */
  createdAt: number;
  /** ms since epoch — the last import attempt */
  triedAt: number;
}

export function savePendingImport(p: { url: string; force: boolean; chatId: number | null; site: string; error: string; now?: number }): void {
  const now = p.now ?? Date.now();
  db.prepare(`
    INSERT INTO recipe_pending (url, force, chat_id, site, error, created_at, tried_at)
    VALUES (@url, @force, @chatId, @site, @error, @now, @now)
    ON CONFLICT(url) DO UPDATE SET
      force = MAX(force, excluded.force), chat_id = COALESCE(excluded.chat_id, chat_id),
      site = excluded.site, error = excluded.error, tried_at = excluded.tried_at
  `).run({ url: p.url, force: p.force ? 1 : 0, chatId: p.chatId, site: p.site, error: p.error, now });
}

export function removePendingImport(url: string): boolean {
  return db.prepare('DELETE FROM recipe_pending WHERE url = ?').run(url).changes > 0;
}

export function listPendingImports(): PendingImport[] {
  const rows = db.prepare('SELECT * FROM recipe_pending ORDER BY created_at').all() as {
    url: string; force: number; chat_id: number | null; site: string; error: string; created_at: number; tried_at: number;
  }[];
  return rows.map((r) => ({
    url: r.url, force: !!r.force, chatId: r.chat_id, site: r.site, error: r.error, createdAt: r.created_at, triedAt: r.tried_at,
  }));
}

/** Note another failed try of a waiting reel. Returns false when the reel is not waiting. */
export function touchPendingImport(url: string, now: number): boolean {
  return db.prepare('UPDATE recipe_pending SET tried_at = ? WHERE url = ?').run(now, url).changes > 0;
}
