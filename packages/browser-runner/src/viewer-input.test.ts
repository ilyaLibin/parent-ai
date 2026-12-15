import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toCdp } from './viewer-input.ts';
import { chromeArgs, profileChromePids } from './chrome.ts';

test('toCdp tap scales', () => {
  const calls = toCdp({ t: 'tap', x: 10, y: 20 }, 2);
  assert.deepEqual(calls.map((c) => c.method), ['Input.dispatchMouseEvent', 'Input.dispatchMouseEvent']);
  assert.deepEqual(calls.map((c) => (c.params as any).type), ['mousePressed', 'mouseReleased']);
  for (const c of calls) {
    assert.equal((c.params as any).x, 20);
    assert.equal((c.params as any).y, 40);
    assert.equal((c.params as any).button, 'left');
    assert.equal((c.params as any).clickCount, 1);
  }
});

test('toCdp hebrew text', () => {
  assert.deepEqual(toCdp({ t: 'text', text: 'שלום' }, 1), [{ method: 'Input.insertText', params: { text: 'שלום' } }]);
});

test('toCdp enter', () => {
  const calls = toCdp({ t: 'key', key: 'Enter' }, 1);
  assert.deepEqual(calls.map((c) => (c.params as any).type), ['keyDown', 'keyUp']);
  assert.ok(calls.every((c) => (c.params as any).windowsVirtualKeyCode === 13 && c.method === 'Input.dispatchKeyEvent'));
  assert.equal((calls[0].params as any).text, '\r');
});

test('toCdp scroll and back', () => {
  const [wheel] = toCdp({ t: 'scroll', dx: 0, dy: 120, x: 5, y: 6 }, 1);
  assert.deepEqual(wheel, { method: 'Input.dispatchMouseEvent', params: { type: 'mouseWheel', x: 5, y: 6, deltaX: 0, deltaY: 120 } });
  assert.equal(toCdp({ t: 'back' }, 1)[0].method, 'Runtime.evaluate');
});

test('toCdp ignores non-input messages', () => {
  assert.deepEqual(toCdp({ t: 'done' }, 1), []);
  assert.deepEqual(toCdp({ t: 'size', w: 1, h: 1, dpr: 1 }, 1), []);
});

test('toCdp desktop mouse: move with a held button, press with click count and modifiers', () => {
  const [move] = toCdp({ t: 'mouse', kind: 'move', x: 10, y: 20, button: 'left', buttons: 1, clicks: 0, mods: 0 }, 1);
  assert.deepEqual(move, { method: 'Input.dispatchMouseEvent', params: { type: 'mouseMoved', x: 10, y: 20, button: 'left', buttons: 1, clickCount: 0, modifiers: 0 } });
  const [down] = toCdp({ t: 'mouse', kind: 'down', x: 1, y: 2, button: 'right', buttons: 2, clicks: 2, mods: 8 }, 1);
  assert.equal((down.params as any).type, 'mousePressed');
  assert.equal((down.params as any).button, 'right');
  assert.equal((down.params as any).clickCount, 2);
  assert.equal((down.params as any).modifiers, 8);
  assert.equal((toCdp({ t: 'mouse', kind: 'up', x: 1, y: 2, button: 'left', buttons: 0, clicks: 1, mods: 0 }, 1)[0].params as any).type, 'mouseReleased');
});

test('toCdp named keys without text use rawKeyDown and carry modifiers', () => {
  const calls = toCdp({ t: 'key', key: 'ArrowLeft', mods: 8 }, 1);
  assert.deepEqual(calls.map((c) => (c.params as any).type), ['rawKeyDown', 'keyUp']);
  assert.ok(calls.every((c) => (c.params as any).windowsVirtualKeyCode === 37 && (c.params as any).modifiers === 8));
  assert.equal((toCdp({ t: 'key', key: 'Backspace' }, 1)[0].params as any).type, 'rawKeyDown');
  assert.deepEqual(toCdp({ t: 'key', key: 'F13' as any }, 1), []);
});

test('toCdp editing shortcuts become Chrome editing commands', () => {
  const [down] = toCdp({ t: 'shortcut', name: 'selectAll' }, 1);
  assert.equal(down.method, 'Input.dispatchKeyEvent');
  assert.deepEqual((down.params as any).commands, ['selectAll']);
  assert.equal((down.params as any).modifiers, 4);
  assert.deepEqual(toCdp({ t: 'shortcut', name: 'rm -rf' as any }, 1), []);
});

test('toCdp reload', () => {
  assert.deepEqual(toCdp({ t: 'reload' }, 1), [{ method: 'Page.reload', params: {} }]);
});

test('chromeArgs: DevTools over a pipe only, never a TCP port; the agent profile', () => {
  const a = chromeArgs('/Users/u/.browser-runner/chrome-profile');
  assert.ok(a.includes('--remote-debugging-pipe'));
  assert.ok(!a.some((x) => x.startsWith('--remote-debugging-port') || x.startsWith('--remote-debugging-address')));
  assert.ok(a.includes('--user-data-dir=/Users/u/.browser-runner/chrome-profile')); // outside Claude's workspace
});

test('profileChromePids: only main Chrome processes on exactly our profile', () => {
  const bin = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const prof = '/Users/u/.browser-runner/chrome-profile';
  const ps = [
    `  1220 ${bin}`, // the owner's everyday Chrome
    `74915 ${bin} --user-data-dir=${prof} --remote-debugging-port=9333 about:blank`,
    `  500 ${bin} --user-data-dir=${prof}-old --remote-debugging-pipe`,
    `  501 /Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Framework.framework/Helpers/Google Chrome Helper --type=renderer --user-data-dir=${prof}`,
    `  502 ${bin} --remote-debugging-pipe --user-data-dir=${prof}`,
  ].join('\n');
  assert.deepEqual(profileChromePids(ps, prof, bin), [74915, 502]);
});

test('I4: Playwright MCP keeps its default file:// block and gets the endpoint only from the runner', async () => {
  const { readFileSync } = await import('node:fs');
  const mcp = readFileSync(new URL('../agent/.mcp.json', import.meta.url), 'utf8');
  assert.ok(!mcp.includes('--allow-unrestricted-file-access'));
  assert.ok(mcp.includes('--cdp-endpoint') && mcp.includes('${BROWSER_CDP_ENDPOINT}'));
  assert.ok(!/127\.0\.0\.1|9333/.test(mcp));
});

test('I3: the workspace holds no runner state', async () => {
  const { stateDir, workspaceDir } = await import('./config.ts');
  assert.equal(workspaceDir('/Users/u'), '/Users/u/browser-agent');
  assert.equal(stateDir('/Users/u'), '/Users/u/.browser-runner');
});
