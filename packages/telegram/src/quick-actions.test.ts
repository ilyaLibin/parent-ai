import { test } from 'node:test';
import assert from 'node:assert/strict';
import { QUICK_ACTIONS, quickByText, quickByCommand, quickKeyboardRows, botCommands } from './quick-actions.js';

test('every quick action has a unique command and button label', () => {
  const cmds = QUICK_ACTIONS.map((a) => a.command);
  const labels = QUICK_ACTIONS.map((a) => a.label);
  assert.equal(new Set(cmds).size, cmds.length);
  assert.equal(new Set(labels).size, labels.length);
});

test('kids updates run the scheduled tasks by their exact names', () => {
  assert.deepEqual(quickByCommand('aviv')?.run, { kind: 'task', name: 'Aviv - Action items' });
  assert.deepEqual(quickByCommand('gal')?.run, { kind: 'task', name: 'Gal - action items' });
  assert.deepEqual(quickByCommand('galday')?.run, { kind: 'task', name: 'gal-daily-summary' });
  assert.deepEqual(quickByCommand('reminders')?.run, { kind: 'task', name: 'Daily Reminders' });
  assert.deepEqual(quickByCommand('harel')?.run, { kind: 'harel' });
});

test('a keyboard button press is matched by its exact label only', () => {
  const browser = QUICK_ACTIONS.find((a) => a.command === 'browser')!;
  assert.equal(quickByText(browser.label)?.command, 'browser');
  assert.equal(quickByText(` ${browser.label} `)?.command, 'browser');
  assert.equal(quickByText(`${browser.label} please`), undefined);
  assert.equal(quickByText('מה קורה עם אביב?'), undefined);
});

test('the keyboard has every quick action, three per row', () => {
  const rows = quickKeyboardRows();
  assert.ok(rows.every((r) => r.length <= 3));
  assert.deepEqual(rows.flat(), QUICK_ACTIONS.map((a) => a.label));
});

test('the command menu lists quick actions, then the other commands, without dead ones', () => {
  const list = botCommands().map((c) => c.command);
  for (const a of QUICK_ACTIONS) assert.ok(list.includes(a.command));
  for (const c of ['web', 'webstop', 'recipes', 'status', 'menu']) assert.ok(list.includes(c), c);
  assert.ok(!list.includes('today') && !list.includes('report'));
  assert.equal(new Set(list).size, list.length);
});
