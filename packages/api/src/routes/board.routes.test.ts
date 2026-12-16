import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createCronJob, createTaskRun, completeTaskRun, createHunt, updateHunt, createHuntRun, updateHuntRun, addHuntPrices, upsertHuntListing,
} from '@parent-ai/shared';
import { boardRoutes } from './board.routes.js';
import { describeSchedule, nextRun, limitResetText, type Board } from '../services/board.service.js';
import type { RunnerDevSession, RunnerOtherSession } from '../services/browser-runner.client.js';

// Wed 16 Dec 2026, 12:00 Israel time (UTC+2).
const NOW = Date.UTC(2026, 11, 16, 10, 0);
const H = 3600_000;

function dev(id: number, patch: Partial<RunnerDevSession>): RunnerDevSession {
  return {
    id, sessionId: `0000000${id}-0000-0000-0000-000000000000`.slice(-36), title: `session ${id}`, prompt: `do thing ${id}`, status: 'idle',
    stuck: false, merged: false, branch: `mcp/session-${id}`, lastText: null, error: null, lastActivityAt: NOW - H,
    turns: 3, costUsd: 0.5, createdAt: NOW - 5 * H, updatedAt: NOW - H, lastActivity: { at: NOW - H, kind: 'text', text: 'hi' },
    night: false, notBefore: null, startsAt: null, limitHits: 0, lastLimitAt: null, ...patch,
  };
}

const SESSIONS: RunnerDevSession[] = [
  dev(1, { status: 'queued', startsAt: NOW }),
  dev(2, { status: 'queued', night: true, startsAt: Date.UTC(2026, 11, 16, 22, 0) }),
  dev(3, { status: 'running', stuck: true }),
  dev(4, { status: 'idle', lastText: '## Done.\n**Branch** `mcp/session-4` pushed.\nTests pass.\nMore detail here.' }),
  dev(5, { status: 'idle', merged: true, lastText: 'merged' }),
  dev(6, { status: 'queued', notBefore: NOW + 2 * H, startsAt: NOW + 2 * H, limitHits: 1, lastLimitAt: NOW - 30 * 60_000, error: 'usage limit hit — resumes on its own' }),
  dev(7, { status: 'failed', error: "You've hit your 5-hour limit · resets 10:40pm (Asia/Jerusalem)", updatedAt: NOW - 3 * H }),
  dev(8, { status: 'failed', error: 'interrupted by a runner restart — send a message to continue' }),
  dev(9, { status: 'stopped' }),
  dev(10, { status: 'idle', merged: true, updatedAt: NOW - 10 * 24 * H }), // done long ago: off the board
];

const OTHERS: RunnerOtherSession[] = [
  { sessionId: 'aaaaaaaa-0000-0000-0000-000000000001', project: '-Users-me-Dev-x', cwd: '/Users/me/Dev/x', branch: 'main', updatedAt: NOW - H, state: 'tool_pending', lastPrompt: 'fix the build', lastReply: null, lastTool: 'Bash: npm test' },
  { sessionId: 'aaaaaaaa-0000-0000-0000-000000000002', project: '-Users-me-browser-agent', cwd: '/Users/me/browser-agent', branch: 'HEAD', updatedAt: NOW - H, state: 'replied', lastPrompt: '# Scheduled price check', lastReply: 'ok', lastTool: null },
  { sessionId: 'aaaaaaaa-0000-0000-0000-000000000003', project: '-Users-me-Dev-y', cwd: '/Users/me/Dev/y', branch: null, updatedAt: NOW - 3 * 24 * H, state: 'replied', lastPrompt: 'old', lastReply: 'old', lastTool: null },
];

const app = (over: Parameters<typeof boardRoutes>[0] = {}) => boardRoutes({
  now: NOW,
  runnerConfigured: () => true,
  devSessions: async () => ({ sessions: SESSIONS, otherSessions: OTHERS }),
  browserTasks: async () => [
    { id: 41, status: 'running', prompt: '# Scheduled price check: Prague\nmore', silent: true, createdAt: NOW - H, updatedAt: NOW - 60_000 },
    { id: 42, status: 'waiting_login', prompt: 'order pizza', createdAt: NOW - H, updatedAt: NOW - 60_000 },
  ],
  ...over,
});

