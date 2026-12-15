import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { promisify } from 'node:util';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { CdpHub } from './cdp-hub.ts';
import { CdpProxy } from './cdp-proxy.ts';

// Keeps the agent's own Chrome running: separate profile, and DevTools over a pipe only
// (--remote-debugging-pipe), never a TCP port. A DevTools port on the Mac's loopback is open to
// every Docker container (host.docker.internal → host 127.0.0.1) and has no auth; the pipe is
// reachable only by this process, which serves its clients through a token-protected proxy.
// Chrome is the runner's child now: a runner restart restarts Chrome (profile and logins kept).

export const CHROME_BIN = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const STARTUP_MS = 20_000;
const QUIT_MS = 20_000;

/** Outside Claude's workspace: the profile holds the owner's cookies. */
export function profileDir(home: string): string {
  return join(home, '.browser-runner', 'chrome-profile');
}

export function chromeArgs(profile: string): string[] {
  return [
    `--user-data-dir=${profile}`,
    '--remote-debugging-pipe',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=Translate',
    'about:blank',
  ];
}

/**
 * Main Chrome processes already using our profile (`ps -axo pid=,command=` output): a Chrome
 * left from an older runner (TCP DevTools) or from a runner that died. A new Chrome on the same
 * profile would only hand its window to that one and exit, so they are quit first.
 */
