import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from './store.ts';
import { TabJanitor, KEEP_AFTER_END_MS, RESTART_UPTIME_MS, EMERGENCY_RSS_BYTES, restartReason, type BrowserOps } from './tabs.ts';
import { parseEtime, parsePsRows, treeRss, type ChromeStats, type PageInfo } from './chrome.ts';

const GB = 1024 ** 3;

function fakeBrowser(initial: PageInfo[], stats: ChromeStats = { pid: 1, uptimeMs: 3600_000, rssBytes: GB, processes: 10 }) {
  let n = 100;
  const b: { pages: PageInfo[]; stats: ChromeStats; restarts: number; up: boolean; ops: BrowserOps } = {
    pages: [...initial],
    stats,
    restarts: 0,
    up: true,
    ops: {
      pages: async () => (b.up ? b.pages.map((p) => ({ ...p })) : null),
      closeTab: async (id: string) => { b.pages = b.pages.filter((p) => p.id !== id); },
      openBlank: async () => { b.pages.push({ id: `t${n++}`, url: 'about:blank' }); },
      stats: async () => b.stats,
      restart: async () => { b.restarts++; b.pages = [{ id: `t${n++}`, url: 'about:blank' }]; },
    },
  };
  return b;
}

function setup(pages: PageInfo[], opts: { stats?: ChromeStats; busy?: boolean; watched?: boolean; at?: string } = {}) {
  let clock = new Date(opts.at ?? '2026-12-15T12:00:00');
  const store = new Store(join(mkdtempSync(join(tmpdir(), 'tabs-')), 'r.db'), () => clock.getTime());
  const b = fakeBrowser(pages, opts.stats);
  const flags = { busy: opts.busy ?? false, watched: opts.watched ?? false };
  const j = new TabJanitor({
    store, browser: b.ops, busy: () => flags.busy, watched: () => flags.watched, now: () => clock, log: () => undefined,
  });
  return { store, b, j, flags, setClock: (iso: string) => { clock = new Date(iso); } };
}

const ids = (pages: PageInfo[]) => pages.map((p) => p.id).sort();

test('a run owns the tabs it opened', async () => {
  const s = setup([{ id: 'old', url: 'https://a.test' }]);
  const t = s.store.createTask('42', 'p');
  const before = await s.j.beforeRun();
  s.b.pages.push({ id: 'new1', url: 'https://b.test' }, { id: 'new2', url: 'https://c.test' });
  await s.j.afterRun(t.id, before);
  assert.deepEqual(s.store.taskTabs().map((o) => o.targetId).sort(), ['new1', 'new2']);
  assert.ok(s.store.taskTabs().every((o) => o.taskId === t.id));
});

test('ended task: tabs stay 24 h, then close; active tasks keep theirs', async () => {
  const s = setup([{ id: 'keep', url: 'about:blank' }, { id: 'a1', url: 'https://a.test' }, { id: 'b1', url: 'https://b.test' }]);
  const a = s.store.createTask('42', 'a');
  const b = s.store.createTask('42', 'b');
  s.store.addTaskTabs(a.id, ['a1']);
  s.store.addTaskTabs(b.id, ['b1']);
  s.store.setStatus(a.id, 'done');
  s.store.setStatus(b.id, 'waiting_user');
  assert.equal(await s.j.sweep(), 0);
  s.setClock(new Date(Date.parse('2026-12-15T12:00:00') + KEEP_AFTER_END_MS + 1000).toISOString());
  assert.equal(await s.j.sweep(), 1);
  assert.deepEqual(ids(s.b.pages), ['b1', 'keep']);
  assert.deepEqual(s.store.taskTabs().map((o) => o.targetId), ['b1']);
});

test('silent task: tabs close as soon as it ended', async () => {
  const s = setup([{ id: 'x', url: 'about:blank' }, { id: 'h1', url: 'https://hunt.test' }]);
  const t = s.store.createTask('42', 'hunt', { silent: true });
  s.store.addTaskTabs(t.id, ['h1']);
  s.store.setStatus(t.id, 'running');
  assert.equal(await s.j.sweep(), 0);
  s.store.setStatus(t.id, 'done');
  assert.equal(await s.j.sweep(), 1);
  assert.deepEqual(ids(s.b.pages), ['x']);
});