test('GET /board: sessions go to the right column with the reason on the card', async () => {
  const res = await app().request('/board');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const b = (await res.json()) as Board;
  assert.equal(b.sessions.available, true);
  const by = Object.fromEntries(b.sessions.items.map((s) => [s.key, s]));
  assert.deepEqual([by['1'].column, by['1'].reason], ['queued', null]);
  assert.deepEqual([by['2'].column, by['2'].reason], ['tonight', 'night']);
  assert.deepEqual([by['3'].column, by['3'].reason], ['running', 'stuck']);
  assert.deepEqual([by['4'].column, by['4'].reason], ['waiting', 'replied']);
  assert.equal(by['4'].preview, 'Done.\nBranch mcp/session-4 pushed.\nTests pass.', 'markdown markers dropped');
  assert.deepEqual([by['5'].column, by['5'].reason], ['done', 'merged']);
  assert.deepEqual([by['6'].column, by['6'].reason, by['6'].resetAt], ['waiting', 'usage-limit', NOW + 2 * H]);
  assert.deepEqual([by['7'].column, by['7'].reason, by['7'].limitText], ['waiting', 'usage-limit', 'resets 10:40pm (Asia/Jerusalem)']);
  assert.deepEqual([by['8'].column, by['8'].reason], ['failed', 'interrupted']);
  assert.deepEqual([by['9'].column, by['9'].reason], ['failed', 'stopped']);
  assert.equal(by['10'], undefined, 'finished more than a week ago');
  // A queued card without a reply shows its prompt.
  assert.equal(by['1'].preview, 'do thing 1');
  // Local sessions: only recent, not browser-agent runs; a pending tool may be a permission prompt.
  const local = b.sessions.items.filter((s) => s.source === 'local');
  assert.equal(local.length, 1);
  assert.deepEqual([local[0].column, local[0].reason, local[0].title, local[0].project], ['waiting', 'needs-approval', 'fix the build', 'Dev/x']);
  // Usage: the newest hit within a day, with its reset time.
  assert.deepEqual(b.usage && [b.usage.sessionKey, b.usage.resetAt], ['6', NOW + 2 * H]);
  // Browser strip: first prompt line without the markdown heading.
  assert.deepEqual(b.browser.tasks.map((t) => [t.id, t.status, t.title, t.silent]), [[41, 'running', 'Scheduled price check: Prague', true], [42, 'waiting_login', 'order pizza', false]]);
});

test('GET /board: runner down or not configured → sessions/browser unavailable, recurring still there', async () => {
  createCronJob({ name: 'board-test-down', schedule: '0 7 * * *', prompt: 'x', enabled: true });
  const down = await (await app({ devSessions: async () => { throw new Error('connect ECONNREFUSED'); }, browserTasks: async () => { throw new Error('boom'); } }).request('/board')).json() as Board;
  assert.deepEqual([down.sessions.available, down.browser.available, down.usage], [false, false, null]);
  assert.match(down.sessions.error ?? '', /ECONNREFUSED/);
  assert.ok(down.recurring.some((r) => r.name === 'board-test-down'));
  const off = await (await app({ runnerConfigured: () => false }).request('/board')).json() as Board;
  assert.match(off.sessions.error ?? '', /not configured/);
});

