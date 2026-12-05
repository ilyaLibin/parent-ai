import { execFile, spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { promisify } from 'node:util';
import { join } from 'node:path';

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
      mkdirSync(profileDir(this.home), { recursive: true });
      console.log('[chrome] starting');
      const child = spawn(CHROME_BIN, chromeArgs(this.home), { detached: true, stdio: 'ignore' });
      child.unref();
      for (let i = 0; i < 30; i++) {
        await new Promise((r) => setTimeout(r, 500));
        if (await this.endpoint()) return;
      }
      console.error('[chrome] DevTools endpoint did not come up');
    })().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }
}
