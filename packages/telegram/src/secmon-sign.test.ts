import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'crypto';
import { secmonCallback, secmonOwner, secmonSign } from './secmon-sign.js';

test('signature matches the python verifier (same vector as test_secmon.py)', () => {
  const key = createHash('sha256').update('secmon:123:abc').digest();
  const expected = createHmac('sha256', key).update('1765880000000|callback|b|a1b2c3d4e5f6').digest('hex');
  assert.equal(secmonSign('123:abc', 1765880000000, 'callback', 'b', 'a1b2c3d4e5f6'), expected);
  assert.equal(expected, '67a9950d2c6cb8f9e6331976ef7fa2e5cb23ddbe96421f1f3ed8f9289e031e4c');
});

test('secmonCallback', () => {
  assert.deepEqual(secmonCallback('sm:b:a1b2c3d4e5f6'), { act: 'b', tok: 'a1b2c3d4e5f6' });
  assert.equal(secmonCallback('sm:b:../x'), null);
  assert.equal(secmonCallback('hunt:run:1'), null);
});

test('secmonOwner: owner chat and owner user only', () => {
  assert.equal(secmonOwner(42, 42, '42'), true);
  assert.equal(secmonOwner(-100, 42, '42'), false);
  assert.equal(secmonOwner(42, 7, '42'), false);
  assert.equal(secmonOwner(42, 42, undefined), false);
});