test('sweep waits while the live view is watched, and never leaves Chrome without a tab', async () => {
  const s = setup([{ id: 'h1', url: 'https://hunt.test' }], { watched: true });
  const t = s.store.createTask('42', 'hunt', { silent: true });
  s.store.addTaskTabs(t.id, ['h1']);
  s.store.setStatus(t.id, 'failed');
  assert.equal(await s.j.sweep(), 0);
  s.flags.watched = false;
  assert.equal(await s.j.sweep(), 1);
  assert.equal(s.b.pages.length, 1);
  assert.equal(s.b.pages[0].url, 'about:blank');
});

test('tabs closed by hand are forgotten', async () => {
  const s = setup([{ id: 'x', url: 'about:blank' }]);
  const t = s.store.createTask('42', 'p');
  s.store.addTaskTabs(t.id, ['gone']);
  await s.j.sweep();
  assert.deepEqual(s.store.taskTabs(), []);
});

test('nightly: only in the window, once a night, only when idle', async () => {
  const s = setup([{ id: 'a', url: 'https://a.test' }], { at: '2026-12-15T12:00:00' });
  assert.equal(await s.j.nightly(), null); // daytime
  s.setClock('2026-12-16T03:10:00');
  s.flags.busy = true;
  assert.equal(await s.j.nightly(), null);
  s.flags.busy = false;
  s.flags.watched = true;
  assert.equal(await s.j.nightly(), null);
  s.flags.watched = false;
  const q = s.store.createTask('42', 'queued one');
  assert.equal(await s.j.nightly(), null);
  s.store.setStatus(q.id, 'done');
  const r = await s.j.nightly();
  assert.ok(r);
  s.b.pages.push({ id: 'b', url: 'https://b.test' });
  s.setClock('2026-12-16T04:10:00');
  assert.equal(await s.j.nightly(), null); // already ran tonight
  s.setClock('2026-12-17T03:10:00');
  assert.ok(await s.j.nightly());
});

test('nightly closes everything not owned by an active task, keeps one about:blank', async () => {
  const s = setup([
    { id: 'blank1', url: 'about:blank' }, { id: 'blank2', url: 'about:blank' },
    { id: 'old', url: 'https://old.test' }, { id: 'done1', url: 'https://d.test' }, { id: 'wait1', url: 'https://w.test' },
  ], { at: '2026-12-16T03:30:00' });
  const d = s.store.createTask('42', 'done');
  const w = s.store.createTask('42', 'waiting');
  s.store.addTaskTabs(d.id, ['done1']);
  s.store.addTaskTabs(w.id, ['wait1']);
  s.store.setStatus(d.id, 'done');
  s.store.setStatus(w.id, 'waiting_login');
  const r = (await s.j.nightly())!;
  assert.deepEqual(ids(s.b.pages), ['blank1', 'wait1']);
  assert.equal(r.closed, 3);
  assert.equal(r.restarted, false);
});

test('nightly opens a blank tab when none is left', async () => {
  const s = setup([{ id: 'a', url: 'https://a.test' }, { id: 'b', url: 'https://b.test' }], { at: '2026-12-16T03:30:00' });
  await s.j.nightly();
  assert.equal(s.b.pages.length, 1);
  assert.equal(s.b.pages[0].url, 'about:blank');
});

