import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planMediaOutcome } from './recipe.media.js';

test('media ok is used', () => assert.equal(planMediaOutcome(true, null), 'use'));
test('media failure with a complete caption saves without video', () => assert.equal(planMediaOutcome(true, new Error('x')), 'skip'));
test('media failure when the video is needed fails the import', () => assert.equal(planMediaOutcome(false, new Error('x')), 'fail'));
