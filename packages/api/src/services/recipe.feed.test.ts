import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Recipe } from '@parent-ai/shared';
import { parseRange, seededShuffle, feedItems, buildCookMessages } from './recipe.feed.js';

test('parseRange', () => {
  assert.equal(parseRange(undefined, 1000), 'none');
  assert.deepEqual(parseRange('bytes=0-', 1000), { start: 0, end: 999 });
  assert.deepEqual(parseRange('bytes=100-199', 1000), { start: 100, end: 199 });
  assert.deepEqual(parseRange('bytes=-500', 1000), { start: 500, end: 999 });
  assert.deepEqual(parseRange('bytes=900-5000', 1000), { start: 900, end: 999 });
  assert.equal(parseRange('bytes=1000-', 1000), 'invalid');
  assert.equal(parseRange('items=0-1', 1000), 'invalid');
  assert.equal(parseRange('bytes=50-10', 1000), 'invalid');
});

test('seededShuffle is a deterministic permutation', () => {
  const items = Array.from({ length: 20 }, (_, i) => i);
  assert.deepEqual(seededShuffle(items, 'a'), seededShuffle(items, 'a'));
  assert.notDeepEqual(seededShuffle(items, 'a'), seededShuffle(items, 'b'));
  assert.deepEqual([...seededShuffle(items, 'a')].sort((x, y) => x - y), items);
  assert.deepEqual(items, Array.from({ length: 20 }, (_, i) => i)); // input untouched
});

function recipe(over: Partial<Recipe> = {}): Recipe {
  return {
    id: 7, source: 'instagram', sourceUrl: 'u', sourceId: 's', author: null, caption: null, title: 'עוף בסויה',
    summary: null, servings: null, totalMinutes: 25, cuisine: null,
    ingredients: [{ text: '500 גרם עוף', name: 'עוף', quantity: 500, quantityMax: null, unit: 'גרם', note: null, group: null },
      { text: 'סויה', name: 'סויה', quantity: null, quantityMax: null, unit: null, note: null, group: null },
      { text: 'שום', name: 'שום', quantity: null, quantityMax: null, unit: null, note: null, group: null }],
    steps: ['לחתוך', 'לטגן'], tags: ['אסייתי'], thumbnails: ['cover.jpg', 'frame1.jpg'], usedVideo: false,
    durationSec: null, hasVideo: false, createdAt: '', ...over,
  };
}

test('feedItems keeps images for recipes without video', () => {
  assert.deepEqual(feedItems([recipe()]), [{
    id: 7, title: 'עוף בסויה', tags: ['אסייתי'], totalMinutes: 25, hasVideo: false,
    images: ['cover.jpg', 'frame1.jpg'], ingredientsCount: 3, stepsCount: 2,
  }]);
});

test('cook checklist has one button per ingredient', () => {
  const { checklist, steps } = buildCookMessages(recipe(), [11, 12, 13]);
  assert.ok(checklist.text.startsWith('🛒 עוף בסויה'));
  assert.deepEqual(checklist.keyboard, [
    [{ text: '⬜ 500 גרם עוף', callback_data: 'ci:11' }],
    [{ text: '⬜ סויה', callback_data: 'ci:12' }],
    [{ text: '⬜ שום', callback_data: 'ci:13' }],
  ]);
  assert.deepEqual(steps, ['1. לחתוך\n2. לטגן']);
});

test('cook button text is truncated to 64 chars', () => {
  const long = recipe({ ingredients: [{ ...recipe().ingredients[0], text: 'א'.repeat(100) }] });
  const t = buildCookMessages(long, [1]).checklist.keyboard[0][0].text;
  assert.ok(t.length <= 64 && t.endsWith('…'), t);
});

test('more than 100 ingredients stay within the keyboard limit', () => {
  const ingredients = Array.from({ length: 130 }, (_, i) => ({ ...recipe().ingredients[0], text: `מרכיב ${i}` }));
  const { checklist, steps } = buildCookMessages(recipe({ ingredients }), Array.from({ length: 100 }, (_, i) => i));
  assert.equal(checklist.keyboard.flat().length, 100);
  assert.ok(checklist.text.includes('+30 מרכיבים נוספים'));
  assert.ok(steps[0].includes('מרכיב 129'));
});

test('long steps are split under 4000 chars', () => {
  const { steps } = buildCookMessages(recipe({ steps: Array.from({ length: 60 }, () => 'ש'.repeat(100)) }), [1, 2, 3]);
  assert.ok(steps.length > 1);
  for (const m of steps) assert.ok(m.length <= 4000);
  assert.ok(steps.join('\n').includes('60. '));
});

test('truncation never splits an emoji', () => {
  const text = 'א'.repeat(60) + '🌶️🌶️🌶️';
  const t = buildCookMessages(recipe({ ingredients: [{ ...recipe().ingredients[0], text }] }), [1]).checklist.keyboard[0][0].text;
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(t), 'lone surrogate');
  assert.ok([...t].length <= 64);
});