test('nightly restarts an old or heavy Chrome, but not while a task waits', async () => {
  const old: ChromeStats = { pid: 1, uptimeMs: RESTART_UPTIME_MS + 1, rssBytes: GB, processes: 20 };
  const s = setup([{ id: 'a', url: 'about:blank' }], { at: '2026-12-16T03:30:00', stats: old });
  const w = s.store.createTask('42', 'waiting');
  s.store.setStatus(w.id, 'waiting_user');
  const r1 = (await s.j.nightly())!;
  assert.equal(r1.restarted, false);
  assert.match(r1.reason, /skipped/);
  assert.equal(s.b.restarts, 0);

  const s2 = setup([{ id: 'a', url: 'about:blank' }], { at: '2026-12-16T03:30:00', stats: { ...old, uptimeMs: 1000, rssBytes: 2.6 * GB } });
  const r2 = (await s2.j.nightly())!;
  assert.equal(r2.restarted, true);
  assert.equal(s2.b.restarts, 1);
  assert.ok(s2.store.getMeta('last_restart'));

  const s3 = setup([{ id: 'a', url: 'about:blank' }], { at: '2026-12-16T03:30:00' });
  assert.equal((await s3.j.nightly())!.restarted, false);
});

test('memory guard: restarts an idle Chrome over 3 GB, at most once an hour', async () => {
  const heavy: ChromeStats = { pid: 1, uptimeMs: 1000, rssBytes: EMERGENCY_RSS_BYTES + 1, processes: 30 };
  const s = setup([{ id: 'a', url: 'about:blank' }], { stats: heavy, busy: true });
  assert.equal(await s.j.memoryGuard(), false);
  s.flags.busy = false;
  assert.equal(await s.j.memoryGuard(), true);
  assert.equal(await s.j.memoryGuard(), false); // within the hour
  s.setClock('2026-12-15T13:30:00');
  assert.equal(await s.j.memoryGuard(), true);
  s.b.stats = { ...heavy, rssBytes: 2 * GB };
  s.setClock('2026-12-15T15:30:00');
  assert.equal(await s.j.memoryGuard(), false);
});

test('Chrome down: nothing happens, health says so', async () => {
  const s = setup([{ id: 'a', url: 'https://a.test' }], { at: '2026-12-16T03:30:00' });
  s.b.up = false;
  assert.equal(await s.j.sweep(), 0);
  assert.equal(await s.j.nightly(), null);
  assert.equal(s.store.getMeta('nightly_date'), null); // tried again later
  assert.equal((await s.j.health()).up, false);
});

test('health: tab counts and memory, no URLs', async () => {
  const s = setup([{ id: 'a', url: 'https://secret.test/x' }, { id: 'b', url: 'about:blank' }],
    { stats: { pid: 7, uptimeMs: 36 * 3600_000, rssBytes: 1.5 * GB, processes: 22 } });
  const t = s.store.createTask('42', 'p');
  s.store.addTaskTabs(t.id, ['a']);
  const h = await s.j.health();
  assert.deepEqual({ up: h.up, tabs: h.tabs, taskTabs: h.taskTabs, rssMB: h.rssMB, uptimeHours: h.uptimeHours, processes: h.processes },
    { up: true, tabs: 2, taskTabs: 1, rssMB: 1536, uptimeHours: 36, processes: 22 });
  assert.ok(!JSON.stringify(h).includes('secret.test'));
});

test('restartReason', () => {
  assert.equal(restartReason({ pid: 1, uptimeMs: 1000, rssBytes: GB, processes: 1 }), null);
  assert.match(restartReason({ pid: 1, uptimeMs: RESTART_UPTIME_MS + 1, rssBytes: GB, processes: 1 })!, /^up 72 h/);
  assert.match(restartReason({ pid: 1, uptimeMs: 1000, rssBytes: 2.6 * GB, processes: 1 })!, /^memory 2\.6 GB/);
});

test('ps parsing: etime and process-tree RSS', () => {
  assert.equal(parseEtime('05:03'), 303_000);
  assert.equal(parseEtime('1:00:00'), 3600_000);
  assert.equal(parseEtime('100-08:33:53'), ((100 * 24 + 8) * 3600 + 33 * 60 + 53) * 1000);
  assert.equal(parseEtime('junk'), 0);
  const rows = parsePsRows('  1 0 500\n 10 1 100\n 11 10 50\n 12 1 25\n 20 0 999\nbad line\n');
  assert.deepEqual(treeRss(rows, 1), { rssKb: 675, count: 4 });
  assert.deepEqual(treeRss(rows, 99), { rssKb: 0, count: 0 });
});
