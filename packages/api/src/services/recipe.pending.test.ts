import { test } from 'node:test';
import assert from 'node:assert/strict';
import { listPendingImports } from '@parent-ai/shared';
import { trackPending, withReadiness } from './recipe.pending.js';

const URL1 = 'https://www.instagram.com/reel/PEND1/';

test('a session error keeps the reel waiting; any other outcome clears it', () => {
  assert.equal(trackPending({ url: URL1, force: false, chatId: 7, error: 'login_required', site: 'instagram' }), true);
  assert.equal(trackPending({ url: URL1, force: false, chatId: 7, error: 'relogin_started', site: 'instagram' }), true);
  assert.equal(listPendingImports().filter((p) => p.url === URL1).length, 1);
  assert.equal(trackPending({ url: URL1, force: false, chatId: 7, error: 'not_a_recipe', site: 'instagram' }), false);
  assert.equal(listPendingImports().some((p) => p.url === URL1), false);
  trackPending({ url: URL1, force: false, chatId: 7, error: 'checkpoint', site: 'instagram' });
  assert.equal(trackPending({ url: URL1, force: false, chatId: 7 }), false); // success
  assert.equal(listPendingImports().some((p) => p.url === URL1), false);
});

test('a session error without a site is not kept (nothing could ever mark it ready)', () => {
  assert.equal(trackPending({ url: 'https://x/reel/1', force: false, chatId: null, error: 'login_required' }), false);
});

test('ready = cookies saved after the last try', () => {
  const rows = [
    { url: 'a', force: false, chatId: 1, site: 'instagram', error: 'login_required', createdAt: 1000, triedAt: 5_000 },
    { url: 'b', force: false, chatId: 1, site: 'instagram', error: 'login_required', createdAt: 1000, triedAt: 9_000 },
    { url: 'c', force: false, chatId: 1, site: 'facebook', error: 'login_required', createdAt: 1000, triedAt: 1_000 },
  ];
  const out = withReadiness(rows, { instagram: { savedAt: 6 }, facebook: { savedAt: null } });
  assert.deepEqual(out.map((r) => [r.url, r.ready]), [['a', true], ['b', false], ['c', false]]);
  assert.deepEqual(withReadiness(rows, null).map((r) => r.ready), [false, false, false]);
});

test('the try time is when the attempt started, so cookies saved during it count', () => {
  const url = 'https://www.instagram.com/reel/PEND2/';
  trackPending({ url, force: false, chatId: 7, error: 'login_required', site: 'instagram', startedAt: 10_000 });
  const row = listPendingImports().find((p) => p.url === url)!;
  assert.equal(row.triedAt, 10_000);
  // cookies saved at 10.5 s, while that attempt ran
  assert.equal(withReadiness([row], { instagram: { savedAt: 10.5 } })[0].ready, true);
});

test('a temporary error keeps a waiting reel (until the next login save) but never adds one', () => {
  const url = 'https://www.instagram.com/reel/PEND3/';
  trackPending({ url, force: false, chatId: 7, error: 'login_required', site: 'instagram', startedAt: 1_000 });
  for (const error of ['fetcher_down', 'rate_limited', 'unexpected']) {
    assert.equal(trackPending({ url, force: false, chatId: 7, error, site: 'instagram', startedAt: 5_000 }), true);
  }
  const row = listPendingImports().find((p) => p.url === url)!;
  assert.equal(row.triedAt, 5_000); // not ready again until newer cookies: no retry loop
  assert.equal(row.error, 'login_required');
  const other = 'https://www.instagram.com/reel/NEVER/';
  assert.equal(trackPending({ url: other, force: false, chatId: 7, error: 'fetcher_down', site: 'instagram' }), false);
  assert.equal(listPendingImports().some((p) => p.url === other), false);
});
