import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  insertRecipe, updateRecipe, getRecipe, findRecipe, searchRecipes, listRecipeTags, deleteRecipe, buildFtsQuery, listRecipesForFeed,
  type RecipeInput,
} from './recipes.js';

function recipe(over: Partial<RecipeInput> = {}): RecipeInput {
  return {
    source: 'instagram', sourceUrl: `https://www.instagram.com/reel/${Math.random()}/`, sourceId: String(Math.random()),
    author: 'chef', caption: 'raw', title: 'עוף בסויה', summary: 'מהיר', servings: 4, totalMinutes: 25, cuisine: 'אסייתי',
    ingredients: [{ text: '500 גרם עוף', name: 'עוף', quantity: 500, quantityMax: null, unit: 'גרם', note: null, group: null },
      { text: '2 כפות רוטב סויה', name: 'רוטב סויה', quantity: 2, quantityMax: null, unit: 'כף', note: null, group: null }],
    steps: ['לחתוך', 'לטגן'], tags: ['אסייתי', 'עוף'], thumbnails: ['cover.jpg'], usedVideo: false, durationSec: 60,
    ...over,
  };
}

const asian = insertRecipe(recipe());
const pasta = insertRecipe(recipe({
  title: 'פסטה ברוטב עגבניות', tags: ['איטלקי', 'פסטה'], cuisine: 'איטלקי',
  ingredients: [{ text: 'פסטה', name: 'פסטה', quantity: null, quantityMax: null, unit: null, note: null, group: null }],
}));

test('insertRecipe round-trips through getRecipe', () => {
  const r = getRecipe(asian.id)!;
  assert.equal(r.title, 'עוף בסויה');
  assert.deepEqual(r.tags.sort(), ['אסייתי', 'עוף'].sort());
  assert.equal(r.ingredients[1].unit, 'כף');
  assert.equal(r.usedVideo, false);
});

test('searchRecipes AND-matches tags', () => {
  const ids = searchRecipes({ tags: ['אסייתי', 'עוף'] }).map((r) => r.id);
  assert.ok(ids.includes(asian.id));
  assert.ok(!ids.includes(pasta.id));
});

test('searchRecipes finds by ingredient name', () => {
  const hits = searchRecipes({ query: 'סויה' });
  assert.ok(hits.some((r) => r.id === asian.id));
  assert.ok(!hits.some((r) => r.id === pasta.id));
  assert.equal(hits.find((r) => r.id === asian.id)!.cover, 'cover.jpg');
});

test('listRecipeTags counts tags', () => {
  const tags = Object.fromEntries(listRecipeTags().map((t) => [t.tag, t.count]));
  assert.ok(tags['אסייתי'] >= 1);
  assert.ok(tags['פסטה'] >= 1);
});

test('findRecipe by url and by source id', () => {
  assert.equal(findRecipe({ sourceUrl: asian.sourceUrl })!.id, asian.id);
  assert.equal(findRecipe({ source: 'instagram', sourceId: asian.sourceId! })!.id, asian.id);
  assert.equal(findRecipe({ sourceUrl: 'https://nope' }), null);
});

test('same source id twice is rejected', () => {
  assert.throws(() => insertRecipe(recipe({ sourceId: asian.sourceId })));
});

test('updateRecipe keeps the id and rewrites tags and search', () => {
  const r = updateRecipe(asian.id, recipe({ sourceUrl: asian.sourceUrl, sourceId: asian.sourceId, title: 'קארי עוף', tags: ['הודי'] }));
  assert.equal(r.id, asian.id);
  assert.deepEqual(r.tags, ['הודי']);
  assert.ok(searchRecipes({ query: 'קארי' }).some((x) => x.id === asian.id));
  assert.ok(!searchRecipes({ tags: ['אסייתי'] }).some((x) => x.id === asian.id));
});

test('deleteRecipe removes the search row', () => {
  const r = insertRecipe(recipe({ title: 'שקשוקה מיוחדת' }));
  assert.equal(deleteRecipe(r.id), true);
  assert.deepEqual(searchRecipes({ query: 'שקשוקה' }).filter((x) => x.id === r.id), []);
  assert.equal(getRecipe(r.id), null);
  assert.equal(deleteRecipe(r.id), false);
});

test('buildFtsQuery strips FTS syntax', () => {
  assert.equal(buildFtsQuery('עוף "בתנור" -*:'), '"עוף"* "בתנור"*');
  assert.equal(buildFtsQuery('  '), null);
  assert.doesNotThrow(() => searchRecipes({ query: 'עוף "בתנור" -*: AND OR (' }));
});

test('words with geresh (ג׳ינג׳ר) are found', () => {
  const r = insertRecipe(recipe({
    title: 'מוקפץ', tags: [],
    ingredients: [{ text: "ג'ינג'ר טרי", name: "ג'ינג'ר", quantity: 1, quantityMax: null, unit: 'כף', note: null, group: null }],
  }));
  assert.ok(searchRecipes({ query: "ג'ינג'ר" }).some((x) => x.id === r.id));
  assert.ok(searchRecipes({ query: 'צ׳ילי ג׳ינג׳ר'.replace('צ׳ילי ', '') }).some((x) => x.id === r.id));
});

test('hasVideo round-trips and defaults to false', () => {
  const withVideo = insertRecipe(recipe({ hasVideo: true }));
  assert.equal(getRecipe(withVideo.id)!.hasVideo, true);
  const { hasVideo: _omit, ...rest } = recipe();
  const without = insertRecipe(rest as RecipeInput);
  assert.equal(getRecipe(without.id)!.hasVideo, false);
});

test('listRecipesForFeed returns full recipes, AND-matching tags, beyond the search cap', () => {
  const ids = Array.from({ length: 55 }, () => insertRecipe(recipe({ tags: ['פיד'] })).id);
  const all = listRecipesForFeed({ tags: ['פיד'] });
  assert.equal(all.length, 55);
  assert.ok(all.every((r) => ids.includes(r.id) && Array.isArray(r.ingredients)));
  assert.deepEqual(listRecipesForFeed({ tags: ['פיד', 'אין-כזה'] }), []);
});

test('pending imports: upsert keeps force, records tries, removes', async () => {
  const { savePendingImport, listPendingImports, removePendingImport } = await import('./recipes.js');
  savePendingImport({ url: 'https://www.instagram.com/reel/P1/', force: true, chatId: 42, site: 'instagram', error: 'login_required', now: 1000 });
  savePendingImport({ url: 'https://www.instagram.com/reel/P1/', force: false, chatId: 42, site: 'instagram', error: 'checkpoint', now: 2000 });
  savePendingImport({ url: 'https://www.facebook.com/reel/F1', force: false, chatId: null, site: 'facebook', error: 'login_required', now: 3000 });
  const rows = listPendingImports();
  assert.equal(rows.length, 2);
  const p1 = rows.find((r) => r.url.endsWith('P1/'))!;
  assert.deepEqual(p1, { url: 'https://www.instagram.com/reel/P1/', force: true, chatId: 42, site: 'instagram', error: 'checkpoint', createdAt: 1000, triedAt: 2000 });
  assert.equal(rows.find((r) => r.site === 'facebook')!.chatId, null);
  assert.equal(removePendingImport('https://www.instagram.com/reel/P1/'), true);
  assert.equal(removePendingImport('https://www.instagram.com/reel/P1/'), false);
  assert.equal(listPendingImports().length, 1);
});
