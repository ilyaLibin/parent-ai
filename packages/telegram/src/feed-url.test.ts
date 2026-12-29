import { test } from 'node:test';
import assert from 'node:assert/strict';
import { feedUrl, settingsUrl, ideasUrl, siteUrl } from './feed-url.js';

function withEnv(value: string | undefined, fn: () => void) {
  const old = process.env.FEED_URL;
  if (value === undefined) delete process.env.FEED_URL;
  else process.env.FEED_URL = value;
  try { fn(); } finally {
    if (old === undefined) delete process.env.FEED_URL;
    else process.env.FEED_URL = old;
  }
}

test('https FEED_URL is used', () => withEnv('https://x.y/feed', () => assert.equal(feedUrl(), 'https://x.y/feed')));
test('http FEED_URL is rejected (Telegram needs https)', () => withEnv('http://x', () => assert.equal(feedUrl(), null)));
test('missing FEED_URL', () => withEnv(undefined, () => assert.equal(feedUrl(), null)));
test('garbage FEED_URL', () => withEnv('not a url', () => assert.equal(feedUrl(), null)));

test('settingsUrl uses the FEED_URL origin', () => withEnv('https://brain.x/feed', () => assert.equal(settingsUrl(), 'https://brain.x/settings')));
test('settingsUrl needs https', () => withEnv('http://brain.x/feed', () => assert.equal(settingsUrl(), null)));

test('ideasUrl for the kids feed', () => withEnv('https://brain.x/feed', () => assert.equal(ideasUrl({ kind: 'kids' }), 'https://brain.x/ideas?kind=kids')));
test('ideasUrl for one collection', () => withEnv('https://brain.x/feed', () => assert.equal(ideasUrl({ collectionId: 7 }), 'https://brain.x/ideas?c=7')));
test('ideasUrl needs https', () => withEnv('http://brain.x/feed', () => assert.equal(ideasUrl({ kind: 'kids' }), null)));
test('siteUrl on the feed host', () => withEnv('https://brain.x/feed', () => assert.equal(siteUrl(), 'https://brain.x/site')));
