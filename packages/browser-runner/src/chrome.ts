import { execFile, spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { Cdp } from './cdp.ts';

// Keeps the agent's own Chrome running: separate profile, DevTools only on loopback, on a
// port of its own (9222 is often taken by a person's everyday Chrome with debugging on).

export const CDP_PORT = 9333;
export const CDP_HTTP = `http://127.0.0.1:${CDP_PORT}`;
const CHROME_BIN = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

/** Outside Claude's workspace: the profile holds the owner's cookies. */
export function profileDir(home: string): string {
  return join(home, '.browser-runner', 'chrome-profile');
}

/** The endpoint is ours only if the process listening on it runs with our profile. */
export function ownsEndpoint(listenerCommand: string | null, profile: string): boolean {
  if (!listenerCommand) return false;
  return listenerCommand.split(/\s+--/).some((arg) => arg === `user-data-dir=${profile}`);
}

/** Command line of the process listening on a local TCP port (macOS/Linux: lsof + ps). */
export async function listenerCommand(port: number): Promise<string | null> {
  const run = promisify(execFile);
  try {
    const { stdout } = await run('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t']);
    const pid = stdout.trim().split('\n')[0];
    if (!pid) return null;
    return (await run('ps', ['-o', 'command=', '-p', pid])).stdout.trim() || null;
  } catch {
    return null;
  }
}

export function chromeArgs(home: string): string[] {
  return [
    `--user-data-dir=${profileDir(home)}`,
    `--remote-debugging-port=${CDP_PORT}`,
    '--remote-debugging-address=127.0.0.1',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=Translate',
    'about:blank',
  ];
}

export async function cdpVersion(): Promise<{ webSocketDebuggerUrl: string } | null> {
  try {
    const r = await fetch(`${CDP_HTTP}/json/version`, { signal: AbortSignal.timeout(2000) });
    return r.ok ? ((await r.json()) as { webSocketDebuggerUrl: string }) : null;
  } catch {
    return null;
  }
}

export class ChromeKeeper {
  private home: string;
  private timer: NodeJS.Timeout | null = null;
  private starting: Promise<void> | null = null;

  constructor(home: string) {
    this.home = home;
  }

  async start(): Promise<void> {
    await this.ensure();
    this.timer = setInterval(() => void this.ensure(), 30_000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** Our Chrome's DevTools endpoint, or null when it isn't up (or the port belongs to someone else). */
  async endpoint(): Promise<{ webSocketDebuggerUrl: string } | null> {
    const v = await cdpVersion();
    if (v && !ownsEndpoint(await listenerCommand(CDP_PORT), profileDir(this.home))) {
      console.error(`[chrome] port ${CDP_PORT} answers but not from the agent profile — refusing to use it`);
      return null;
    }
    return v;
  }

  /** Start Chrome if its DevTools endpoint doesn't answer; resolves once it does (or after ~15 s). */
  ensure(): Promise<void> {
    this.starting ??= (async () => {
      if (await this.endpoint()) return;
      if (await cdpVersion()) return; // port taken by another browser: don't start a second one
      await this.launch();
    })().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private async launch(): Promise<void> {
    mkdirSync(profileDir(this.home), { recursive: true });
    console.log('[chrome] starting');
    const child = spawn(CHROME_BIN, chromeArgs(this.home), { detached: true, stdio: 'ignore' });
    child.unref();
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 500));
      if (await this.endpoint()) return;
    }
    console.error('[chrome] DevTools endpoint did not come up');
  }

  /** Our Chrome's main process id (the one listening on the DevTools port), if it is ours. */
  async pid(): Promise<number | null> {
    if (!(await this.endpoint())) return null;
    try {
      const { stdout } = await promisify(execFile)('lsof', ['-nP', `-iTCP:${CDP_PORT}`, '-sTCP:LISTEN', '-t']);
      const pid = Number(stdout.trim().split('\n')[0]);
      return pid > 0 ? pid : null;
    } catch {
      return null;
    }
  }

  /** One short browser-level CDP connection for a command (tabs, close). */
  private async withCdp<T>(fn: (cdp: Cdp) => Promise<T>): Promise<T | null> {
    const v = await this.endpoint();
    if (!v) return null;
    const cdp = await Cdp.connect(v.webSocketDebuggerUrl);
    try {
      return await fn(cdp);
    } finally {
      cdp.close();
    }
  }

