import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DevSessions, devArgs, devSystemPrompt, sessionDbFile, worktreeDir, readStreamLine, isStuck, parseParallel, DEV_PARALLEL, STUCK_AFTER_MS, type LineSpawner, type Git } from './dev.ts';
import { summarizeTranscript, scanSessions } from './sessions-scan.ts';

const until = async (f: () => boolean) => {
  for (let i = 0; i < 200 && !f(); i++) await new Promise((r) => setTimeout(r, 5));
};

function setup(opts: { parallel?: number; git?: Git } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dev-'));
  const repo = join(dir, 'repo');
  mkdirSync(join(repo, '.git'), { recursive: true });
  const runs: { args: string[]; env: Record<string, string>; cwd: string; onLine: (l: string) => void; finish: (code: number) => void; killed: boolean }[] = [];
  const spawner: LineSpawner = (args, env, cwd, _t, onLine) => {
    let finish!: (code: number) => void;
    const done = new Promise<{ code: number | null; stderr: string; timedOut: boolean }>((resolve) => {
      finish = (code) => resolve({ code, stderr: 'boom', timedOut: false });
    });
    const run = { args, env, cwd, onLine, finish, killed: false };
    runs.push(run);
    return { done, kill: () => { run.killed = true; finish(143); } };
  };
  const gitCalls: string[][] = [];
  const dev = new DevSessions(join(dir, 'dev.db'), { repo, dataDir: '/data', oauthToken: 't', parallel: opts.parallel }, spawner, (args, cwd) => {
    gitCalls.push(args);
    if (opts.git) opts.git(args, cwd);
    if (args[0] === 'worktree') mkdirSync(args[4], { recursive: true });
    return '';
  });
  return { dev, runs, gitCalls, repo };
}

const result = (text: string, extra = '') => `{"type":"result","subtype":"success","is_error":false,"result":${JSON.stringify(text)},"num_turns":3,"total_cost_usd":0.5${extra}}`;

test('devArgs: auto mode, stream-json, data dir; resume skips the system prompt', () => {
  const a = devArgs({ prompt: 'p', sessionId: 'S', resume: false, systemPrompt: 'SYS', dataDir: '/d' });
  assert.equal(a[a.indexOf('--permission-mode') + 1], 'auto');
  assert.equal(a[a.indexOf('--output-format') + 1], 'stream-json');
  assert.deepEqual(a.slice(a.indexOf('--add-dir'), a.indexOf('--add-dir') + 2), ['--add-dir', '/d']);
  assert.ok(a.includes('--session-id') && a.includes('SYS'));
  const r = devArgs({ prompt: 'p', sessionId: 'S', resume: true, systemPrompt: 'SYS', dataDir: null });
  assert.ok(r.includes('--resume') && !r.includes('SYS') && !r.includes('--add-dir'));
});

test('readStreamLine: tools, text and the result', () => {
  assert.equal(readStreamLine('{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash","input":{"command":"npm test"}}]}}').activity[0].text, 'Bash: npm test');
  const r = readStreamLine(result('done'));
  assert.equal(r.result?.text, 'done');
  assert.equal(r.result?.isError, false);
  assert.equal(readStreamLine('garbage').activity.length, 0);
});

test('a session: worktree on its own branch, activity, reply, continue with resume, stop', async () => {
  const { dev, runs, gitCalls, repo } = setup();
  const s = dev.start('fix the bug', 'Bug');
  assert.equal(dev.get(s.id)!.status, 'running');
  assert.deepEqual(gitCalls[0], ['fetch', 'origin', 'main']);
  assert.deepEqual(gitCalls[1].slice(0, 3), ['worktree', 'add', '-B']);
  assert.equal(gitCalls[1][3], `mcp/session-${s.id}`);
  assert.equal(runs[0].cwd, join(repo, '.claude', 'worktrees', `mcp-session-${s.id}`));
  runs[0].onLine('{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Edit","input":{"file_path":"a.ts"}}]}}');
  runs[0].onLine(result('fixed, branch pushed'));
  runs[0].finish(0);
  await until(() => dev.get(s.id)!.status === 'idle');
  const idle = dev.get(s.id)!;
  assert.equal(idle.lastText, 'fixed, branch pushed');
  assert.equal(idle.turns, 3);
  assert.ok(idle.activity.some((a) => a.text === 'Edit: a.ts'));

  dev.message(s.id, 'also add a test');
  await until(() => runs.length === 2);
  assert.ok(runs[1].args.includes('--resume'));
  assert.equal(runs[1].args[1], 'also add a test');
  assert.equal(gitCalls.length, 2, 'the worktree is reused');
  assert.throws(() => dev.message(s.id, 'x'), /still working/);
  dev.stop(s.id);
  await until(() => runs[1].killed);
  assert.equal(dev.get(s.id)!.status, 'stopped');
});

