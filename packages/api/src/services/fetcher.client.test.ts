import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkMetadata, checkMedia, RecipeImportError } from './fetcher.client.js';

const JOB = '0123456789abcdef0123456789abcdef';

test('metadata from the fetcher is accepted only with a well-formed job id and cover', () => {
  assert.equal(checkMetadata({ jobId: JOB, cover: `${JOB}/cover.jpg` } as never).jobId, JOB);
  assert.equal(checkMetadata({ jobId: JOB, cover: null } as never).cover, null);
  assert.throws(() => checkMetadata({ jobId: '../../app/data', cover: null } as never), RecipeImportError);
  assert.throws(() => checkMetadata({ jobId: JOB, cover: '../x/cover.jpg' } as never), RecipeImportError);
});

test('media paths from the fetcher must stay inside the job', () => {
  const ok = checkMedia(JOB, { video: `${JOB}/video.mp4`, frames: [`${JOB}/frame1.jpg`] });
  assert.deepEqual(ok.frames, [`${JOB}/frame1.jpg`]);
  assert.throws(() => checkMedia(JOB, { video: '../app/data/messages.db', frames: [] }), RecipeImportError);
  assert.throws(() => checkMedia(JOB, { video: `${JOB}/video.mp4`, frames: ['../../etc/passwd'] }), RecipeImportError);
});

test('media without a video (normalize failed) is accepted', () => {
  assert.deepEqual(checkMedia(JOB, { video: null, frames: [`${JOB}/frame1.jpg`] }), { video: null, frames: [`${JOB}/frame1.jpg`] });
});
