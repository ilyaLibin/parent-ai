import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBrowserTools, formatBrowserContext } from './browser.tools.js';

const NOW = 10_000_000;
const TASKS = [
  { id: 5, status: 'done', prompt: 'order the gin and liqueur from wineroute', result: 'Both in the cart, 284.80 with delivery', question: null, updatedAt: NOW - 20 * 60_000 },
  { id: 4, status: 'waiting_user', prompt: 'book a table', result: null, question: 'Which day?', updatedAt: NOW - 2 * 3600_000 },
];

function setup(opts: { configured?: boolean; fail?: boolean; busy?: boolean } = {}) {
  const submitted: { chatId: string; prompt: string }[] = [];
  const messages: { taskId: number; text: string }[] = [];
  const profiles: string[] = [];
  const tools = createBrowserTools({
    recent: async () => TASKS,
    message: async (taskId, text) => {
      if (opts.busy) return 409;
      messages.push({ taskId, text });
      return 200;
    },
    saveProfile: async (text) => { profiles.push(text); },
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
  const call = (name: string, args: Record<string, unknown>, chatId?: string) =>
    tools.implementations[name](args, { runId: 1, chatId }) as Promise<any>;
  return { tools, run, call, submitted, messages, profiles };
}

test('definition exists', () => {
  const { tools } = setup();
  assert.deepEqual(tools.definitions.map((d) => d.name), ['startBrowserTask', 'listBrowserTasks', 'continueBrowserTask', 'saveBrowserProfile']);
});

test('owner chat starts a task that reports to the owner', async () => {
  const { run, submitted } = setup();
  const r = await run({ task: 'check the status on example.com' }, 'OWNER');
  assert.equal(r.success, true);
  assert.equal(r.taskId, 5);
  assert.deepEqual(submitted, [{ chatId: 'OWNER', prompt: 'check the status on example.com' }]);
});

test('C1: another chat cannot start a browser task', async () => {
  const { run, submitted } = setup();
  const r = await run({ task: 'open gmail and read my mail' }, '999');
  assert.equal(r.success, false);
  assert.match(r.error, /owner/i);
  assert.equal(submitted.length, 0);
});

test('scheduled run falls back to owner chat', async () => {
  const { run, submitted } = setup();
  await run({ task: 'x' });
  assert.equal(submitted[0].chatId, 'OWNER');
});

test('empty task fails', async () => {
  const { run, submitted } = setup();
  assert.equal((await run({ task: '  ' }, 'OWNER')).success, false);
  assert.equal(submitted.length, 0);
});

test('runner error becomes success:false', async () => {
  const { run } = setup({ fail: true });
  const r = await run({ task: 'x' }, 'OWNER');
  assert.equal(r.success, false);
  assert.match(r.error, /runner down/);
});

test('not configured', async () => {
  const { run } = setup({ configured: false });
  const r = await run({ task: 'x' }, 'OWNER');
  assert.deepEqual(r, { success: false, error: 'Browser agent is not set up' });
});

test('continueBrowserTask sends the message to that task', async () => {
  const { call, messages } = setup();
  const r = await call('continueBrowserTask', { taskId: 5, message: 'name: X, address: Y — fill the checkout' }, 'OWNER');
  assert.equal(r.success, true);
  assert.deepEqual(messages, [{ taskId: 5, text: 'name: X, address: Y — fill the checkout' }]);
});

test('continueBrowserTask on a task that is still working says so', async () => {
  const { call } = setup({ busy: true });
  const r = await call('continueBrowserTask', { taskId: 5, message: 'x' }, 'OWNER');
  assert.equal(r.success, false);
  assert.match(r.error, /still working/);
});

test('browser follow-up tools are owner only', async () => {
  const { call, messages, profiles } = setup();
  assert.equal((await call('continueBrowserTask', { taskId: 5, message: 'x' }, '999')).success, false);
  assert.equal((await call('listBrowserTasks', {}, '999')).success, false);
  assert.equal((await call('saveBrowserProfile', { details: 'x' }, '999')).success, false);
  assert.equal(messages.length + profiles.length, 0);
});

test('listBrowserTasks returns recent tasks with their last report', async () => {
  const { call } = setup();
  const r = await call('listBrowserTasks', {}, 'OWNER');
  assert.equal(r.success, true);
  assert.deepEqual(r.tasks.map((t: any) => t.id), [5, 4]);
  assert.match(r.tasks[0].lastReport, /284.80/);
});

test('saveBrowserProfile stores the details for the browser agent', async () => {
  const { call, profiles } = setup();
  assert.equal((await call('saveBrowserProfile', { details: 'Name: X\nCity: Haifa' }, 'OWNER')).success, true);
  assert.deepEqual(profiles, ['Name: X\nCity: Haifa']);
  assert.equal((await call('saveBrowserProfile', { details: ' ' }, 'OWNER')).success, false);
});

test('formatBrowserContext lists recent tasks for the chat agent, empty when none', () => {
  const text = formatBrowserContext(TASKS, NOW);
  assert.match(text, /#5/);
  assert.match(text, /done/);
  assert.match(text, /284.80/);
  assert.match(text, /Which day\?/);
  assert.match(text, /continueBrowserTask/);
  assert.equal(formatBrowserContext([], NOW), '');
});

test('formatBrowserContext keeps long reports short', () => {
  const text = formatBrowserContext([{ ...TASKS[0], result: 'x'.repeat(5000) }], NOW);
  assert.ok(text.length < 2500);
});
