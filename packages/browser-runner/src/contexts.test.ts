import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { disposeNewContexts, withContextCleanup, type ContextCdp } from './contexts.ts';

/** A fake browser: `contexts` are the non-default ones (CDP never lists the default context). */
function fakeBrowser(initial: string[]) {
  const contexts = new Set(initial);
  const calls: string[] = [];
  let closed = 0;
  const connect = async (): Promise<ContextCdp> => ({
    async send(method: string, params: any = {}) {
      calls.push(method);
      if (method === 'Target.getBrowserContexts') return { browserContextIds: [...contexts] };
      if (method === 'Target.disposeBrowserContext') {
        if (!contexts.delete(params.browserContextId)) throw new Error('Failed to find context');
        return {};
      }
      throw new Error(`unexpected ${method}`);
    },
    close() { closed++; },
  });
  return { contexts, calls, connect, closedCount: () => closed };
}

test('disposeNewContexts leaves contexts that existed before', async () => {
  const b = fakeBrowser(['old', 'new1', 'new2']);
  const cdp = await b.connect();
  assert.deepEqual(await disposeNewContexts(cdp, new Set(['old'])), ['new1', 'new2']);
  assert.deepEqual([...b.contexts], ['old']);
});

test('withContextCleanup disposes what the run left behind, also when the run throws', async () => {
  const b = fakeBrowser(['keep']);
  const out = await withContextCleanup(b.connect, async () => {
    b.contexts.add('hunt-ctx'); // Playwright MCP --isolated, killed before closing it
    return 'ok';
  }, () => {});
  assert.equal(out, 'ok');
  assert.deepEqual([...b.contexts], ['keep']);
  assert.equal(b.closedCount(), 2);

  await assert.rejects(withContextCleanup(b.connect, async () => {
    b.contexts.add('ctx2');
    throw new Error('claude died');
  }, () => {}), /claude died/);
  assert.deepEqual([...b.contexts], ['keep']);
  // never anything but listing and disposing contexts — no cookie/storage clearing
  assert.ok(b.calls.every((m) => m === 'Target.getBrowserContexts' || m === 'Target.disposeBrowserContext'));
});

test('withContextCleanup does nothing when the contexts before the run are unknown', async () => {
  const b = fakeBrowser([]);
  let first = true;
  const connect = async () => {
    if (first) { first = false; return null; } // Chrome not reachable before the run
    return b.connect();
  };
  await withContextCleanup(connect, async () => { b.contexts.add('someone-elses'); }, () => {});
  assert.deepEqual([...b.contexts], ['someone-elses']);
});

test('the isolated MCP config is the normal one plus --isolated', () => {
  const normal = JSON.parse(readFileSync(new URL('../agent/.mcp.json', import.meta.url), 'utf8'));
  const iso = JSON.parse(readFileSync(new URL('../agent/.mcp.isolated.json', import.meta.url), 'utf8'));
  const a = normal.mcpServers.playwright.args as string[];
  const b = iso.mcpServers.playwright.args as string[];
  assert.deepEqual(b.filter((x) => x !== '--isolated'), a);
  assert.ok(b.includes('--isolated'));
  assert.ok(!b.includes('--allow-unrestricted-file-access'));
});
