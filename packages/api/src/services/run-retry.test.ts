import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, type JsonWebKey } from 'node:crypto';
import { createCronJob, getCronJobs, createTaskRun, completeTaskRun, getTaskRun, parseUsageLimit, type CronJob } from '@parent-ai/shared';
import { retryPlan, retryInfo, startRetry, runDueRetries, AUTO_RETRY_MAX, type RetryDeps } from './run-retry.js';
import { retryRoutes } from '../routes/run-retry.routes.js';
import { accessVerifier } from './cf-access.js';

const LIMIT = "You've hit your 5-hour limit · resets 8:30pm (Asia/Jerusalem)";
// Wed 16 Dec 2026, 18:00 Israel time.
const NOW = Date.UTC(2026, 11, 16, 16, 0);

// Other test files share the DB and may have made the placeholder tasks already.
const job = (name: string) => getCronJobs().find((j) => j.name === name) ?? createCronJob({ name, schedule: '', enabled: false });
const collectJob = job('collection-import');
const recipeJob = job('recipe-import');
const chatJob = job('telegram-chat');
const fridgeJob = job('fridge-talk');
const agentJob = createCronJob({ name: 'Daily Reminders', schedule: '0 7 * * *', enabled: true, prompt: 'Remind me about {{today}}' } as Parameters<typeof createCronJob>[0]);

function failedRun(job: CronJob, prompt: string | null, error = 'boom', steps: string[] = []): number {
  const id = createTaskRun({ task_id: job.id, started_at: NOW - 60_000, prompt });
  completeTaskRun(id, { completed_at: NOW, success: false, error, steps_json: JSON.stringify(steps.map((content) => ({ type: 'text', content }))) });
  return id;
}

/** Fake services: create the linked run like the real ones, then finish when `release` is called. */
function fakeDeps(calls: unknown[][]) {
  let release: (ok: boolean) => void = () => {};
  const finished = new Promise<boolean>((r) => (release = r));
  const make = (taskId: number, prompt: string, o: { retryOf?: number; onRun?: (id: number) => void }) => {
    const id = createTaskRun({ task_id: taskId, started_at: Date.now(), prompt, retry_of: o.retryOf });
    o.onRun?.(id);
    void finished.then((ok) => completeTaskRun(id, { completed_at: Date.now(), success: ok }));
    return { route: 'collection' };
  };
  const deps: RetryDeps = {
    agent: async (o) => (calls.push(['agent', o.taskId, o.prompt]), make(o.taskId, o.prompt, o)),
    collect: async (url, o) => (calls.push(['collect', url, o.hint]), make(collectJob.id, `collect ${url}`, o)),
    recipe: async (url, o) => (calls.push(['recipe', url]), make(recipeJob.id, `import ${url}`, o)),
    now: () => NOW + 3 * 3600_000,
  };
  return { deps, release: (ok = false) => release(ok) };
}

test('retryPlan: collect / recipe / agent prompts; chat and fridge runs are not retryable', () => {
  const run = (job: CronJob, prompt: string | null) => getTaskRun(failedRun(job, prompt))!;
  assert.deepEqual(retryPlan(run(collectJob, 'collect https://www.facebook.com/share/r/1CZVmoSQFh/'), collectJob),
    { kind: 'collect', url: 'https://www.facebook.com/share/r/1CZVmoSQFh/', hint: null });
  assert.deepEqual(retryPlan(run(collectJob, 'collect https://instagram.com/reel/x/ — צ׳כיה'), collectJob),
    { kind: 'collect', url: 'https://instagram.com/reel/x/', hint: 'צ׳כיה' });
  assert.deepEqual(retryPlan(run(recipeJob, 'import https://instagram.com/reel/y/'), recipeJob), { kind: 'recipe', url: 'https://instagram.com/reel/y/' });
  assert.deepEqual(retryPlan(run(agentJob, 'Remind me about {{today}}'), agentJob),
    { kind: 'agent', taskId: agentJob.id, prompt: 'Remind me about {{today}}', model: agentJob.model });
  // An old run without a stored prompt falls back to the task's prompt.
  assert.equal((retryPlan(run(agentJob, null), agentJob) as { prompt: string }).prompt, 'Remind me about {{today}}');
  assert.match((retryPlan(run(chatJob, 'hi'), chatJob) as { error: string }).error, /chat/);
  assert.match((retryPlan(run(fridgeJob, '[voice]'), fridgeJob) as { error: string }).error, /fridge/);
  assert.match((retryPlan(run(collectJob, 'collect nothing'), collectJob) as { error: string }).error, /link/);
  assert.match((retryPlan(run(agentJob, null), undefined) as { error: string }).error, /no longer exists/);
});

