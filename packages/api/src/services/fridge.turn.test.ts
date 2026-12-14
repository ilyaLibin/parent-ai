import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { GenerateContentParameters, GenerateContentResponse } from '@google/genai';
import { getTaskRun } from '@parent-ai/shared';
import { runFridgeTurn, resetSessions, listContext, FridgeTimer, finishFridgeTiming, type FridgeDeps, type ShopItem } from './fridge.service.js';

type Call = { name: string; args?: Record<string, unknown>; id?: string };
const response = (calls: Call[]) => ({
  functionCalls: calls,
  candidates: [{ content: { role: 'model', parts: calls.map((c) => ({ functionCall: c })) } }],
  usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
}) as unknown as GenerateContentResponse;

function fakeDeps(responses: GenerateContentResponse[], opts: { failAdd?: boolean; items?: ShopItem[] } = {}) {
  const requests: GenerateContentParameters[] = [];
  const addedTitles: string[] = [];
  let listCalls = 0;
  const deps: FridgeDeps = {
    async generate(req) {
      requests.push(structuredClone(req));
      const r = responses.shift();
      if (!r) throw new Error('unexpected extra Gemini call');
      return r;
    },
    async listOpen() { listCalls++; return (opts.items ?? [{ id: 'a1', title: 'ביצים' }]).map((i) => ({ ...i })); },
    async add(title) { if (opts.failAdd) throw new Error('Tasks API 503'); addedTitles.push(title); },
    async complete() {},
  };
  return { deps, requests, addedTitles, listCount: () => listCalls };
}

const reply = (speech: string, heard = 'תוסיף חלב') => ({ name: 'reply', args: { heard, speech, expectAnswer: false } });

test('action + reply in one response → exactly one Gemini call, list preloaded into the prompt', async () => {
  resetSessions();
  const f = fakeDeps([response([{ name: 'addShoppingItems', args: { items: [{ name: 'חלב' }, { name: 'ביצים' }] } }, reply('הוספתי חלב.')])]);
  const turn = await runFridgeTurn({ sessionId: 's1', text: 'תוסיף חלב וביצים' }, f.deps);
  assert.equal(f.requests.length, 1);
  assert.equal(turn.speech, 'הוספתי חלב.');
  assert.deepEqual(turn.added, ['חלב']); // eggs already on the list
  assert.deepEqual(f.addedTitles, ['חלב']);
  assert.equal(f.listCount(), 1); // only the preload, no list per action
  const prompt = JSON.stringify(f.requests[0].contents);
  assert.match(prompt, /a1: ביצים/);
  assert.deepEqual((f.requests[0].config as { thinkingConfig?: unknown }).thinkingConfig, { thinkingBudget: 0 });
  // timing step stored on the run
  const steps = JSON.parse(getTaskRun(turn.runId)!.steps_json!);
  const timing = steps.find((s: { timing?: unknown }) => s.timing);
  assert.match(timing.content, /^timing: list \d+ms · gemini#1 \d+ms · tasks\.add \d+ms · total/);
  assert.ok(timing.timing['gemini#1'] >= 0);
});

test('a failed add with the reply in the same response → a second call, speech from the second', async () => {
  resetSessions();
  const f = fakeDeps([
    response([{ name: 'addShoppingItems', args: { items: [{ name: 'חלב' }] } }, reply('הוספתי חלב.')]),
    response([reply('לא הצלחתי להוסיף חלב, נסו שוב.')]),
  ], { failAdd: true });
  const turn = await runFridgeTurn({ sessionId: 's2', text: 'תוסיף חלב' }, f.deps);
  assert.equal(f.requests.length, 2);
  assert.equal(turn.speech, 'לא הצלחתי להוסיף חלב, נסו שוב.');
  assert.deepEqual(turn.added, []);
  // the 2nd request carries the failure and refuses the first reply
  const last = JSON.stringify((f.requests[1].contents as unknown[]).at(-1));
  assert.match(last, /Tasks API 503/);
  assert.match(last, /Not spoken/);
});

test('an action without reply → another round for the reply', async () => {
  resetSessions();
  const f = fakeDeps([
    response([{ name: 'addShoppingItems', args: { items: [{ name: 'לחם' }] } }]),
    response([reply('הוספתי לחם.')]),
  ]);
  const turn = await runFridgeTurn({ sessionId: 's3', text: 'לחם' }, f.deps);
  assert.equal(f.requests.length, 2);
  assert.equal(turn.speech, 'הוספתי לחם.');
});

test('a list that fails to load does not stop the turn', async () => {
  resetSessions();
  const f = fakeDeps([response([reply('לא הבנתי, אפשר לחזור?')])]);
  f.deps.listOpen = async () => { throw new Error('offline'); };
  const turn = await runFridgeTurn({ sessionId: 's4', text: '???' }, f.deps);
  assert.equal(turn.speech, 'לא הבנתי, אפשר לחזור?');
  assert.match(JSON.stringify(f.requests[0].contents), /could not be loaded/);
});

test('listContext and the timer line', () => {
  assert.equal(listContext([]), 'Current shopping list: (empty)');
  const t = new FridgeTimer();
  t.add('gemini', 1200); t.add('gemini', 800); t.add('tts', 1500);
  assert.match(t.line(), /^timing: gemini#1 1200ms · gemini#2 800ms · tts 1500ms · total \d+\.\ds$/);
  assert.equal(t.toJSON()['gemini#2'], 800);
});

test('finishFridgeTiming replaces the timing step with the one that includes TTS', async () => {
  resetSessions();
  const f = fakeDeps([response([reply('ברשימה יש ביצים.', 'מה יש ברשימה')])]);
  const timer = new FridgeTimer();
  const turn = await runFridgeTurn({ sessionId: 's5', text: 'מה יש ברשימה', timer }, f.deps);
  timer.add('tts', 900);
  finishFridgeTiming(turn.runId, turn.steps, timer);
  const steps = JSON.parse(getTaskRun(turn.runId)!.steps_json!) as { timing?: Record<string, number>; content?: string }[];
  const timings = steps.filter((s) => s.timing);
  assert.equal(timings.length, 1);
  assert.equal(timings[0].timing!.tts, 900);
  assert.match(timings[0].content!, /tts 900ms/);
});
