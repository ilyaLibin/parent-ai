import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, type JsonWebKey } from 'node:crypto';
import { boardRoutes, PRESETS } from './board.routes.js';
import { classifyReply, limitResetText, type Board } from '../services/board.service.js';
import { accessVerifier } from '../services/cf-access.js';
import type { RunnerDevSession, RunnerOtherSession } from '../services/browser-runner.client.js';

// Wed 16 Dec 2026, 12:00 Israel time.
const NOW = Date.UTC(2026, 11, 16, 10, 0);
const H = 3600_000;

// --- a fake Cloudflare Access team -----------------------------------------------------------

const TEAM = 'team.cloudflareaccess.com';
const AUD = 'aud-brain';
const ORIGIN = 'https://brain.chia.so';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...(publicKey.export({ format: 'jwk' }) as JsonWebKey), kid: 'k1', alg: 'RS256' } as JsonWebKey;
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');

function jwt(claims: Record<string, unknown> = {}, opts: { kid?: string; alg?: string; key?: typeof privateKey } = {}): string {
  const head = b64({ alg: opts.alg ?? 'RS256', kid: opts.kid ?? 'k1' });
  const body = b64({ iss: `https://${TEAM}`, aud: [AUD], exp: Math.floor(NOW / 1000) + 600, iat: Math.floor(NOW / 1000), email: 'owner@example.com', type: 'app', ...claims });
  const sig = sign('RSA-SHA256', Buffer.from(`${head}.${body}`), opts.key ?? privateKey).toString('base64url');
  return `${head}.${body}.${sig}`;
}

const verify = accessVerifier({ teamDomain: TEAM, aud: AUD, fetchKeys: async () => [jwk], now: () => NOW });

// --- fake runner -----------------------------------------------------------------------------

function dev(id: number, patch: Partial<RunnerDevSession>): RunnerDevSession {
  return {
    id, sessionId: `00000000-0000-0000-0000-0000000000${String(id).padStart(2, '0')}`, title: `session ${id}`, prompt: `do thing ${id}`, status: 'idle',
    stuck: false, merged: false, branch: `mcp/session-${id}`, lastText: null, error: null, lastActivityAt: NOW - H,
    turns: 3, costUsd: 0.5, createdAt: NOW - 5 * H, updatedAt: NOW - H, lastActivity: { at: NOW - H, kind: 'text', text: 'hi' },
    night: false, notBefore: null, startsAt: null, limitHits: 0, lastLimitAt: null, ...patch,
  };
}

const LONG_HEAD = 'x'.repeat(700);
const SESSIONS: RunnerDevSession[] = [
  dev(1, { status: 'queued', startsAt: NOW }),
  dev(2, { status: 'queued', night: true, startsAt: Date.UTC(2026, 11, 16, 22, 0) }),
  dev(3, { status: 'running', stuck: true }),
  dev(4, { status: 'idle', lastText: '## Done.\n**Branch** `mcp/session-4` pushed.\nTests pass.\n\n**Need from you:** nothing.' }),
  dev(5, { status: 'idle', merged: true, lastText: 'merged' }),
  dev(6, { status: 'queued', notBefore: NOW + 2 * H, startsAt: NOW + 2 * H, limitHits: 1, lastLimitAt: NOW - 30 * 60_000, error: 'usage limit hit — resumes on its own' }),
  dev(7, { status: 'failed', error: "You've hit your 5-hour limit · resets 10:40pm (Asia/Jerusalem)", updatedAt: NOW - 3 * H }),
  dev(8, { status: 'failed', error: 'npm test exited 1' }),
  dev(9, { status: 'stopped' }),
  dev(10, { status: 'idle', merged: true, updatedAt: NOW - 10 * 24 * H }),
  // The question is past the list's 600 chars: the board reads the full reply.
  dev(11, { status: 'idle', lastText: `${LONG_HEAD.slice(0, 600)}` }),
  dev(12, { status: 'idle', lastText: 'All built and tested on the branch.\n\n**Deploy (when you approve):** merge to main and ./deploy.sh api.' }),
  dev(13, { status: 'idle', lastText: 'Done, report attached.' }),
  // Worktree and branch deleted on purpose (cleaned up by another session): done, whatever the last reply was.
  dev(14, { status: 'failed', workGone: true, error: "You've hit your 5-hour limit · resets 10:40pm (Asia/Jerusalem)" }),
  dev(15, { status: 'idle', workGone: true, lastText: 'Ready. Approve merge + deploy?' }),
];
const FULL: Record<string, string> = { '11': `${LONG_HEAD}\n\nShould I also delete the old hunt rows?` };

