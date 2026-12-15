import { ACTIVE, type Store } from './store.ts';
import type { ChromeStats, PageInfo } from './chrome.ts';

// Keeps the agent's Chrome from piling up tabs and memory (it otherwise runs for weeks):
// - every run's new tabs belong to its task; once the task has ended they are closed after
//   KEEP_AFTER_END_MS (a follow-up within that time still finds its tabs and cart), and right
//   away for silent tasks (the api's weekly searches, which nobody continues);
// - once a night, when no task is running or queued and nobody watches the live view: close
//   every tab not owned by an active task (keeping one about:blank), and restart Chrome
//   gracefully when it has been up too long or uses too much memory — only when no task is
//   active at all, since a restart loses the tabs a waiting task left open;
// - any time, the same idle restart once Chrome's memory passes EMERGENCY_RSS.
// Cookies and the profile are never touched: a restart is Browser.close + start again.

export const KEEP_AFTER_END_MS = 24 * 3600_000;
export const NIGHT_FROM_HOUR = 3;
export const NIGHT_TO_HOUR = 6;
export const RESTART_UPTIME_MS = 3 * 24 * 3600_000;
export const RESTART_RSS_BYTES = 2.5 * 1024 ** 3;
export const EMERGENCY_RSS_BYTES = 3 * 1024 ** 3;
const EMERGENCY_GAP_MS = 3600_000;
export const TICK_MS = 5 * 60_000;

export interface BrowserOps {
  /** null = our Chrome is not up (do nothing). */
  pages(): Promise<PageInfo[] | null>;
  closeTab(targetId: string): Promise<void>;
  openBlank(): Promise<void>;
  stats(): Promise<ChromeStats | null>;
  restart(): Promise<void>;
}

export interface JanitorDeps {
  store: Store;
  browser: BrowserOps;
  /** A claude browser process is alive right now. */
  busy: () => boolean;
  /** Someone has the live view open. */
  watched: () => boolean;
  now?: () => Date;
  log?: (line: string) => void;
}

export interface NightlyReport { at: string; closed: number; kept: number; restarted: boolean; reason: string }

export class TabJanitor {
  private d: JanitorDeps;
  private now: () => Date;
  private log: (line: string) => void;
  private running = false;

  constructor(deps: JanitorDeps) {
    this.d = deps;
    this.now = deps.now ?? (() => new Date());
    this.log = deps.log ?? ((l) => console.log(`[tabs] ${l}`));
  }

  /** Tab ids before a run, so afterRun can tell which tabs the run opened. */
  async beforeRun(): Promise<Set<string>> {
    return new Set(((await this.d.browser.pages().catch(() => null)) ?? []).map((p) => p.id));
  }

  async afterRun(taskId: number, before: Set<string>): Promise<void> {
    const pages = await this.d.browser.pages().catch(() => null);
    if (!pages) return;
    const opened = pages.map((p) => p.id).filter((id) => !before.has(id));
    if (opened.length) this.d.store.addTaskTabs(taskId, opened);
  }

  /** Close the tabs of tasks that ended (silent: at once; others: KEEP_AFTER_END_MS later). */
  async sweep(): Promise<number> {
    const n = await this.exclusive(async () => {
      if (this.d.watched()) return 0;
      const pages = await this.d.browser.pages().catch(() => null);
      if (!pages) return 0;
      const open = new Set(pages.map((p) => p.id));
      const owned = this.d.store.taskTabs();
      this.d.store.forgetTabs(owned.filter((o) => !open.has(o.targetId)).map((o) => o.targetId));
      const now = this.now().getTime();
      const due = owned.filter((o) => {
        if (!open.has(o.targetId)) return false;
        const t = this.d.store.get(o.taskId);
        if (!t) return true;
        if (ACTIVE.includes(t.status)) return false;
        return t.silent || now - t.updatedAt >= KEEP_AFTER_END_MS;
      }).map((o) => o.targetId);
      const closed = await this.close(pages, due);
      if (closed) this.log(`closed ${closed} tab(s) of ended tasks`);
      return closed;
    });
    return n ?? 0;
  }

