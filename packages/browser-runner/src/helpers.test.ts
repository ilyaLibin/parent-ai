import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { createServer } from './server.ts';
import { harness } from './test-harness.ts';

const bin = (name: string) => fileURLToPath(new URL(`../agent/bin/${name}`, import.meta.url));

function run(name: string, args: string[], env: Record<string, string>): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, [bin(name), ...args], { env: { ...process.env, ...env } }, (err, stdout, stderr) =>
      resolve({ code: err ? (err as any).code ?? 1 : 0, out: stdout + stderr }));
  });
}

test('bin/ask sends the question; wrong secret fails', async (t) => {
  const h = harness();
  const server = createServer({ store: h.store, scheduler: h.sched, token: 'T', viewerBase: 'https://x/browser/' });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const task = h.sched.submit('42', 'p');
  const env = {
    BROWSER_RUNNER_LOCAL_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    BROWSER_TASK_ID: String(task.id),
    BROWSER_TASK_SECRET: h.calls[0].input.secret,
  };
  const bad = await run('ask', ['שאלה?'], { ...env, BROWSER_TASK_SECRET: 'nope' });
  assert.equal(bad.code, 1);
  const good = await run('ask', ['שאלה?'], env);
  assert.equal(good.code, 0, good.out);
  assert.match(good.out, /End your turn now/);
  assert.equal(h.store.get(task.id)!.status, 'waiting_user');
  assert.equal(h.store.get(task.id)!.question, 'שאלה?');
});

test('bin/need-login needs both arguments', async () => {
  const r = await run('need-login', ['bank.example'], { BROWSER_RUNNER_LOCAL_URL: 'http://127.0.0.1:1', BROWSER_TASK_ID: '1', BROWSER_TASK_SECRET: 'x' });
  assert.equal(r.code, 2);
  assert.match(r.out, /usage/i);
});