const OTHERS: RunnerOtherSession[] = [
  { sessionId: 'aaaaaaaa-0000-0000-0000-000000000001', project: '-Users-me-Dev-x', cwd: '/Users/me/Dev/x', branch: 'main', updatedAt: NOW - H, state: 'tool_pending', lastPrompt: 'fix the build', lastReply: null, lastTool: 'Bash: npm test' },
  { sessionId: 'aaaaaaaa-0000-0000-0000-000000000002', project: '-Users-me-browser-agent', cwd: '/Users/me/browser-agent', branch: 'HEAD', updatedAt: NOW - H, state: 'replied', lastPrompt: '# Scheduled price check', lastReply: 'ok', lastTool: null },
];

function app(over: Parameters<typeof boardRoutes>[0] = {}) {
  const calls: { kind: string; id: number; text?: string }[] = [];
  const routes = boardRoutes({
    now: NOW,
    verify,
    origins: [ORIGIN],
    runnerConfigured: () => true,
    devSessions: async () => ({ sessions: SESSIONS, otherSessions: OTHERS }),
    devSession: async (key) => (FULL[key] ? { id: Number(key), lastText: FULL[key] } : null),
    browserTasks: async () => [{ id: 41, status: 'running', prompt: '# Scheduled price check: Prague\nmore', silent: true, createdAt: NOW - H, updatedAt: NOW - 60_000 }],
    message: async (id, text) => (calls.push({ kind: 'message', id, text }), { status: id === 99 ? 409 : 200, body: id === 99 ? { error: 'the session is still working' } : { id, status: 'queued' } }),
    stop: async (id) => (calls.push({ kind: 'stop', id }), { status: 200, body: { id, status: 'stopped', updatedAt: NOW } }),
    ...over,
  });
  return { routes, calls };
}

const post = (path: string, body: unknown, headers: Record<string, string> = {}) => ({
  method: 'POST', body: JSON.stringify(body),
  headers: { 'content-type': 'application/json', origin: ORIGIN, 'cf-access-jwt-assertion': jwt(), ...headers },
});

const cards = async (routes: ReturnType<typeof app>['routes'], headers: Record<string, string> = {}) => {
  const b = (await (await routes.request('/board', { headers })).json()) as Board & { actions: { enabled: boolean; reason: string | null } };
  return { b, by: Object.fromEntries(b.sessions.items.map((s) => [s.key, s])) };
};