  /** The nightly cleanup; runs once per date, inside the night window, when idle. */
  async nightly(force = false): Promise<NightlyReport | null> {
    const now = this.now();
    const date = localDate(now);
    if (!force) {
      if (now.getHours() < NIGHT_FROM_HOUR || now.getHours() >= NIGHT_TO_HOUR) return null;
      if (this.d.store.getMeta('nightly_date') === date) return null;
    }
    if (!this.idle()) return null;
    return this.exclusive(async () => {
      const pages = await this.d.browser.pages().catch(() => null);
      if (!pages) return null;
      const activeOwned = new Set(this.d.store.taskTabs()
        .filter((o) => { const t = this.d.store.get(o.taskId); return !!t && ACTIVE.includes(t.status); })
        .map((o) => o.targetId));
      const keepBlank = pages.find((p) => !activeOwned.has(p.id) && p.url === 'about:blank');
      const victims = pages.filter((p) => !activeOwned.has(p.id) && p.id !== keepBlank?.id).map((p) => p.id);
      if (!keepBlank && victims.length) await this.d.browser.openBlank().catch(() => undefined);
      const closed = await this.close(pages, victims, true);
      const kept = pages.length - closed;

      const anyActive = this.d.store.list({ active: true }).length > 0;
      const stats = await this.d.browser.stats().catch(() => null);
      const why = stats ? restartReason(stats) : null;
      let restarted = false;
      let reason = why ?? 'not needed';
      if (why && anyActive) reason = `${why}, skipped: a task is active`;
      else if (why) {
        await this.d.browser.restart();
        this.d.store.setMeta('last_restart', JSON.stringify({ at: this.now().toISOString(), reason: why }));
        restarted = true;
      }
      const report: NightlyReport = { at: this.now().toISOString(), closed, kept, restarted, reason };
      this.d.store.setMeta('nightly_date', date);
      this.d.store.setMeta('nightly_last', JSON.stringify(report));
      this.log(`nightly: closed ${closed}, kept ${kept}, restart: ${reason}${stats ? ` (${fmtStats(stats)})` : ''}`);
      return report;
    });
  }

  /** Any time: restart an idle Chrome that passed EMERGENCY_RSS (at most once an hour). */
  async memoryGuard(): Promise<boolean> {
    if (!this.idle() || this.d.store.list({ active: true }).length) return false;
    const last = this.d.store.getMeta('last_restart');
    if (last && this.now().getTime() - Date.parse(JSON.parse(last).at) < EMERGENCY_GAP_MS) return false;
    const stats = await this.d.browser.stats().catch(() => null);
    if (!stats || stats.rssBytes <= EMERGENCY_RSS_BYTES) return false;
    return this.exclusive(async () => {
      const reason = `memory ${gb(stats.rssBytes)} GB > ${gb(EMERGENCY_RSS_BYTES)} GB`;
      this.log(`restart: ${reason}`);
      await this.d.browser.restart();
      this.d.store.setMeta('last_restart', JSON.stringify({ at: this.now().toISOString(), reason }));
      return true;
    }).then((r) => r ?? false);
  }

  async tick(): Promise<void> {
    await this.sweep().catch((e) => this.log(`sweep failed: ${e.message}`));
    await this.nightly().catch((e) => this.log(`nightly failed: ${e.message}`));
    await this.memoryGuard().catch((e) => this.log(`memory guard failed: ${e.message}`));
  }

  start(): NodeJS.Timeout {
    const t = setInterval(() => void this.tick(), TICK_MS);
    t.unref();
    return t;
  }

  /** For GET /health: counts only, no URLs. */
  async health() {
    const [pages, stats] = await Promise.all([
      this.d.browser.pages().catch(() => null),
      this.d.browser.stats().catch(() => null),
    ]);
    const open = new Set((pages ?? []).map((p) => p.id));
    const meta = (k: string) => { const v = this.d.store.getMeta(k); return v ? JSON.parse(v) : null; };
    return {
      up: !!pages,
      tabs: pages?.length ?? null,
      taskTabs: this.d.store.taskTabs().filter((o) => open.has(o.targetId)).length,
      pid: stats?.pid ?? null,
      processes: stats?.processes ?? null,
      rssMB: stats ? Math.round(stats.rssBytes / 1024 ** 2) : null,
      uptimeHours: stats ? Math.round(stats.uptimeMs / 360_000) / 10 : null,
      lastNightly: meta('nightly_last'),
      lastRestart: meta('last_restart'),
    };
  }

  private idle(): boolean {
    return !this.d.busy() && !this.d.watched() && !this.d.store.nextQueued() && !this.d.store.running();
  }

  /** Close `ids` (those still open); never leaves Chrome without a tab. */
  private async close(pages: PageInfo[], ids: string[], blankOpened = false): Promise<number> {
    if (!ids.length) return 0;
    if (!blankOpened && ids.length >= pages.length) await this.d.browser.openBlank().catch(() => undefined);
    for (const id of ids) await this.d.browser.closeTab(id).catch(() => undefined);
    this.d.store.forgetTabs(ids);
    return ids.length;
  }

  private async exclusive<T>(fn: () => Promise<T>): Promise<T | null> {
    if (this.running) return null;
    this.running = true;
    try {
      return await fn();
    } finally {
      this.running = false;
    }
  }
}

export function restartReason(s: ChromeStats): string | null {
  if (s.rssBytes > RESTART_RSS_BYTES) return `memory ${gb(s.rssBytes)} GB > ${gb(RESTART_RSS_BYTES)} GB`;
  if (s.uptimeMs > RESTART_UPTIME_MS) return `up ${Math.round(s.uptimeMs / 3600_000)} h > ${RESTART_UPTIME_MS / 3600_000} h`;
  return null;
}

function gb(bytes: number): string {
  return (bytes / 1024 ** 3).toFixed(1);
}

function fmtStats(s: ChromeStats): string {
  return `${s.processes} processes, ${gb(s.rssBytes)} GB, up ${Math.round(s.uptimeMs / 3600_000)} h`;
}

function localDate(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
