import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBrowserTools } from './browser.tools.js';

function setup(opts: { configured?: boolean; fail?: boolean } = {}) {
  const submitted: { chatId: string; prompt: string }[] = [];
  const tools = createBrowserTools({
    submit: async (chatId, prompt) => {
      if (opts.fail) throw new Error('runner down');
      submitted.push({ chatId, prompt });
      return { id: 5, status: 'running' };
    },
    ownerChat: () => 'OWNER',
    configured: () => opts.configured ?? true,
  });
  const run = (args: Record<string, unknown>, chatId?: string) =>
    tools.implementations.startBrowserTask(args, { runId: 1, chatId }) as Promise<any>;
  return { tools, run, submitted };
}

test('definition exists', () => {
  const { tools } = setup();
  assert.deepEqual(tools.definitions.map((d) => d.name), ['startBrowserTask']);
});

test('uses chat id from context', async () => {
  const { run, submitted } = setup();
  const r = await run({ task: 'check the status on example.com' }, '42');
  assert.equal(r.success, true);
  assert.equal(r.taskId, 5);
  assert.deepEqual(submitted, [{ chatId: '42', prompt: 'check the status on example.com' }]);
});

test('scheduled run falls back to owner chat', async () => {
  const { run, submitted } = setup();
  await run({ task: 'x' });
  assert.equal(submitted[0].chatId, 'OWNER');
});

test('empty task fails', async () => {
  const { run, submitted } = setup();
  assert.equal((await run({ task: '  ' }, '42')).success, false);
  assert.equal(submitted.length, 0);
});

test('runner error becomes success:false', async () => {
  const { run } = setup({ fail: true });
  const r = await run({ task: 'x' }, '42');
  assert.equal(r.success, false);
  assert.match(r.error, /runner down/);
});

test('not configured', async () => {
  const { run } = setup({ configured: false });
  const r = await run({ task: 'x' }, '42');
  assert.deepEqual(r, { success: false, error: 'Browser agent is not set up' });
});
