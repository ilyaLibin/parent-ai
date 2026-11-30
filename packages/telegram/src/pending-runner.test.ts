import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PendingRunner } from './pending-runner.js';

type Item = { url: string };

test('retries every ready reel in order; one failure does not stop the rest', async () => {
  const done: string[] = [];
  const r = new PendingRunner<Item>({
    fetchReady: async () => [{ url: 'a' }, { url: 'b' }, { url: 'c' }],
    retry: async (item) => { if (item.url === 'b') throw new Error('boom'); done.push(item.url); },
  });
  await r.run();
  assert.deepEqual(done, ['a', 'c']);
});

test('a call during a run is not lost: one more pass follows, never two at once', async () => {
  let fetches = 0;
  let active = 0;
  let maxActive = 0;
  let release!: () => void;
  const gate = new Promise<void>((res) => { release = res; });
  const r = new PendingRunner<Item>({
    fetchReady: async () => { fetches++; return fetches === 1 ? [{ url: 'a' }] : []; },
    retry: async () => { active++; maxActive = Math.max(maxActive, active); await gate; active--; },
  });
  const first = r.run();
  await new Promise((res) => setImmediate(res));
  const second = r.run();
  const third = r.run();
  release();
  await Promise.all([first, second, third]);
  assert.equal(fetches, 2);
  assert.equal(maxActive, 1);
});

test('fetch errors are swallowed', async () => {
  const r = new PendingRunner<Item>({ fetchReady: async () => { throw new Error('api down'); }, retry: async () => {} });
  await r.run();
});