export function profileChromePids(psOutput: string, profile: string, bin = CHROME_BIN): number[] {
  const out: number[] = [];
  for (const line of psOutput.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(.*)$/);
    if (!m) continue;
    const cmd = m[2];
    if (!cmd.startsWith(`${bin} `) && cmd !== bin) continue;
    if (!` ${cmd.slice(bin.length)} `.includes(` --user-data-dir=${profile} `)) continue;
    out.push(Number(m[1]));
  }
  return out;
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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class ChromeKeeper {
  private profile: string;
  private bin: string;
  private extraArgs: string[];
  private timer: NodeJS.Timeout | null = null;
  private starting: Promise<void> | null = null;
  private child: ChildProcess | null = null;
  private ready = false;
  private stopping = false;
  readonly hub: CdpHub;
  readonly proxy: CdpProxy;

  /** `opts` are for tests: another binary/profile, extra flags (e.g. --headless=new). */
  constructor(home: string, opts: { profile?: string; bin?: string; extraArgs?: string[] } = {}) {
    this.profile = opts.profile ?? profileDir(home);
    this.bin = opts.bin ?? CHROME_BIN;
    this.extraArgs = opts.extraArgs ?? [];
    this.hub = new CdpHub((raw) => this.write(raw));
    this.proxy = new CdpProxy(this.hub, () => this.ready);
  }

  async start(): Promise<void> {
    await this.proxy.listen();
    await this.ensure();
    this.timer = setInterval(() => void this.ensure(), 30_000);
    this.timer.unref();
  }

  /** Quit Chrome politely (runner shutdown). */
  async stop(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    await this.quit();
    await this.proxy.close();
  }

  /** The proxy's browser endpoint (ws, with the token), or null while Chrome isn't up. */
  async endpoint(): Promise<{ webSocketDebuggerUrl: string } | null> {
    return this.ready ? { webSocketDebuggerUrl: this.proxy.browserWsUrl() } : null;
  }

  /** What Playwright MCP gets as --cdp-endpoint. Secret: it is full control of the browser. */
  cdpEndpoint(): string {
    return this.proxy.browserWsUrl();
  }

  /** Start Chrome if it isn't running; resolves once it answers (or after STARTUP_MS). */
  ensure(): Promise<void> {
    if (this.ready || this.stopping) return this.starting ?? Promise.resolve();
    this.starting ??= this.launch().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private async launch(): Promise<void> {
    await this.quitStale();
    mkdirSync(this.profile, { recursive: true });
    console.log('[chrome] starting (DevTools over a pipe)');
    const child = spawn(this.bin, [...chromeArgs(this.profile), ...this.extraArgs], {
      detached: true,
      stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
    });
    this.child = child;
    const input = child.stdio[3] as Writable;
    const output = child.stdio[4] as Readable;
    input.on('error', () => undefined);
    let buf = '';
    output.on('data', (d: Buffer) => {
      buf += d.toString('utf8');
      let i: number;
      while ((i = buf.indexOf('\0')) >= 0) {
        const msg = buf.slice(0, i);
        buf = buf.slice(i + 1);
        this.hub.fromChrome(msg);
      }
    });
    child.on('error', (e) => console.error('[chrome]', e.message));
    child.on('exit', (code, sig) => {
      if (this.child !== child) return;
      console.log(`[chrome] exited (${sig ?? code})`);
      this.child = null;
      this.ready = false;
      this.hub.closeAll();
    });
    try {
      const v = await Promise.race([
        this.hub.call('Browser.getVersion'),
        sleep(STARTUP_MS).then(() => { throw new Error('no answer'); }),
      ]);
      this.proxy.setVersion(v);
      this.ready = this.child === child;
    } catch (e) {
      console.error(`[chrome] did not come up: ${(e as Error).message}`);
    }
  }

  private write(raw: string): void {
    const input = this.child?.stdio[3] as Writable | undefined;
    if (input && !input.destroyed) input.write(raw + '\0');
  }

  /** Chromes on our profile that aren't ours (older runner, crashed runner): SIGTERM, then SIGKILL. */
  private async quitStale(): Promise<void> {
    let ps = '';
    try {
      ps = (await promisify(execFile)('ps', ['-axo', 'pid=,command='], { maxBuffer: 16 * 1024 * 1024 })).stdout;
    } catch {
      return;
    }
    const pids = profileChromePids(ps, this.profile, this.bin).filter((p) => p !== this.child?.pid);
    for (const pid of pids) {
      console.log(`[chrome] quitting an older Chrome on the agent profile (pid ${pid})`);
      try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ }
    }
    for (let i = 0; i < QUIT_MS / 250 && pids.some(alive); i++) await sleep(250);
    for (const pid of pids.filter(alive)) {
      console.error(`[chrome] pid ${pid} ignored SIGTERM — killing it`);
      try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
    }
  }

  /** Browser.close (tabs closed, profile flushed), wait for the exit; SIGTERM if it hangs. */
  private async quit(): Promise<void> {
    const child = this.child;
    if (!child || child.exitCode !== null) return;
    const exited = new Promise<void>((r) => child.once('exit', () => r()));
    await Promise.race([this.hub.call('Browser.close').catch(() => undefined), sleep(2000)]);
    if (await Promise.race([exited.then(() => true), sleep(QUIT_MS).then(() => false)])) return;
    console.error('[chrome] did not exit after Browser.close — SIGTERM');
    child.kill('SIGTERM');
    await Promise.race([exited, sleep(5000)]);
  }

  /** Our Chrome's main process id. */
  async pid(): Promise<number | null> {
    return this.ready ? (this.child?.pid ?? null) : null;
  }

  /** Open tabs (CDP page targets, not devtools), or null when Chrome isn't up. */
  async pages(): Promise<PageInfo[] | null> {
    if (!this.ready) return null;
    const { targetInfos } = await this.hub.call('Target.getTargets');
    return (targetInfos as { targetId: string; type: string; url: string }[])
      .filter((t) => t.type === 'page' && !t.url.startsWith('devtools://'))
      .map((t) => ({ id: t.targetId, url: t.url }));
  }

  async closeTab(targetId: string): Promise<void> {
    if (this.ready) await this.hub.call('Target.closeTarget', { targetId }).catch(() => undefined);
  }

  async openBlank(): Promise<void> {
    if (this.ready) await this.hub.call('Target.createTarget', { url: 'about:blank' });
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
   * Quit Chrome the polite way (Browser.close: profile and cookies flushed and kept) and start
   * it again. ensure() calls share this promise, so nothing starts a second Chrome meanwhile.
   */
  restart(): Promise<void> {
    if (this.starting) return this.starting;
    this.starting = (async () => {
      console.log(`[chrome] restarting (pid ${this.child?.pid ?? '-'})`);
      await this.quit();
      this.ready = false;
      await this.launch();
    })().finally(() => {
      this.starting = null;
    });
    return this.starting;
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