test('a run that failed on the usage limit gets retry_at = reset + 2 min; other failures and successes none', () => {
  const limited = getTaskRun(failedRun(collectJob, 'collect https://a.example/1', 'analysis_failed', ['media: 5 frames', `failed: analysis_failed: ${LIMIT}`]))!;
  assert.equal(limited.retry_at, parseUsageLimit(LIMIT, NOW));
  assert.equal(new Date(limited.retry_at!).toISOString(), '2026-12-16T18:32:00.000Z'); // 20:32 Israel time
  assert.deepEqual(retryInfo(limited, collectJob), { retryable: true, why: null, at: limited.retry_at });
  assert.equal(getTaskRun(failedRun(collectJob, 'collect https://a.example/2', 'analysis_failed', ['failed: bad json']))!.retry_at, null);
  const ok = createTaskRun({ task_id: collectJob.id, started_at: NOW, prompt: 'collect https://a.example/3' });
  completeTaskRun(ok, { completed_at: NOW, success: true, result_text: LIMIT });
  assert.equal(getTaskRun(ok)!.retry_at, null);
  assert.deepEqual(retryInfo(getTaskRun(ok)!, collectJob), { retryable: false, why: 'the run succeeded', at: null });
});

test('startRetry: new run linked both ways, answers while it runs, refuses a second retry meanwhile', async () => {
  const calls: unknown[][] = [];
  const { deps, release } = fakeDeps(calls);
  const orig = failedRun(collectJob, 'collect https://www.facebook.com/share/r/1CZVmoSQFh/ — hint', 'analysis_failed', [`failed: ${LIMIT}`]);
  const r = await startRetry(orig, deps);
  assert.ok(r.ok);
  assert.deepEqual(calls, [['collect', 'https://www.facebook.com/share/r/1CZVmoSQFh/', 'hint']]);
  const next = getTaskRun(r.runId)!;
  assert.equal(next.retry_of, orig);
  assert.equal(next.completed_at, null);
  assert.equal(getTaskRun(orig)!.retried_by, r.runId);
  assert.equal(getTaskRun(orig)!.retry_at, null); // retried by hand: no automatic retry any more
  const again = await startRetry(orig, deps);
  assert.deepEqual(again, { ok: false, status: 409, error: `already retrying as run #${r.runId}`, runId: r.runId });
  release(false);
  await new Promise((res) => setTimeout(res, 10));
  // The retry failed too: retrying the original again is allowed.
  const third = await startRetry(orig, fakeDeps(calls).deps);
  assert.ok(third.ok);
  assert.equal(getTaskRun(orig)!.retried_by, third.ok ? third.runId : -1);
});

test('startRetry: agent runs use the run prompt; succeeded, running, chat and missing runs are refused', async () => {
  const calls: unknown[][] = [];
  const { deps } = fakeDeps(calls);
  const r = await startRetry(failedRun(agentJob, 'Remind me about {{today}}'), deps);
  assert.ok(r.ok);
  assert.deepEqual(calls[0], ['agent', agentJob.id, 'Remind me about {{today}}']);
  const running = createTaskRun({ task_id: agentJob.id, started_at: NOW });
  assert.equal((await startRetry(running, deps) as { status: number }).status, 409);
  assert.equal((await startRetry(failedRun(chatJob, 'hi'), deps) as { status: number }).status, 400);
  assert.equal((await startRetry(999_999, deps) as { status: number }).status, 404);
});

test('startRetry: a collect retry that Claude routes to recipes runs the recipe importer; a failure before any run → 500', async () => {
  const calls: unknown[][] = [];
  const { deps } = fakeDeps(calls);
  const toRecipe: RetryDeps = { ...deps, collect: async (url, o) => { await deps.collect!(url, o); return { route: 'recipe' }; } };
  const r = await startRetry(failedRun(collectJob, 'collect https://instagram.com/reel/cake/'), toRecipe);
  assert.ok(r.ok);
  await new Promise((res) => setTimeout(res, 10));
  assert.deepEqual(calls.map((c) => c[0]), ['collect', 'recipe']);
  const broken: RetryDeps = { ...deps, collect: async () => { throw new Error('analyzer_unavailable'); } };
  const b = await startRetry(failedRun(collectJob, 'collect https://instagram.com/reel/z/'), broken);
  assert.deepEqual(b.ok ? null : [b.status, /analyzer_unavailable/.test(b.error)], [500, true]);
});

