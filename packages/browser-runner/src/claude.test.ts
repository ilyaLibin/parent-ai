import { test } from 'node:test';
import assert from 'node:assert/strict';
import { claudeArgs, parseOutcome, runClaude, type Spawner } from './claude.ts';

test('claudeArgs adds resume only when given', () => {
  const plain = claudeArgs({ prompt: 'do it' });
  assert.equal(plain[0], '-p');
  assert.equal(plain[1], 'do it');
  assert.ok(plain.includes('--strict-mcp-config'));
  assert.ok(!plain.includes('--resume'));
  const resumed = claudeArgs({ prompt: 'כן', resume: 'abc' });
  const i = resumed.indexOf('--resume');
  assert.deepEqual(resumed.slice(i, i + 2), ['--resume', 'abc']);
  assert.ok(resumed.includes('--strict-mcp-config'));
});

test('claudeArgs: isolated runs use the isolated MCP config', () => {
  const at = (a: string[]) => a[a.indexOf('--mcp-config') + 1];
  assert.equal(at(claudeArgs({ prompt: 'x' })), '.mcp.json');
  assert.equal(at(claudeArgs({ prompt: 'x', isolated: true })), '.mcp.isolated.json');
});

test('parseOutcome success', () => {
  const out = parseOutcome(0, '{"type":"result","is_error":false,"result":"נמצא","session_id":"s1"}', '', false);
  assert.deepEqual(out, { kind: 'finished', sessionId: 's1', text: 'נמצא' });
});

test('parseOutcome timeout', () => {
  const out = parseOutcome(null, '', '', true);
  assert.equal(out.kind, 'error');
  assert.ok(out.kind === 'error' && out.reason.includes('20 min'));
});

test('parseOutcome auth from stderr', () => {
  const out = parseOutcome(1, '', 'Invalid API key · Please run /login', false);
  assert.ok(out.kind === 'error' && out.auth);
});

test('parseOutcome auth from is_error result', () => {
  const out = parseOutcome(1, '{"type":"result","is_error":true,"result":"OAuth token has expired","session_id":"s2"}', '', false);
  assert.ok(out.kind === 'error' && out.auth && out.sessionId === 's2');
});

test('parseOutcome garbage keeps stderr tail', () => {
  const out = parseOutcome(1, 'not json', 'x'.repeat(500) + 'boom', false);
  assert.ok(out.kind === 'error' && !out.auth);
  assert.ok(out.kind === 'error' && out.reason.endsWith('boom'));
  assert.ok(out.kind === 'error' && out.reason.length <= 320);
});

test('runClaude passes only the allowed env', async () => {
  let seen: Record<string, string> = {};
  let seenArgs: string[] = [];
  const fake: Spawner = async (args, env) => {
    seen = env;
    seenArgs = args;
    return { code: 0, stdout: '{"is_error":false,"result":"ok","session_id":"s9"}', stderr: '', timedOut: false };
  };
  const out = await runClaude(fake, {
    prompt: 'p', taskId: 7, secret: 'sec', workspace: '/w', localUrl: 'http://127.0.0.1:3060', oauthToken: 'tok',
  });
  assert.deepEqual(Object.keys(seen).sort(), [
    'BROWSER_RUNNER_LOCAL_URL', 'BROWSER_TASK_ID', 'BROWSER_TASK_SECRET', 'CLAUDE_CODE_OAUTH_TOKEN', 'HOME', 'PATH',
  ]);
  assert.equal(seen.BROWSER_TASK_ID, '7');
  assert.equal(seenArgs[1], 'p');
  assert.deepEqual(out, { kind: 'finished', sessionId: 's9', text: 'ok' });
});

test('I3: only Bash among built-in tools, project settings only, new session id on first run', () => {
  const a = claudeArgs({ prompt: 'p', sessionId: '11111111-1111-1111-1111-111111111111' });
  const i = a.indexOf('--tools');
  assert.deepEqual(a.slice(i, i + 2), ['--tools', 'Bash']);
  const j = a.indexOf('--setting-sources');
  assert.deepEqual(a.slice(j, j + 2), ['--setting-sources', 'project']);
  const k = a.indexOf('--session-id');
  assert.equal(a[k + 1], '11111111-1111-1111-1111-111111111111');
  assert.ok(!claudeArgs({ prompt: 'p', resume: 'r' }).includes('--session-id'));
});

test('parseOutcome marks a max-turns stop and keeps the session', () => {
  const out = parseOutcome(1, '{"type":"result","subtype":"error_max_turns","is_error":true,"session_id":"s9"}', '', false);
  assert.equal(out.kind, 'error');
  assert.equal(out.kind === 'error' && out.maxTurns, true);
  assert.equal(out.sessionId, 's9');
});

test('claudeArgs uses the given turn limit', () => {
  const a = claudeArgs({ prompt: 'p', resume: 'r', maxTurns: 5 });
  assert.equal(a[a.indexOf('--max-turns') + 1], '5');
  const b = claudeArgs({ prompt: 'p' });
  assert.equal(b[b.indexOf('--max-turns') + 1], '100');
});

test('mcpConfig fills the CDP endpoint in, inline (never in a file)', async () => {
  const { mcpConfig, claudeArgs } = await import('./claude.ts');
  const { readFileSync } = await import('node:fs');
  const tpl = readFileSync(new URL('../agent/.mcp.json', import.meta.url), 'utf8');
  const out = mcpConfig(tpl, 'ws://127.0.0.1:5555/TOKEN/devtools/browser');
  const args = JSON.parse(out).mcpServers.playwright.args as string[];
  assert.equal(args[args.indexOf('--cdp-endpoint') + 1], 'ws://127.0.0.1:5555/TOKEN/devtools/browser');
  const cli = claudeArgs({ prompt: 'p', mcpConfig: out });
  assert.equal(cli[cli.indexOf('--mcp-config') + 1], out);
  assert.ok(cli.includes('--strict-mcp-config'));
});

test('runClaude: an isolated run gets the isolated template with the tokened endpoint filled in', async () => {
  const { runClaude } = await import('./claude.ts');
  const { fileURLToPath } = await import('node:url');
  const workspace = fileURLToPath(new URL('../agent/', import.meta.url));
  const seen: string[][] = [];
  const spawner = async (args: string[]) => {
    seen.push(args);
    return { code: 0, stdout: '{"type":"result","is_error":false,"result":"ok","session_id":"s"}', stderr: '', timedOut: false };
  };
  const base = { prompt: 'p', taskId: 1, secret: 's', workspace, localUrl: 'http://x', oauthToken: 't', cdpEndpoint: 'ws://127.0.0.1:1/TOK/devtools/browser' };
  await runClaude(spawner, { ...base, isolated: true });
  await runClaude(spawner, base);
  const args = (a: string[]) => JSON.parse(a[a.indexOf('--mcp-config') + 1]).mcpServers.playwright.args as string[];
  assert.ok(args(seen[0]).includes('--isolated'));
  assert.ok(!args(seen[1]).includes('--isolated'));
  for (const a of seen) assert.equal(args(a)[args(a).indexOf('--cdp-endpoint') + 1], base.cdpEndpoint);
});
