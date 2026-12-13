import { test } from 'node:test';
import assert from 'node:assert/strict';
import { QUICK_ACTIONS, quickByCommand, botCommands } from './quick-actions.js';

test('every quick action has a unique command', () => {
  const cmds = QUICK_ACTIONS.map((a) => a.command);
  assert.equal(new Set(cmds).size, cmds.length);
});

test('kids updates run the scheduled tasks by their exact names', () => {
  assert.deepEqual(quickByCommand('aviv')?.run, { kind: 'task', name: 'Aviv - Action items' });
  assert.deepEqual(quickByCommand('gal')?.run, { kind: 'task', name: 'Gal - action items' });
  assert.deepEqual(quickByCommand('galday')?.run, { kind: 'task', name: 'gal-daily-summary' });
  assert.deepEqual(quickByCommand('reminders')?.run, { kind: 'task', name: 'Daily Reminders' });
  assert.deepEqual(quickByCommand('harel')?.run, { kind: 'harel' });
});

test('the command menu lists quick actions, then the other commands, without dead ones', () => {
  const list = botCommands().map((c) => c.command);
  for (const a of QUICK_ACTIONS) assert.ok(list.includes(a.command));
  for (const c of ['recipes', 'kids', 'web', 'browser', 'webstop', 'profile', 'status']) assert.ok(list.includes(c), c);
  assert.ok(!list.includes('today') && !list.includes('report') && !list.includes('menu'));
  assert.equal(new Set(list).size, list.length);
});

test('every command in the menu starts with an icon', () => {
  for (const c of botCommands()) assert.match(c.description, /^\p{Extended_Pictographic}/u, c.command);
});
