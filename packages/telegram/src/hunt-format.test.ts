import { test } from 'node:test';
import assert from 'node:assert/strict';
import { huntCallback, huntStatusLine } from './hunt-format.js';

test('huntCallback', () => {
  assert.deepEqual(huntCallback('hunt:run:3'), { action: 'run', huntId: 3 });
  assert.deepEqual(huntCallback('hunt:found:12'), { action: 'found', huntId: 12 });
  assert.equal(huntCallback('br:done:3'), null);
  assert.equal(huntCallback('hunt:delete:3'), null);
});

test('huntStatusLine', () => {
  const s = huntStatusLine({
    id: 1, name: 'מחסן עץ', status: 'active', endsAt: null, skillVersion: 3,
    schedule: { schedule: '0 6 * * 0', enabled: true },
    lastRun: { id: 4, status: 'failed', startedAt: Date.UTC(2026, 11, 13), error: 'boom' }, pendingFeedback: 2,
  });
  assert.ok(s.includes('פעיל') && s.includes('נכשלה (boom)') && s.includes('2 הנחיות ממתינות'));
});
