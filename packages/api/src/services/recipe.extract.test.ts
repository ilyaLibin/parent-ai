import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeExtraction, isCompleteEnough, TAG_VOCABULARY, UNITS } from './recipe.extract.js';

const base = {
  isRecipe: true, title: 'עוף בסויה', summary: 'x', servings: 4, totalMinutes: 25, cuisine: 'אסייתי',
  ingredients: [{ text: 'חצי כוס רוטב סויה', name: 'רוטב סויה', quantity: '0.5', unit: 'כוס' }],
  steps: ['לבשל'], tags: ['אסייתי'],
};

test('unknown unit is dropped but text kept', () => {
  const r = normalizeExtraction({ ...base, ingredients: [{ text: '2 כוסות קמח', name: 'קמח', quantity: 2, unit: 'כוסות' }] });
  assert.equal(r.ingredients[0].unit, null);
  assert.equal(r.ingredients[0].text, '2 כוסות קמח');
  assert.equal(r.ingredients[0].quantity, 2);
});

test('string quantity becomes a number and known unit kept', () => {
  const r = normalizeExtraction(base);
  assert.equal(r.ingredients[0].quantity, 0.5);
  assert.equal(r.ingredients[0].unit, 'כוס');
  assert.equal(r.ingredients[0].quantityMax, null);
});

test('tags keep vocabulary tags and at most 3 free tags', () => {
  const r = normalizeExtraction({ ...base, tags: ['אסייתי', 'עוף', 'מטוגן', 'חריף', 'קל', 'שבת'] });
  assert.deepEqual(r.tags, ['אסייתי', 'עוף', 'מטוגן', 'חריף', 'קל']);
});

test('missing ingredients or steps means not a recipe', () => {
  assert.equal(normalizeExtraction({ ...base, steps: undefined }).isRecipe, false);
  assert.equal(normalizeExtraction({ ...base, ingredients: [] }).isRecipe, false);
  assert.equal(normalizeExtraction(null).isRecipe, false);
});

test('vocabulary and units match the spec', () => {
  assert.ok(TAG_VOCABULARY.cuisine.includes('אסייתי'));
  assert.ok(TAG_VOCABULARY.main.includes('עוף'));
  assert.ok(TAG_VOCABULARY.traits.includes('מהיר'));
  assert.deepEqual(UNITS, ['גרם', 'ק"ג', 'מ"ל', 'ליטר', 'כוס', 'כף', 'כפית', 'יחידה', 'שן', 'קורט', 'חבילה', 'פחית']);
});

test('caption with ingredients but no quantities is not complete', () => {
  assert.equal(isCompleteEnough({ isRecipe: 'yes', complete: true }, "עוף\nסויה\nג'ינג'ר\nלבשל"), false);
});

test('caption with quantities is complete when the model says so', () => {
  const caption = '500 גרם עוף\n2 כפות סויה\n1 כפית ג׳ינג׳ר\nחצי כוס מים\nמלח לפי הטעם\nלחמם מחבת ולטגן';
  assert.equal(isCompleteEnough({ isRecipe: 'yes', complete: true }, caption), true);
  assert.equal(isCompleteEnough({ isRecipe: 'yes', complete: false }, caption), false);
});

test('not a recipe or empty caption is not complete', () => {
  assert.equal(isCompleteEnough({ isRecipe: 'no', complete: true }, '500 גרם עוף\n2 כפות סויה'), false);
  assert.equal(isCompleteEnough({ isRecipe: 'yes', complete: true }, ''), false);
  assert.equal(isCompleteEnough({ isRecipe: 'yes', complete: true }, null), false);
});

test('numbered steps and cooking times do not count as quantities', () => {
  const caption = "עוף\nסויה\nג'ינג'ר\n1. לחתוך\n2. לטגן 5 דקות\n3. להגיש";
  assert.equal(isCompleteEnough({ isRecipe: 'yes', complete: true }, caption), false);
  assert.equal(isCompleteEnough({ isRecipe: 'yes', complete: true }, 'עוף\nבצל\nלאפות ב-180 מעלות\nלבשל 20 דקות'), false);
});