  /** Open tabs (CDP page targets, not devtools), or null when our Chrome isn't up. */
  async pages(): Promise<PageInfo[] | null> {
    return this.withCdp(async (cdp) => {
      const { targetInfos } = await cdp.send('Target.getTargets');
      return (targetInfos as { targetId: string; type: string; url: string }[])
        .filter((t) => t.type === 'page' && !t.url.startsWith('devtools://'))
        .map((t) => ({ id: t.targetId, url: t.url }));
    });
  }

  async closeTab(targetId: string): Promise<void> {
    await this.withCdp((cdp) => cdp.send('Target.closeTarget', { targetId }).catch(() => undefined));
  }

  async openBlank(): Promise<void> {
    await this.withCdp((cdp) => cdp.send('Target.createTarget', { url: 'about:blank' }));
  }

  /** Main process uptime and the RSS of its whole process tree. */
  async stats(): Promise<ChromeStats | null> {
    const pid = await this.pid();
    if (!pid) return null;
    const run = promisify(execFile);
    try {
      const etime = (await run('ps', ['-o', 'etime=', '-p', String(pid)])).stdout.trim();
      const table = (await run('ps', ['-axo', 'pid=,ppid=,rss='], { maxBuffer: 8 * 1024 * 1024 })).stdout;
      const tree = treeRss(parsePsRows(table), pid);
      return { pid, uptimeMs: parseEtime(etime), rssBytes: tree.rssKb * 1024, processes: tree.count };
    } catch {
      return null;
    }
  }

  /**
   * Quit Chrome the polite way (Browser.close: tabs closed, profile and cookies flushed and kept)
   * and start it again. ensure() calls share this promise, so nothing starts a second Chrome
   * while the old one is still shutting down. Never kills it: if it doesn't exit, it stays.
   */
  restart(): Promise<void> {
    if (this.starting) return this.starting;
    this.starting = (async () => {
      const pid = await this.pid();
      if (!pid) return;
      console.log(`[chrome] restarting (pid ${pid})`);
      await this.withCdp((cdp) => cdp.send('Browser.close').catch(() => undefined)).catch(() => undefined);
      for (let i = 0; i < 60 && alive(pid); i++) await new Promise((r) => setTimeout(r, 500));
      if (alive(pid)) {
        console.error('[chrome] did not exit after Browser.close — left running');
        return;
      }
      await this.launch();
    })().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }
}

export interface PageInfo { id: string; url: string }
export interface ChromeStats { pid: number; uptimeMs: number; rssBytes: number; processes: number }

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** ps etime: [[dd-]hh:]mm:ss → ms. */
export function parseEtime(s: string): number {
  const m = s.trim().match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/);
  if (!m) return 0;
  const [, d, h, mi, se] = m;
  return (((Number(d ?? 0) * 24 + Number(h ?? 0)) * 60 + Number(mi)) * 60 + Number(se)) * 1000;
}

export function parsePsRows(text: string): { pid: number; ppid: number; rssKb: number }[] {
  return text.split('\n').map((l) => l.trim().split(/\s+/).map(Number))
    .filter((a) => a.length === 3 && a.every((n) => Number.isFinite(n)))
    .map(([pid, ppid, rssKb]) => ({ pid, ppid, rssKb }));
}

/** RSS (KB) and process count of `root` and all its descendants. */
export function treeRss(rows: { pid: number; ppid: number; rssKb: number }[], root: number): { rssKb: number; count: number } {
  const kids = new Map<number, typeof rows>();
  for (const r of rows) kids.set(r.ppid, [...(kids.get(r.ppid) ?? []), r]);
  const self = rows.find((r) => r.pid === root);
  if (!self) return { rssKb: 0, count: 0 };
  let rssKb = 0;
  let count = 0;
  const stack = [self];
  const seen = new Set<number>();
  while (stack.length) {
    const r = stack.pop()!;
    if (seen.has(r.pid)) continue;
    seen.add(r.pid);
    rssKb += r.rssKb;
    count++;
    stack.push(...(kids.get(r.pid) ?? []));
  }
  return { rssKb, count };
}