test('at most `parallel` run at once; a failed turn keeps its error', async () => {
  const { dev, runs } = setup({ parallel: 2 });
  const a = dev.start('a');
  dev.start('b');
  const c = dev.start('c');
  assert.equal(runs.length, 2);
  assert.equal(dev.get(c.id)!.status, 'queued');
  runs[0].finish(1);
  await until(() => runs.length === 3);
  assert.equal(dev.get(a.id)!.status, 'failed');
  assert.match(dev.get(a.id)!.error!, /boom/);
});

test('default: 4 run at once, each in its own worktree and branch', () => {
  const { dev, runs } = setup();
  const ids = [1, 2, 3, 4, 5].map((i) => dev.start(`s${i}`).id);
  assert.equal(DEV_PARALLEL, 4);
  assert.equal(runs.length, 4);
  assert.equal(dev.get(ids[4])!.status, 'queued');
  const s = ids.slice(0, 4).map((id) => dev.get(id)!);
  assert.equal(new Set(s.map((x) => x.worktree)).size, 4);
  assert.equal(new Set(s.map((x) => x.branch)).size, 4);
});

test('parseParallel: whole numbers 1–16, otherwise the default', () => {
  assert.equal(parseParallel('3'), 3);
  assert.equal(parseParallel(undefined), DEV_PARALLEL);
  for (const bad of ['', '0', '-1', '2.5', 'x', '17']) assert.equal(parseParallel(bad), DEV_PARALLEL);
});

test('a failed git fetch (ref lock) does not fail the session', () => {
  const { dev, runs } = setup({ git: (args) => { if (args[0] === 'fetch') throw new Error('cannot lock ref'); return ''; } });
  const s = dev.start('x');
  assert.equal(dev.get(s.id)!.status, 'running');
  assert.equal(runs.length, 1);
});

test('isStuck: running with no activity for a while', () => {
  const { dev } = setup();
  const s = dev.start('x');
  assert.ok(!isStuck(dev.get(s.id)!));
  assert.ok(isStuck(dev.get(s.id)!, Date.now() + STUCK_AFTER_MS + 1));
});

// --- transcripts of other sessions ---

const rec = (o: object) => JSON.stringify(o);
const user = (text: string) => rec({ type: 'user', cwd: '/r', gitBranch: 'b', message: { content: text } });
const asst = (content: object[], stop: string | null) => rec({ type: 'assistant', cwd: '/r', message: { stop_reason: stop, content } });

test('summarizeTranscript: replied / working / tool pending / stuck', () => {
  const now = Date.now();
  const replied = [user('do x'), asst([{ type: 'text', text: 'done, want y?' }], 'end_turn')].join('\n');
  const s = summarizeTranscript(replied, now - 3600_000, now);
  assert.equal(s.state, 'replied');
  assert.equal(s.lastPrompt, 'do x');
  assert.equal(s.lastReply, 'done, want y?');

  const tooling = [user('do x'), asst([{ type: 'tool_use', name: 'Bash', input: { command: 'ls' } }], 'tool_use')].join('\n');
  assert.equal(summarizeTranscript(tooling, now - 1000, now).state, 'working');
  assert.equal(summarizeTranscript(tooling, now - 10 * 60_000, now).state, 'tool_pending');
  assert.equal(summarizeTranscript(tooling, now - 3600_000, now).lastTool, 'Bash: ls');
  assert.equal(summarizeTranscript(tooling, now - 3600_000, now).state, 'stuck');
});