test('GET /board: recurring jobs with schedule in words, next run (Israel time), last run status and link', async () => {
  const daily = createCronJob({ name: 'Daily Reminders', schedule: '0 7 * * 0-5', prompt: 'remind', enabled: true });
  const r1 = createTaskRun({ task_id: daily.id, started_at: NOW - 30 * H });
  completeTaskRun(r1, { completed_at: NOW - 30 * H + 5000, success: true });
  const r2 = createTaskRun({ task_id: daily.id, started_at: NOW - 6 * H });
  completeTaskRun(r2, { completed_at: NOW - 6 * H + 5000, success: false, error: 'Gemini 503\nretry later' });
  const off = createCronJob({ name: 'Old summary', schedule: '0 16 * * 0-4', prompt: 'x', enabled: false });
  createCronJob({ name: 'placeholder-import', schedule: '', prompt: null, enabled: false });

  const flights = createHunt({ slug: 'board-flights', name: 'Flights to Prague', brief: 'b', skill: 's', kind: 'price', intervalDays: 1 });
  const fJob = createCronJob({ name: 'hunt: Flights to Prague', schedule: '30 0 * * *', endpoint: `/hunts/${flights.id}/run`, enabled: true });
  updateHunt(flights.id, { cronJobId: fJob.id });
  const run = createHuntRun({ huntId: flights.id, trigger: 'cron', status: 'running', now: NOW - 10 * H });
  updateHuntRun(run.id, { status: 'done', finishedAt: NOW - 9 * H });
  const offer = { label: null, stops: 0, url: 'https://x.test/a', source: 'x', note: null, currency: 'ILS', complete: true };
  addHuntPrices(flights.id, run.id - 1, [{ ...offer, optionKey: 'LY:TLV-PRG', airline: 'LY', route: 'TLV-PRG', departDate: '2027-08-20', returnDate: '2027-08-30', total: 9800 }], NOW - 40 * H);
  addHuntPrices(flights.id, run.id, [
    { ...offer, optionKey: 'LY:TLV-PRG', airline: 'LY', route: 'TLV-PRG', departDate: '2027-08-20', returnDate: '2027-08-30', total: 10400 },
    { ...offer, optionKey: 'W6:TLV-PRG', airline: 'W6', route: 'TLV-PRG', departDate: null, returnDate: null, total: 5000, complete: false },
  ], NOW - 9 * H);

  const yard = createHunt({ slug: 'board-yard', name: 'Lumber yard', brief: 'b', skill: 's' });
  const yRun = createHuntRun({ huntId: yard.id, trigger: 'cron', status: 'skipped', error: 'previous still running', now: NOW - 2 * H });
  upsertHuntListing(yard.id, yRun.id, { url: 'https://y.test/1', title: 'Yard in Haifa', price: '₪2M', location: 'Haifa', verdict: 'maybe' });
  upsertHuntListing(yard.id, yRun.id, { url: 'https://y.test/2', title: 'Shop', verdict: 'rejected' });

  const b = (await (await app().request('/board')).json()) as Board;
  const row = (name: string) => b.recurring.find((r) => r.name === name)!;
  assert.equal(b.recurring.find((r) => r.name === 'placeholder-import'), undefined, 'no schedule = not recurring');
  assert.equal(b.recurring.find((r) => r.name === 'hunt: Flights to Prague'), undefined, "a hunt's cron row is the hunt's row");

  const d = row('Daily Reminders');
  assert.equal(d.kind, 'task');
  assert.equal(d.scheduleText, 'At 07:00, Sunday through Friday');
  assert.equal(d.nextRunAt, Date.UTC(2026, 11, 17, 5, 0), 'Thu 07:00 Israel time');
  assert.deepEqual([d.lastRun?.status, d.lastRun?.id, d.lastRun?.href, d.lastRun?.error], ['failed', r2, `/tasks/${daily.id}/runs/${r2}`, 'Gemini 503\nretry later']);
  const o = row('Old summary');
  assert.deepEqual([o.enabled, o.nextRunAt, o.lastRun], [false, null, null]);
  assert.equal(o.id, off.id);

  const f = row('Flights to Prague');
  assert.equal(f.kind, 'hunt');
  assert.equal(f.schedule, '30 0 * * *');
  assert.equal(f.nextRunAt, Date.UTC(2026, 11, 16, 22, 30), '00:30 tonight, Israel time');
  assert.deepEqual([f.lastRun?.status, f.lastRun?.href], ['ok', `hunt-run:${run.id}`]);
  assert.equal(f.hunt?.best, '₪9,800 lowest', 'the lowest complete price ever, the incomplete ₪5,000 is not compared');
  assert.equal(f.hunt?.detail, 'LY · TLV-PRG · 2027-08-20 → 2027-08-30 — latest ₪10,400');
  assert.equal(f.hunt?.huntKind, 'price');

  const y = row('Lumber yard');
  assert.deepEqual([y.enabled, y.nextRunAt, y.schedule, y.scheduleText], [false, null, null, 'manual only'], 'no cron row');
  assert.deepEqual([y.lastRun?.status, y.hunt?.best, y.hunt?.bestUrl], ['skipped', 'Yard in Haifa — ₪2M', 'https://y.test/1']);
  assert.equal(y.hunt?.detail, 'Haifa · 0 match · 1 maybe · 2 seen');
  // Enabled rows first, soonest first.
  const enabled = b.recurring.filter((r) => r.enabled).map((r) => r.nextRunAt!);
  assert.deepEqual(enabled, [...enabled].sort((a, z) => a - z));
  const flags = b.recurring.map((r) => r.enabled);
  assert.deepEqual(flags, [...flags].sort((a, z) => Number(z) - Number(a)));
});

test('GET /board/sessions/:key: full reply and newest activity first; bad key, unknown, runner error', async () => {
  const activity = Array.from({ length: 30 }, (_, i) => ({ at: NOW - (30 - i) * 1000, kind: 'tool', text: `step ${i}` }));
  const routes = app({
    devSession: async (key) => key === '4' ? { id: 4, status: 'idle', lastText: 'full reply', prompt: 'p'.repeat(5000), activity } : null,
  });
  const ok = await routes.request('/board/sessions/4');
  assert.equal(ok.status, 200);
  const s = await ok.json() as { lastText: string; prompt: string; activity: { text: string }[] };
  assert.equal(s.lastText, 'full reply');
  assert.equal(s.prompt.length, 4000);
  assert.equal(s.activity.length, 25);
  assert.equal(s.activity[0].text, 'step 29');
  assert.equal((await routes.request('/board/sessions/99')).status, 404);
  assert.equal((await routes.request('/board/sessions/..%2Fx')).status, 400);
  const broken = app({ devSession: async () => { throw new Error('runner 500'); } });
  assert.equal((await broken.request('/board/sessions/4')).status, 502);
  assert.equal((await app({ runnerConfigured: () => false }).request('/board/sessions/4')).status, 503);
});

test('schedule helpers: words, next run in Israel time (winter, UTC+2), usage-limit text', () => {
  assert.equal(describeSchedule('30 1 * * 0'), 'At 01:30, only on Sunday');
  assert.equal(describeSchedule(''), 'manual only');
  assert.equal(describeSchedule('nope'), 'nope');
  assert.equal(nextRun('30 1 * * 0', NOW), Date.UTC(2026, 11, 19, 23, 30), 'Sun 20 Dec 01:30 Israel = Sat 23:30 UTC');
  assert.equal(nextRun('bad cron', NOW), null);
  assert.equal(limitResetText('Claude AI usage limit reached|1797460000'), 'usage limit hit');
  assert.equal(limitResetText('all good'), null);
});
