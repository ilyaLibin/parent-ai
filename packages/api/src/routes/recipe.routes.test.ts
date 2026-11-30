import { test } from 'node:test';
import assert from 'node:assert/strict';
import { recipes } from './recipe.routes.js';

test('feed with an unknown tag is empty, not an error', async () => {
  const res = await recipes.request('/recipes/feed?tag=nonexistent');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { recipes: [] });
});

test('video route rejects a non-numeric id', async () => {
  assert.equal((await recipes.request('/recipes/abc/video')).status, 400);
});

test('cook for a missing recipe is 404', async () => {
  assert.equal((await recipes.request('/recipes/99999/cook', { method: 'POST' })).status, 404);
});

test('cook that cannot send leaves no checklist rows behind', async () => {
  const { insertRecipe, db } = await import('@parent-ai/shared');
  const r = insertRecipe({
    source: 'instagram', sourceUrl: 'https://www.instagram.com/reel/COOK/', sourceId: 'COOK', author: null, caption: null,
    title: 't', summary: null, servings: null, totalMinutes: null, cuisine: null,
    ingredients: [{ text: 'עוף', name: 'עוף', quantity: null, quantityMax: null, unit: null, note: null, group: null }],
    steps: ['x'], tags: [], thumbnails: [], usedVideo: false, durationSec: null,
  });
  const count = () => (db.prepare("SELECT COUNT(*) AS n FROM checklist_items WHERE entity_type = 'recipe'").get() as { n: number }).n;
  const before = count();
  const res = await recipes.request(`/recipes/${r.id}/cook`, { method: 'POST' });
  assert.equal(res.status, 502);
  assert.equal(count(), before);
});

test('pending list works with the fetcher down; nothing is ready then', async () => {
  const { savePendingImport } = await import('@parent-ai/shared');
  savePendingImport({ url: 'https://www.instagram.com/reel/ROUTE1/', force: false, chatId: 5, site: 'instagram', error: 'login_required' });
  const all = await (await recipes.request('/recipes/pending')).json() as { pending: { url: string; ready: boolean }[] };
  const row = all.pending.find((p) => p.url.endsWith('ROUTE1/'));
  assert.equal(row?.ready, false);
  const ready = await (await recipes.request('/recipes/pending?ready=1')).json() as { pending: unknown[] };
  assert.equal(ready.pending.length, 0);
});
