import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractReelUrl, formatRecipeCard, errorMessage, reloginFailedMessage, type RecipeCardInput } from './recipe-format.js';

test('first reel link wins, extra text ignored', () => {
  assert.deepEqual(
    extractReelUrl('תראה https://www.instagram.com/reel/ABC/?igsh=1 וגם https://www.instagram.com/reel/DEF/'),
    { url: 'https://www.instagram.com/reel/ABC/?igsh=1', force: false },
  );
});

test('עדכן forces a re-import', () => {
  assert.deepEqual(extractReelUrl('עדכן https://fb.watch/x/'), { url: 'https://fb.watch/x/', force: true });
});

test('facebook share links match', () => {
  assert.equal(extractReelUrl('https://www.facebook.com/share/r/1AbC/')?.url, 'https://www.facebook.com/share/r/1AbC/');
  assert.ok(extractReelUrl('https://www.facebook.com/reel/123456'));
  assert.ok(extractReelUrl('https://instagram.com/p/XYZ/'));
});

test('non-reel links and lookalikes do not match', () => {
  assert.equal(extractReelUrl('https://www.instagram.com/someuser/'), null);
  assert.equal(extractReelUrl('https://evil.com/?u=instagram.com/reel/1'), null);
  assert.equal(extractReelUrl('https://instagram.com.evil.com/reel/1'), null);
  assert.equal(extractReelUrl('מה נשמע'), null);
});

const recipe: RecipeCardInput = {
  title: 'עוף בסויה', tags: ['אסייתי', 'ארוחת ערב'], totalMinutes: 25,
  ingredients: [{ text: '500 גרם עוף' }, { text: '2 כפות סויה' }], steps: ['לחתוך', 'לטגן'],
};

test('card has title, hashtags, time, ingredients and step count', () => {
  const { caption, steps } = formatRecipeCard(recipe, false);
  assert.ok(caption.includes('עוף בסויה'));
  assert.ok(caption.includes('#אסייתי') && caption.includes('#ארוחת_ערב'));
  assert.ok(caption.includes('⏱ 25 דק׳'));
  assert.ok(caption.includes('• 500 גרם עוף'));
  assert.ok(caption.trimEnd().endsWith('👨‍🍳 2 שלבים'));
  assert.equal(steps, '1. לחתוך\n2. לטגן');
});

test('card stays within the Telegram caption limit', () => {
  const many = { ...recipe, ingredients: Array.from({ length: 80 }, (_, i) => ({ text: `מרכיב ארוך מאוד מספר ${i} עם הרבה מילים נוספות` })) };
  const { caption } = formatRecipeCard(many, false);
  assert.ok(caption.length <= 1024, `length ${caption.length}`);
  assert.ok(caption.includes('…'));
  assert.ok(caption.trimEnd().endsWith('👨‍🍳 2 שלבים'));
});

test('duplicate is marked and long steps are dropped', () => {
  const long = { ...recipe, steps: Array.from({ length: 60 }, () => 'שלב ארוך '.repeat(10)) };
  const { caption, steps } = formatRecipeCard(long, true);
  assert.ok(caption.startsWith('כבר שמור'));
  assert.equal(steps, null);
});

test('error messages are Hebrew and point to Settings', () => {
  const m = errorMessage('login_required', 'facebook');
  assert.ok(m.includes('פייסבוק') && m.includes('Settings'));
  assert.ok(errorMessage('rate_limited', 'instagram').includes('אינסטגרם'));
  assert.equal(errorMessage('not_a_recipe'), 'לא נראה כמו מתכון');
  assert.equal(errorMessage('fetcher_down'), 'שירות ההורדה לא זמין');
});

test('checkpoint error points to Settings without asking for cookies', () => {
  const m = errorMessage('checkpoint', 'instagram');
  assert.ok(m.includes('אינסטגרם') && m.includes('Settings') && !m.includes('cookies'));
});

test('relogin failure messages are Hebrew per reason', () => {
  assert.ok(reloginFailedMessage('bad_password').includes('סיסמה'));
  assert.ok(reloginFailedMessage('code_timeout').includes('קוד'));
  assert.ok(reloginFailedMessage('whatever').includes('Settings'));
});