test('runDueRetries: retries due usage-limit runs once, stops after AUTO_RETRY_MAX in a row', async () => {
  const calls: unknown[][] = [];
  const { deps } = fakeDeps(calls);
  // Drop the earlier tests' limited runs from consideration.
  await runDueRetries({ ...deps, now: () => 0 });
  const due = failedRun(collectJob, 'collect https://b.example/1', 'analysis_failed', [`failed: ${LIMIT}`]);
  const started = await runDueRetries(deps);
  assert.ok(started.length >= 1);
  assert.equal(getTaskRun(due)!.retried_by, started.find((id) => getTaskRun(id)!.retry_of === due));
  const n = calls.length;
  await runDueRetries(deps);
  assert.equal(calls.length, n, 'not retried twice');

  // A chain of AUTO_RETRY_MAX limit failures: the last one isn't retried again.
  let prev = failedRun(collectJob, 'collect https://b.example/2', 'analysis_failed', [`failed: ${LIMIT}`]);
  for (let i = 0; i < AUTO_RETRY_MAX; i++) {
    const id = createTaskRun({ task_id: collectJob.id, started_at: NOW, prompt: 'collect https://b.example/2', retry_of: prev });
    completeTaskRun(id, { completed_at: NOW, success: false, error: 'analysis_failed', steps_json: JSON.stringify([{ type: 'text', content: LIMIT }]) });
    prev = id;
  }
  const before = calls.length;
  await runDueRetries(deps);
  assert.equal(calls.length, before);
  assert.equal(getTaskRun(prev)!.retry_at, null);
});

// --- the endpoint: Cloudflare Access only --------------------------------------------------------

const TEAM = 'team.cloudflareaccess.com';
const AUD = 'aud-brain';
const ORIGIN = 'https://brain.chia.so';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...(publicKey.export({ format: 'jwk' }) as JsonWebKey), kid: 'k1', alg: 'RS256' } as JsonWebKey;
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
function jwt(claims: Record<string, unknown> = {}): string {
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: 'RS256', kid: 'k1' });
  const body = b64({ iss: `https://${TEAM}`, aud: [AUD], exp: now + 600, iat: now, email: 'owner@example.com', type: 'app', ...claims });
  return `${head}.${body}.${sign('RSA-SHA256', Buffer.from(`${head}.${body}`), privateKey).toString('base64url')}`;
}
const verify = accessVerifier({ teamDomain: TEAM, aud: AUD, fetchKeys: async () => [jwk] });

test('POST /task-runs/:id/retry: only through Access, same origin, JSON', async () => {
  const calls: unknown[][] = [];
  const app = retryRoutes({ ...fakeDeps(calls).deps, verify, origins: [ORIGIN] });
  const run = failedRun(recipeJob, 'import https://instagram.com/reel/r1/');
  const post = (headers: Record<string, string>) => app.request(`/task-runs/${run}/retry`, { method: 'POST', headers, body: '{}' });
  const good = { 'cf-access-jwt-assertion': jwt(), origin: ORIGIN, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' };

  assert.equal((await post({ origin: ORIGIN, 'content-type': 'application/json' })).status, 401); // LAN: no JWT
  assert.equal((await post({ ...good, 'cf-access-jwt-assertion': jwt({ aud: ['other'] }) })).status, 401);
  assert.equal((await post({ ...good, 'cf-access-jwt-assertion': jwt({ exp: 1 }) })).status, 401);
  assert.equal((await post({ ...good, origin: 'https://evil.example' })).status, 403);
  assert.equal((await post({ ...good, 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await post({ ...good, 'content-type': 'text/plain' })).status, 415);
  assert.equal(calls.length, 0);

  const res = await post(good);
  assert.equal(res.status, 200);
  const body = (await res.json()) as { runId: number; taskId: number };
  assert.equal(body.taskId, recipeJob.id);
  assert.equal(getTaskRun(body.runId)!.retry_of, run);
  assert.deepEqual(calls, [['recipe', 'https://instagram.com/reel/r1/']]);

  // The CF_Authorization cookie works too.
  const run2 = failedRun(recipeJob, 'import https://instagram.com/reel/r2/');
  const res2 = await app.request(`/task-runs/${run2}/retry`, {
    method: 'POST', body: '{}', headers: { cookie: `CF_Authorization=${jwt()}`, origin: ORIGIN, 'content-type': 'application/json' },
  });
  assert.equal(res2.status, 200);
});

test('GET /actions/access: enabled only with a valid Access token', async () => {
  const app = retryRoutes({ verify, origins: [ORIGIN] });
  assert.deepEqual(await (await app.request('/actions/access')).json(), { enabled: false, email: null, reason: 'no Cloudflare Access token' });
  const ok = await (await app.request('/actions/access', { headers: { 'cf-access-jwt-assertion': jwt() } })).json();
  assert.deepEqual(ok, { enabled: true, email: 'owner@example.com', reason: null });
});