test('scanSessions skips temp-folder projects and old files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'proj-'));
  mkdirSync(join(dir, '-Users-me-repo'));
  mkdirSync(join(dir, '-private-var-folders-x'));
  const id = '11111111-2222-3333-4444-555555555555';
  writeFileSync(join(dir, '-Users-me-repo', `${id}.jsonl`), user('hi'));
  writeFileSync(join(dir, '-private-var-folders-x', `${id.replace('1', '9')}.jsonl`), user('hi'));
  const found = scanSessions(dir, 3600_000);
  assert.deepEqual(found.map((f) => f.sessionId), [id]);
  assert.equal(found[0].branch, 'b');
});

test('HTTP: list (with other sessions), start, read, continue only our own', async (t) => {
  const { createServer } = await import('./server.ts');
  const { harness } = await import('./test-harness.ts');
  const { dev, runs } = setup();
  const projects = mkdtempSync(join(tmpdir(), 'proj-'));
  const other = '11111111-2222-3333-4444-555555555555';
  mkdirSync(join(projects, '-Users-me-x'));
  writeFileSync(join(projects, '-Users-me-x', `${other}.jsonl`), [user('q'), asst([{ type: 'text', text: 'answer' }], 'end_turn')].join('\n'));
  const h = harness();
  const server = createServer({ store: h.store, scheduler: h.sched, token: 'T', viewerBase: 'x', dev, claudeProjectsDir: projects });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const call = (p: string, body?: object) => fetch(base + p, {
    method: body ? 'POST' : 'GET', headers: { authorization: 'Bearer T', 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const started = await (await call('/dev-sessions', { prompt: 'do it' })).json();
  assert.equal(started.status, 'running');
  const list = await (await call('/dev-sessions')).json();
  assert.equal(list.sessions[0].id, started.id);
  assert.equal(list.otherSessions[0].sessionId, other);
  assert.equal(list.otherSessions[0].state, 'replied');
  const ext = await (await call(`/dev-sessions/${other}`)).json();
  assert.equal(ext.messages.at(-1).text, 'answer');
  assert.equal((await call(`/dev-sessions/${other}/messages`, { text: 'x' })).status, 404);
  assert.equal((await call(`/dev-sessions/${started.id}/messages`, { text: 'x' })).status, 409);
  runs[0].finish(0);
  assert.equal((await fetch(`${base}/dev-sessions`)).status, 401);
});

test('each session gets its own DB: DB_PATH in its worktree, different per session, never the live data dir', async () => {
  const { dev, runs, repo } = setup({ parallel: 2 });
  const a = dev.start('task a', 'A');
  const b = dev.start('task b', 'B');
  await until(() => runs.length === 2);
  const wa = dev.get(a.id)!.worktree!;
  const wb = dev.get(b.id)!.worktree!;
  assert.equal(wa, worktreeDir({ repo }, `mcp/session-${a.id}`));
  assert.equal(runs[0].env.DB_PATH, join(wa, '.sandbox', 'messages.db'));
  assert.equal(runs[1].env.DB_PATH, sessionDbFile(wb));
  assert.notEqual(runs[0].env.DB_PATH, runs[1].env.DB_PATH);
  for (const r of runs) assert.ok(!r.env.DB_PATH.startsWith('/data'));
  // a resumed turn keeps the same DB
  runs[0].onLine(result('done'));
  runs[0].finish(0);
  await until(() => dev.get(a.id)!.status === 'idle');
  dev.message(a.id, 'more');
  await until(() => runs.length === 3);
  assert.equal(runs[2].env.DB_PATH, runs[0].env.DB_PATH);
});

test('system prompt: own DB by default, seed/snapshot opt-in, live DB only when the task says so', () => {
  const p = devSystemPrompt({ repo: '/r', dataDir: '/live/data', oauthToken: 't' }, 'mcp/session-7');
  assert.match(p, /OWN database: DB_PATH is set to \/r\/\.claude\/worktrees\/mcp-session-7\/\.sandbox\/messages\.db/);
  assert.match(p, /fresh DB with the schema only/);
  assert.match(p, /--seed/);
  assert.match(p, /--snapshot/);
  assert.match(p, /only when the task explicitly says so/);
  assert.match(p, /never 3033/);
  // no rule that the DB may only be used through the api service
  assert.doesNotMatch(p, /Use the api/i);
  assert.doesNotMatch(p, /Shared and LIVE: the SQLite DB/);
  const off = devSystemPrompt({ repo: '/r', dataDir: null, oauthToken: 't' }, 'mcp/session-7');
  assert.match(off, /live database is not available/);
  assert.match(off, /OWN database/);
});
