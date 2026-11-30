import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGoogleTools, type GoogleDeps } from './google.tools.js';

function setup() {
  const calls: string[] = [];
  let now = 1_000_000;
  const deps: GoogleDeps = {
    getEvent: async (id) => ({
      id, summary: 'חוג שחייה', start: '2026-12-02T17:00:00+02:00', isAllDay: false,
      recurring: id.includes('_'), seriesId: id.includes('_') ? id.split('_')[0] : undefined,
    }),
    updateEvent: async (id, scope, edit) => { calls.push(`update ${id} ${scope} ${JSON.stringify(edit)}`); return { eventId: id }; },
    deleteEvent: async (id) => { calls.push(`delete-event ${id}`); },
    getTask: async (id) => ({ id, title: 'לקנות חלב', due: '2026-12-01T00:00:00.000Z' }),
    updateTask: async (id, edit, list) => { calls.push(`update-task ${id} ${list ?? '-'} ${JSON.stringify(edit)}`); return { taskId: id }; },
    deleteTask: async (id, list) => { calls.push(`delete-task ${id} ${list ?? '-'}`); },
    listTaskLists: async () => [{ id: 'L1', title: 'My Tasks' }],
    now: () => now,
  };
  const tools = createGoogleTools(deps);
  // chatId null = a scheduled-task run (no chat)
  const run = (name: string, args: Record<string, unknown>, runId: number, chatId: string | null = 'C1') =>
    tools.implementations[name](args, { runId, chatId: chatId ?? undefined });
  return { calls, run, tools, advance: (ms: number) => { now += ms; } };
}

test('all tools have definitions and implementations', () => {
  const { tools } = setup();
  const names = tools.definitions.map((d) => d.name).sort();
  assert.deepEqual(names, ['confirmDeletion', 'deleteCalendarEvent', 'deleteTask', 'listTaskLists', 'updateCalendarEvent', 'updateTask']);
  for (const n of names) assert.equal(typeof tools.implementations[n!], 'function');
});

test('deleting an event only proposes; confirming in the same run is refused', async () => {
  const { calls, run } = setup();
  const p = await run('deleteCalendarEvent', { eventId: 'abc_20261202', scope: 'series' }, 1) as { success: boolean; proposalId: string; summary: string };
  assert.equal(p.success, true);
  assert.match(p.summary, /חוג שחייה/);
  assert.match(p.summary, /every occurrence/);
  assert.deepEqual(calls, []);
  const same = await run('confirmDeletion', { proposalId: p.proposalId }, 1) as { success: boolean };
  assert.equal(same.success, false);
  assert.deepEqual(calls, []);
  const later = await run('confirmDeletion', { proposalId: p.proposalId }, 2) as { success: boolean };
  assert.equal(later.success, true);
  assert.deepEqual(calls, ['delete-event abc']); // the series, not the occurrence
  const again = await run('confirmDeletion', { proposalId: p.proposalId }, 3) as { success: boolean };
  assert.equal(again.success, false);
});

test('confirm without an id takes the newest proposal from an earlier run', async () => {
  const { calls, run } = setup();
  await run('deleteTask', { taskId: 'T1' }, 1);
  await run('deleteTask', { taskId: 'T2', taskListId: 'L2' }, 1);
  assert.equal((await run('confirmDeletion', {}, 2) as { success: boolean }).success, true);
  assert.deepEqual(calls, ['delete-task T2 L2']);
});

test('a proposal expires after 15 minutes', async () => {
  const { calls, run, advance } = setup();
  const p = await run('deleteCalendarEvent', { eventId: 'one', scope: 'occurrence' }, 1) as { proposalId: string };
  advance(16 * 60_000);
  assert.equal((await run('confirmDeletion', { proposalId: p.proposalId }, 2) as { success: boolean }).success, false);
  assert.deepEqual(calls, []);
});

test('edits apply right away', async () => {
  const { calls, run } = setup();
  assert.equal((await run('updateCalendarEvent', { eventId: 'abc_1', scope: 'occurrence', summary: 'x', location: 'Haifa' }, 1) as { success: boolean }).success, true);
  assert.equal((await run('updateTask', { taskId: 'T1', completed: true, due: '' }, 1) as { success: boolean }).success, true);
  assert.deepEqual(calls, [
    'update abc_1 occurrence {"summary":"x","location":"Haifa"}',
    'update-task T1 - {"due":null,"completed":true}',
  ]);
});

test('bad input is an error result, not a throw', async () => {
  const { run } = setup();
  assert.equal((await run('updateCalendarEvent', { eventId: 'x', scope: 'sometimes' }, 1) as { success: boolean }).success, false);
  assert.equal((await run('deleteTask', {}, 1) as { success: boolean }).success, false);
});

test('only a later chat run in the same chat can confirm; scheduled tasks never can', async () => {
  const { calls, run } = setup();
  const p = await run('deleteTask', { taskId: 'T1' }, 1, 'C1') as { proposalId: string };
  assert.equal((await run('confirmDeletion', {}, 2, null) as { success: boolean }).success, false); // a cron task run
  assert.equal((await run('confirmDeletion', { proposalId: p.proposalId }, 3, null) as { success: boolean }).success, false);
  assert.equal((await run('confirmDeletion', { proposalId: p.proposalId }, 4, 'OTHER') as { success: boolean }).success, false);
  assert.deepEqual(calls, []);
  assert.equal((await run('confirmDeletion', {}, 5, 'C1') as { success: boolean }).success, true);
  assert.deepEqual(calls, ['delete-task T1 -']);
});

test('a delete proposed by a scheduled task cannot be confirmed', async () => {
  const { calls, run } = setup();
  const p = await run('deleteTask', { taskId: 'T1' }, 1, null) as { proposalId: string };
  assert.equal((await run('confirmDeletion', { proposalId: p.proposalId }, 2, 'C1') as { success: boolean }).success, false);
  assert.deepEqual(calls, []);
});
