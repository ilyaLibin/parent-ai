import { test } from 'node:test';
import assert from 'node:assert/strict';
import { autoRelogin } from './instagram.relogin.js';

test('autoRelogin starts a login', async () => {
  let auto: boolean | undefined;
  assert.equal(await autoRelogin(async (a) => { auto = a; return { status: 200, data: {} }; }), true);
  assert.equal(auto, true);
});

test('autoRelogin joins a running login', async () => {
  assert.equal(await autoRelogin(async () => ({ status: 409, data: { error: 'login_in_progress' } })), true);
});

test('autoRelogin refused', async () => {
  assert.equal(await autoRelogin(async () => ({ status: 409, data: { error: 'refused', reason: 'too_soon' } })), false);
});

test('autoRelogin fetcher down', async () => {
  assert.equal(await autoRelogin(async () => { throw new Error('down'); }), false);
});
