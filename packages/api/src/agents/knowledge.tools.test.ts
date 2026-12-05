import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createKnowledge, getKnowledgeByName } from '@parent-ai/shared';
import { executeTool } from './tool-registry.js';

test('system_prompt can only be added to, never overwritten', async () => {
  createKnowledge({ name: 'system_prompt', content: '1. Always link created events.' });
  const lost = (await executeTool('saveKnowledge', { name: 'system_prompt', content: '1. Something else entirely.' })) as any;
  assert.equal(lost.success, false);
  assert.match(lost.error, /append/i);
  assert.equal(getKnowledgeByName('system_prompt')!.content, '1. Always link created events.');

  const appended = (await executeTool('saveKnowledge', { name: 'system_prompt', content: '1. Always link created events.\n2. Answer briefly.' })) as any;
  assert.equal(appended.success, true);
  assert.match(getKnowledgeByName('system_prompt')!.content, /Answer briefly/);
});

test('other knowledge entries are still replaced as before', async () => {
  createKnowledge({ name: 'some_notes', content: 'old' });
  assert.equal(((await executeTool('saveKnowledge', { name: 'some_notes', content: 'new' })) as any).success, true);
  assert.equal(getKnowledgeByName('some_notes')!.content, 'new');
});
