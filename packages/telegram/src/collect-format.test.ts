import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reelHint, wantsRecipe, formatCollectResult } from './collect-format.js';

test('reelHint strips the link and "עדכן"', () => {
  const url = 'https://www.instagram.com/reel/x/';
  assert.equal(reelHint(`${url}`, url), null);
  assert.equal(reelHint(`צ׳כיה  ${url} עדכן`, url), 'צ׳כיה');
  assert.ok(wantsRecipe('מתכון לשבת'));
  assert.ok(!wantsRecipe('צ׳כיה'));
  assert.ok(!wantsRecipe(null));
});

test('collection card: fits a caption, otherwise long text', () => {
  const item = (n: number) => ({ title: `Place ${n}`, summary: 'א'.repeat(150), region: 'CZ', mapsUrl: 'https://maps', coverPath: null });
  const view = (n: number) => ({
    route: 'collection' as const, collection: { name: 'צ׳כיה', itemCount: 7 }, createdCollection: true,
    added: Array.from({ length: n }, (_, i) => item(i)), merged: [], note: 'מקומות',
  });
  const small = formatCollectResult(view(2));
  assert.ok(small.caption);
  assert.match(small.text, /אוסף חדש/);
  assert.match(small.text, /📍 Place 1 — CZ/);
  const big = formatCollectResult(view(12));
  assert.ok(!big.caption);
  assert.ok(big.text.length <= 4000);
  assert.match(formatCollectResult({ route: 'duplicate', collections: [{ name: 'צ׳כיה' }], items: [item(1)] }).text, /כבר שמור ✅ ב«צ׳כיה»/);
});
