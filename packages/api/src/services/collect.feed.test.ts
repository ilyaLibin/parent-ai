import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

process.env.FEED_URL = 'https://dash.example.com/feed';
process.env.TELEGRAM_BOT_TOKEN = 'x';
process.env.TELEGRAM_CHAT_ID = '42';

const { createCollection, createItem, addItemMedia, upsertSource, setVote, updateItem, linkItemSource } = await import('@parent-ai/shared');
const { collectionFeed, ideasUrl } = await import('./collect.feed.js');
const { collectionToolImplementations } = await import('../agents/collection.tools.js');
const { collections } = await import('../routes/collection.routes.js');

const kids = createCollection({ name: 'פעילויות לילדים', kind: 'kids' });
const trip = createCollection({ name: 'טיול בדיקה', kind: 'trip' });
const slime = createItem(kids.id, { type: 'activity', title: 'סליים ביתי', tags: ['יצירה'] });
const gorge = createItem(trip.id, { type: 'activity', title: 'Edmundova soutěska', tags: ['עם ילדים', 'שיט'] });
createItem(trip.id, { type: 'place', title: 'Bar', tags: ['ערב'] });
const nope = createItem(kids.id, { title: 'נדחה' });
updateItem(nope.id, { status: 'rejected' });
const src = upsertSource({ url: 'https://www.instagram.com/reel/k/', site: 'instagram', sourceId: 'k', author: null, caption: null, transcript: null, durationSec: null, hint: null, note: null, frames: [] });
linkItemSource(slime.id, src.id);
addItemMedia(slime.id, { sourceId: src.id, file: 't-1000.jpg' });
addItemMedia(slime.id, { sourceId: src.id, file: 'cover.jpg' });
setVote(slime.id, 'Noa', 1);

test('kids feed: kids collections + kid-tagged items elsewhere, no rejected', () => {
  const f = collectionFeed({ kind: 'kids', seed: 's' });
  assert.deepEqual(f.items.map((i) => i.title).sort(), ['Edmundova soutěska', 'סליים ביתי'].sort());
  const s = f.items.find((i) => i.id === slime.id)!;
  assert.equal(s.images.length, 2);
  assert.match(s.images[0], /^\/collection-media\/\d+$/);
  assert.deepEqual(s.sources, ['https://www.instagram.com/reel/k/']);
  assert.equal(s.score, 1);
  assert.equal(collectionFeed({ collectionId: trip.id, seed: 's' }).items.length, 2);
  assert.equal(f.items.find((i) => i.id === gorge.id)?.collectionName, 'טיול בדיקה');
});

test('ideasUrl is on the feed host', () => {
  assert.equal(ideasUrl({ kind: 'kids' }), 'https://dash.example.com/ideas?kind=kids');
  assert.equal(ideasUrl({ collectionId: 3 }), 'https://dash.example.com/ideas?c=3');
});

test('GET /collections/feed is not taken by /collections/:id', async () => {
  const res = await collections.request('/collections/feed?kind=kids&seed=a');
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as { items: unknown[] }).items.length, 2);
});

test('openCollectionFeed sends a web_app button; searchCollectionItems finds kid-tagged items', async () => {
  const sent: { reply_markup: { inline_keyboard: { text: string; web_app: { url: string } }[][] } }[] = [];
  const f = mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    return new Response('{"ok":true}');
  });
  const r = await collectionToolImplementations.openCollectionFeed({ kind: 'kids' }, {}) as { sent: boolean; items: number };
  f.mock.restore();
  assert.equal(r.sent, true);
  assert.equal(r.items, 2);
  assert.equal(sent[0].reply_markup.inline_keyboard[0][0].web_app.url, 'https://dash.example.com/ideas?kind=kids');

  const found = await collectionToolImplementations.searchCollectionItems({ kind: 'kids', query: 'שיט' }, {}) as { items: { title: string }[] };
  assert.deepEqual(found.items.map((i) => i.title), ['Edmundova soutěska']);
  const empty = await collectionToolImplementations.openCollectionFeed({ kind: 'diy' }, {}) as { sent: boolean };
  assert.equal(empty.sent, false);
});
