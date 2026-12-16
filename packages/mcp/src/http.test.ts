import { test } from 'node:test';
import assert from 'node:assert/strict';
import { accessLine } from './http.js';

test('accessLine has no secret and a sanitized IP', () => {
  assert.equal(accessLine(true, '34.1.2.3'), '[mcp-access] ok=1 cf=34.1.2.3');
  assert.equal(accessLine(false, undefined), '[mcp-access] ok=0 cf=-');
  const injected = accessLine(false, '1.2.3.4\n[mcp-access] ok=1');
  assert.match(injected, /^\[mcp-access\] ok=0 cf=[0-9a-fA-F.:]+$/);
});