test('GET /board: columns — needs you only for questions/approvals/decisions/failures; usage limit waits; reports are done', async () => {
  const { routes } = app();
  const { b, by } = await cards(routes);
  const col = (k: string) => [by[k].column, by[k].reason];
  assert.deepEqual(col('1'), ['queued', null]);
  assert.deepEqual(col('2'), ['tonight', 'night']);
  assert.deepEqual(col('3'), ['running', 'stuck']);
  assert.deepEqual(col('4'), ['done', 'reported-done'], '"Need from you: nothing" is done');
  assert.equal(by['4'].preview, 'Done.\nBranch mcp/session-4 pushed.\nTests pass.');
  assert.deepEqual(col('5'), ['done', 'merged']);
  assert.deepEqual([...col('6'), by['6'].resetAt], ['waiting', 'usage-limit', NOW + 2 * H], 'the usage limit waits, it is not "needs you"');
  assert.deepEqual(col('7'), ['needs', 'failed'], 'an old limit failure needs a message to continue');
  assert.match(by['7'].need!, /usage limit \(resets 10:40pm/);
  assert.deepEqual([...col('8'), by['8'].need], ['needs', 'failed', 'failed: npm test exited 1']);
  assert.deepEqual(col('9'), ['done', 'stopped']);
  assert.equal(by['10'], undefined, 'done more than a week ago');
  assert.deepEqual([...col('11'), by['11'].need], ['needs', 'question', 'asks: Should I also delete the old hunt rows?'], 'question read from the full reply');
  assert.deepEqual([...col('12'), by['12'].approveMerge], ['needs', 'approval', true]);
  assert.match(by['12'].need!, /^Deploy \(when you approve\): merge to main/, 'no doubled "approve:"');
  assert.deepEqual(col('13'), ['done', 'reported-done']);
  assert.deepEqual([...col('14'), by['14'].need], ['done', 'cleaned-up', null], 'work deleted: not "needs you"');
  assert.deepEqual([...col('15'), by['15'].approveMerge], ['done', 'cleaned-up', false], 'nothing left to approve');
  assert.deepEqual([by['12'].canMessage, by['3'].canMessage, by['3'].canStop], [true, false, true]);
  const local = b.sessions.items.filter((s) => s.source === 'local');
  assert.deepEqual(local.map((l) => [l.column, l.reason, l.canMessage]), [['needs', 'permission', false]], 'browser-agent runs are left out');
  assert.deepEqual(b.usage && [b.usage.sessionKey, b.usage.resetAt], ['6', NOW + 2 * H]);
  assert.deepEqual(b.browser.tasks.map((t) => t.title), ['Scheduled price check: Prague']);
  assert.equal('recurring' in b, false, 'no recurring table on the board');
});

test('GET /board: actions enabled only with a valid Access JWT (LAN = read-only)', async () => {
  const { routes } = app();
  assert.deepEqual((await cards(routes)).b.actions.enabled, false);
  assert.match((await cards(routes)).b.actions.reason!, /no Cloudflare Access token/);
  assert.equal((await cards(routes, { 'cf-access-jwt-assertion': jwt() })).b.actions.enabled, true);
  assert.equal((await cards(routes, { cookie: `x=1; CF_Authorization=${jwt()}` })).b.actions.enabled, true, 'the Access cookie works too');
  assert.equal((await cards(routes, { 'cf-access-jwt-assertion': jwt({ aud: ['other-app'] }) })).b.actions.enabled, false);
});

test('actions are refused without a valid Access JWT, from another origin, or without a JSON body', async () => {
  const { routes, calls } = app();
  const msg = '/board/sessions/12/message';
  const expectStatus = async (init: RequestInit, status: number, re?: RegExp) => {
    const res = await routes.request(msg, init);
    assert.equal(res.status, status, JSON.stringify(init.headers));
    if (re) assert.match(((await res.json()) as { error: string }).error, re);
  };
  // Straight on the LAN: no JWT at all.
  await expectStatus({ method: 'POST', body: '{"text":"hi"}', headers: { 'content-type': 'application/json', origin: 'https://brain.local' } }, 401, /no Cloudflare Access token/);
  await expectStatus(post(msg, { text: 'hi' }, { 'cf-access-jwt-assertion': 'garbage' }), 401, /malformed/);
  await expectStatus(post(msg, { text: 'hi' }, { 'cf-access-jwt-assertion': jwt({}, { key: other.privateKey }) }), 401, /bad signature/);
  await expectStatus(post(msg, { text: 'hi' }, { 'cf-access-jwt-assertion': jwt({}, { kid: 'nope' }) }), 401, /unknown signing key/);
  await expectStatus(post(msg, { text: 'hi' }, { 'cf-access-jwt-assertion': jwt({}, { alg: 'HS256' }) }), 401, /algorithm/);
  await expectStatus(post(msg, { text: 'hi' }, { 'cf-access-jwt-assertion': jwt({ aud: ['other-app'] }) }), 401, /wrong audience/);
  await expectStatus(post(msg, { text: 'hi' }, { 'cf-access-jwt-assertion': jwt({ iss: 'https://evil.cloudflareaccess.com' }) }), 401, /wrong issuer/);
  await expectStatus(post(msg, { text: 'hi' }, { 'cf-access-jwt-assertion': jwt({ exp: Math.floor(NOW / 1000) - 3600 }) }), 401, /expired/);
  await expectStatus(post(msg, { text: 'hi' }, { 'cf-access-jwt-assertion': jwt({ nbf: Math.floor(NOW / 1000) + 3600 }) }), 401, /not valid yet/);
  // A valid JWT but not from the board page (CSRF).
  await expectStatus(post(msg, { text: 'hi' }, { origin: 'https://evil.example' }), 403, /cross-origin/);
  const noOrigin = post(msg, { text: 'hi' });
  delete (noOrigin.headers as Record<string, string>).origin;
  await expectStatus(noOrigin, 403, /cross-origin/);
  await expectStatus(post(msg, { text: 'hi' }, { 'sec-fetch-site': 'cross-site' }), 403, /cross-site/);
  await expectStatus(post(msg, { text: 'hi' }, { 'content-type': 'text/plain' }), 415);
  // Same for stop / archive / unarchive.
  for (const p of ['/board/sessions/12/stop', '/board/sessions/12/archive', '/board/sessions/12/unarchive']) {
    assert.equal((await routes.request(p, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json', origin: ORIGIN } })).status, 401, p);
    assert.equal((await routes.request(p, post(p, {}, { origin: 'https://evil.example' }))).status, 403, p);
  }
  assert.equal(calls.length, 0, 'nothing reached the runner');
});

test('message: text or preset goes to the runner session; bad input refused; busy passes 409', async () => {
  const { routes, calls } = app();
  const ok = await routes.request('/board/sessions/12/message', post('/x', { preset: 'approve-merge-deploy' }));
  assert.equal(ok.status, 200);
  assert.deepEqual(calls.at(-1), { kind: 'message', id: 12, text: PRESETS['approve-merge-deploy'] });
  assert.match(PRESETS['approve-merge-deploy'], /merge to main, deploy \(browser-runner detached only when no session is running, with a rollback point\), then delete your worktree and branch/);
  assert.equal((await routes.request('/board/sessions/11/message', post('/x', { text: '  yes, delete them  ' }))).status, 200);
  assert.deepEqual(calls.at(-1), { kind: 'message', id: 11, text: 'yes, delete them' });
  assert.equal((await routes.request('/board/sessions/11/message', post('/x', { text: '' }))).status, 400);
  assert.equal((await routes.request('/board/sessions/11/message', post('/x', { preset: 'rm-rf' }))).status, 400);
  assert.equal((await routes.request('/board/sessions/11/message', post('/x', { text: 'y'.repeat(4001) }))).status, 413);
  assert.equal((await routes.request(`/board/sessions/${OTHERS[0].sessionId}/message`, post('/x', { text: 'hi' }))).status, 400, 'local sessions are read-only');
  assert.equal((await routes.request('/board/sessions/99/message', post('/x', { text: 'hi' }))).status, 409);
});

test('archive moves a card to Done until the session changes; stop stops and archives', async () => {
  const { routes, calls } = app();
  assert.equal((await cards(routes)).by['8'].column, 'needs');
  assert.equal((await routes.request('/board/sessions/8/archive', post('/x', { note: 'kept on branch' }))).status, 200);
  let { by } = await cards(routes);
  assert.deepEqual([by['8'].column, by['8'].reason, by['8'].need, by['8'].archived], ['done', 'archived', 'kept on branch', true]);
  assert.equal((await routes.request('/board/sessions/8/unarchive', post('/x', {}))).status, 200);
  assert.equal((await cards(routes)).by['8'].column, 'needs');
  // A message un-archives (the session works again).
  await routes.request('/board/sessions/12/archive', post('/x', {}));
  await routes.request('/board/sessions/12/message', post('/x', { text: 'go' }));
  assert.equal((await cards(routes)).by['12'].column, 'needs');
  // Stop: the runner stops it, and it goes to Done.
  assert.equal((await routes.request('/board/sessions/11/stop', post('/x', {}))).status, 200);
  assert.deepEqual(calls.at(-1), { kind: 'stop', id: 11 });
  ({ by } = await cards(routes));
  assert.deepEqual([by['11'].column, by['11'].reason], ['done', 'archived']);
  // Newer activity than the archive brings a card back.
  const later = app({ devSessions: async () => ({ sessions: SESSIONS.map((s) => s.id === 11 ? { ...s, updatedAt: NOW + 10 * 60_000 } : s), otherSessions: [] }) });
  assert.equal((await cards(later.routes)).by['11'].column, 'needs');
});

test('GET /board/sessions/:key: full reply and newest activity first; bad key, unknown, runner error', async () => {
  const activity = Array.from({ length: 30 }, (_, i) => ({ at: NOW - (30 - i) * 1000, kind: 'tool', text: `step ${i}` }));
  const { routes } = app({ devSession: async (key) => key === '4' ? { id: 4, lastText: 'full reply', prompt: 'p'.repeat(5000), activity } : null });
  const s = await (await routes.request('/board/sessions/4')).json() as { lastText: string; prompt: string; activity: { text: string }[] };
  assert.deepEqual([s.lastText, s.prompt.length, s.activity.length, s.activity[0].text], ['full reply', 4000, 25, 'step 29']);
  assert.equal((await routes.request('/board/sessions/98')).status, 404);
  assert.equal((await routes.request('/board/sessions/..%2Fx')).status, 400);
  assert.equal((await app({ devSession: async () => { throw new Error('x'); } }).routes.request('/board/sessions/4')).status, 502);
  assert.equal((await app({ runnerConfigured: () => false }).routes.request('/board/sessions/4')).status, 503);
});

test('runner down → sessions unavailable, the page still loads', async () => {
  const { routes } = app({ devSessions: async () => { throw new Error('connect ECONNREFUSED'); }, browserTasks: async () => { throw new Error('boom'); } });
  const { b } = await cards(routes);
  assert.deepEqual([b.sessions.available, b.browser.available, b.usage], [false, false, null]);
});

test('classifyReply: real report endings', () => {
  const k = (t: string) => classifyReply(t).kind;
  assert.equal(k('**Need from you:** nothing. Just check the Telegram message from the runner deploy.'), null);
  assert.equal(k('**ממתין להחלטה שלך:** אם תאשר, אתחיל בתיקונים C1–C3 ו־H1.'), 'approval');
  assert.equal(k('**Deploy (צריך את האישור הנפרד), לפי הסדר:**\n1. ./deploy.sh browser-runner'), 'approval');
  assert.equal(classifyReply('**Deploy (כשתאשר)**\n- api changes only').approveMerge, true);
  assert.equal(k('Which of the two layouts do you prefer?'), 'question');
  assert.equal(k('See https://example.com/?q=1 and `a ? b : c` for details.'), null, 'no question in URLs or code');
  assert.equal(k('הכל מוכן. מוזג ל-main ונפרס.'), null);
  assert.equal(k('Waiting for your decision on the schema.'), 'decision');
  assert.equal(limitResetText('Claude AI usage limit reached|1797460000'), 'usage limit hit');
});
