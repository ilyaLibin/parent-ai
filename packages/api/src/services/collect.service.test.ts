import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const tmp = mkdtempSync(join(tmpdir(), 'collect-'));
process.env.FETCH_TMP_DIR = tmp;
process.env.FETCHER_URL = 'http://fetcher.test';
process.env.BROWSER_RUNNER_URL = 'http://runner.test';
process.env.BROWSER_RUNNER_TOKEN = 'T';
process.env.GEMINI_API_KEY = 'test-key';

const { ingestReel, sourceDir } = await import('./collect.service.js');
const { createCollection, createItem, getItem, listItems, findCollectionByName } = await import('@parent-ai/shared');
const { getGeminiClient } = await import('./gemini.service.js');

// Gemini transcribes the audio: one call, the audio inline, no tools.
const geminiCalls: { config?: { tools?: unknown }; contents: { parts: { inlineData?: { mimeType: string } }[] }[] }[] = [];
mock.method(getGeminiClient().models, 'generateContent', async (req: (typeof geminiCalls)[number]) => {
  geminiCalls.push(req);
  return { text: '[0s] hi', usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 5 } };
});

const JOB = 'a'.repeat(32);
let answer = '';
let submitted: { prompt: string; files: { name: string }[] } | null = null;

function fakeFetch(reelId: string) {
  return async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
    if (url.endsWith('/metadata')) {
      mkdirSync(join(tmp, JOB), { recursive: true });
      writeFileSync(join(tmp, JOB, 'cover.jpg'), 'c');
      return json({ jobId: JOB, source: 'instagram', sourceId: reelId, webpageUrl: `https://www.instagram.com/reel/${reelId}/`,
        uploader: 'u', description: 'caption', durationSec: 20, cover: `${JOB}/cover.jpg` });
    }
    if (url.endsWith('/analysis-media')) {
      writeFileSync(join(tmp, JOB, 't-750.jpg'), 'f1');
      writeFileSync(join(tmp, JOB, 't-2250.jpg'), 'f2');
      writeFileSync(join(tmp, JOB, 'audio.mp3'), 'mp3');
      return json({ frames: [{ file: `${JOB}/t-750.jpg`, tSec: 0.8 }, { file: `${JOB}/t-2250.jpg`, tSec: 2.2 }], audio: `${JOB}/audio.mp3` });
    }
    if (url.includes('/jobs/')) return json({ ok: true });
    if (url.endsWith('/analyze')) {
      submitted = JSON.parse(String(init?.body));
      return json({ id: '00000000-0000-0000-0000-000000000001', status: 'queued' }, 201);
    }
    if (url.includes('/analyze/')) return json({ id: 'x', status: 'done', text: answer });
    throw new Error(`unexpected ${url}`);
  };
}

test('new collection from a reel: items, frames copied, merge into an existing item', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const trip = createCollection({ name: 'צפון צ׳כיה', kind: 'trip' });
  const bastei = createItem(trip.id, { type: 'place', title: 'Bastei' });
  answer = JSON.stringify({
    route: 'collection', collection: { id: trip.id }, note: 'מקומות בשוויץ הסקסונית',
    items: [
      { type: 'place', title: 'Pravčická brána', lat: 50.88, lon: 14.28, region: 'Czechia', frames: ['t-2250.jpg'], sourceNote: '0:02' },
      { mergeInto: bastei.id, type: 'place', title: 'Bastei', summary: 'גשר', lat: 50.96, lon: 14.07, frames: ['t-750.jpg'] },
    ],
  });
  const f = mock.method(globalThis, 'fetch', fakeFetch('r1'));
  const p = ingestReel('https://www.instagram.com/reel/r1/?igsh=x', { hint: 'צ׳כיה' });
  for (let i = 0; i < 5; i++) {
    await new Promise((r) => setImmediate(r));
    mock.timers.tick(3_000);
  }
  const r = await p;
  f.mock.restore();
  mock.timers.reset();
  assert.equal(r.route, 'collection');
  if (r.route !== 'collection') return;
  assert.equal(r.added.length, 1);
  assert.equal(r.merged.length, 1);
  assert.equal(getItem(bastei.id)!.summary, 'גשר');
  assert.equal(getItem(bastei.id)!.lat, 50.96);
  assert.deepEqual(submitted!.files.map((x) => x.name).sort(), ['cover.jpg', 't-2250.jpg', 't-750.jpg']);
  assert.match(submitted!.prompt, /\[0s\] hi/);
  assert.equal(geminiCalls.length, 1);
  assert.equal(geminiCalls[0].contents[0].parts[0].inlineData?.mimeType, 'audio/mp3');
  assert.equal(geminiCalls[0].config?.tools, undefined);
  assert.ok(!submitted!.files.some((x) => x.name === 'audio.mp3'), 'Claude gets the frames, not the audio');
  const pr = r.added[0];
  assert.equal(pr.media[0].file, 't-2250.jpg');
  assert.ok(existsSync(join(sourceDir(pr.sources[0].id), 't-2250.jpg')));
  assert.equal(listItems(trip.id).length, 2);

  // the same reel again → duplicate, no new run
  const dup = await ingestReel('https://www.instagram.com/reel/r1/');
  assert.equal(dup.route, 'duplicate');
});

test('a new collection is created; recipe route returns early', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  answer = 'Result:\n' + JSON.stringify({ route: 'collection', collection: { new: { name: 'ציוד קמפינג', kind: 'gear' } }, items: [{ type: 'gear', title: 'Tent' }] });
  let f = mock.method(globalThis, 'fetch', fakeFetch('r2'));
  let p = ingestReel('https://www.instagram.com/reel/r2/');
  for (let i = 0; i < 5; i++) { await new Promise((r) => setImmediate(r)); mock.timers.tick(3_000); }
  const r = await p;
  f.mock.restore();
  assert.equal(r.route, 'collection');
  assert.equal(findCollectionByName('ציוד קמפינג')?.kind, 'gear');
  if (r.route === 'collection') assert.equal(r.added[0].media[0].file, 'cover.jpg', 'no frames chosen → the cover');

  answer = '{"route":"recipe"}';
  f = mock.method(globalThis, 'fetch', fakeFetch('r3'));
  p = ingestReel('https://www.instagram.com/reel/r3/');
  for (let i = 0; i < 5; i++) { await new Promise((r) => setImmediate(r)); mock.timers.tick(3_000); }
  assert.deepEqual(await p, { route: 'recipe' });
  f.mock.restore();
  mock.timers.reset();
  assert.ok(dirname(sourceDir(1)).endsWith(join('collections', 'sources')));
});
