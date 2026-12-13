import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createCollection, findCollectionByName, listCollections, updateCollection, deleteCollection,
  upsertSource, findSource, createItem, updateItem, getItem, listItems, deleteItem, linkItemSource, addItemMedia,
  setVote, exportCollection, itemsForSource, itemIndex,
} from './collections.js';

const trip = createCollection({ name: 'צפון צ׳כיה', kind: 'trip', description: 'טיול משפחתי במרץ' });

test('collections: create, find by name (case-insensitive), count items', () => {
  assert.equal(findCollectionByName('צפון צ׳כיה')?.id, trip.id);
  createCollection({ name: 'Gear' });
  assert.equal(findCollectionByName('gear')?.name, 'Gear');
  assert.equal(listCollections().find((c) => c.id === trip.id)?.itemCount, 0);
});

test('items: create with place + free details, search, filter by tag/type', () => {
  const it = createItem(trip.id, {
    type: 'place', title: 'Pravčická brána', summary: 'קשת סלע ענקית', tags: ['טבע', 'טיול רגלי'],
    region: 'České Švýcarsko', lat: 50.882, lon: 14.282, details: { hike: '3 ק״מ', kids: 'מגיל 6' },
  });
  createItem(trip.id, { type: 'restaurant', title: 'Restaurace U Mostu', tags: ['אוכל'] });
  assert.equal(it.details.hike, '3 ק״מ');
  assert.equal(listItems(trip.id, { tag: 'טבע' }).length, 1);
  assert.equal(listItems(trip.id, { type: 'restaurant' }).length, 1);
  assert.equal(listItems(trip.id, { query: 'Švýcarsko' })[0]?.id, it.id);
  assert.equal(listItems(trip.id, { query: 'מגיל' })[0]?.id, it.id, 'details text is searchable');
  assert.deepEqual(itemIndex(trip.id).map((i) => i.title), ['Pravčická brána', 'Restaurace U Mostu']);
});

test('items: patch keeps untouched fields and merges details', () => {
  const it = createItem(trip.id, { type: 'place', title: 'Bastei', details: { a: 1 }, lat: 1, lon: 2 });
  const up = updateItem(it.id, { status: 'shortlist', details: { b: 2 } })!;
  assert.equal(up.status, 'shortlist');
  assert.deepEqual(up.details, { a: 1, b: 2 });
  assert.equal(up.lat, 1);
});

test('sources, media and votes', () => {
  const src = upsertSource({
    url: 'https://www.instagram.com/reel/abc/', site: 'instagram', sourceId: 'abc', author: 'x', caption: 'c',
    transcript: 't', durationSec: 30, hint: null, note: null, frames: [{ file: 't-1000.jpg', tSec: 1 }],
  });
  const again = upsertSource({ ...src, caption: 'c2' });
  assert.equal(again.id, src.id);
  assert.equal(findSource({ site: 'instagram', sourceId: 'abc' })?.caption, 'c2');

  const it = createItem(trip.id, { title: 'Hřensko' });
  linkItemSource(it.id, src.id, 'מופיע בדקה 0:01');
  addItemMedia(it.id, { sourceId: src.id, file: 't-1000.jpg', tSec: 1 });
  addItemMedia(it.id, { sourceId: src.id, file: 't-1000.jpg', tSec: 1 }); // ignored
  setVote(it.id, 'Ilya', 1);
  setVote(it.id, 'Noa', -1, 'רחוק');
  setVote(it.id, 'Ilya', 1);
  const got = getItem(it.id)!;
  assert.equal(got.media.length, 1);
  assert.equal(got.coverMediaId, got.media[0].id);
  assert.equal(got.score, 0);
  assert.equal(got.votes.find((v) => v.voter === 'Noa')?.comment, 'רחוק');
  assert.equal(setVote(it.id, 'Noa', 0)!.score, 1);
  assert.deepEqual(itemsForSource(src.id).map((i) => i.id), [it.id]);

  const dump = exportCollection(trip.id)!;
  assert.ok(dump.sources.some((s) => s.id === src.id));
  assert.ok(deleteItem(it.id));
  assert.equal(getItem(it.id), null);
});

test('deleteCollection removes its items', () => {
  const c = createCollection({ name: 'DIY' });
  const it = createItem(c.id, { title: 'מדף' });
  updateCollection(c.id, { description: 'שיפוצים' });
  assert.ok(deleteCollection(c.id));
  assert.equal(getItem(it.id), null);
});
