import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleSite } from './site-command.js';

const owner = '1234';

test('/site from the owner chat sends the report', async () => {
  const sent: string[] = [];
  const ok = await handleSite(1234, 1234, { ownerChatId: owner, fetchReport: async () => 'REPORT', reply: async (t) => void sent.push(t) });
  assert.equal(ok, true);
  assert.deepEqual(sent, ['REPORT']);
});

test('/site from another chat (or another sender in a group) does nothing', async () => {
  let fetched = 0;
  const sent: string[] = [];
  const deps = { ownerChatId: owner, fetchReport: async () => (fetched++, 'REPORT'), reply: async (t: string) => void sent.push(t) };
  assert.equal(await handleSite(999, 999, deps), false);
  assert.equal(await handleSite(-100555, 1234, deps), false);
  assert.equal(await handleSite(1234, 777, deps), false);
  assert.equal(await handleSite(1234, 1234, { ...deps, ownerChatId: undefined }), false);
  assert.equal(fetched, 0);
  assert.deepEqual(sent, []);
});

test('/site says so when the api fails', async () => {
  const sent: string[] = [];
  await handleSite(1234, 1234, { ownerChatId: owner, fetchReport: async () => { throw new Error('HTTP 500'); }, reply: async (t) => void sent.push(t) });
  assert.match(sent[0], /^נתוני האתר לא זמינים: HTTP 500/);
});
