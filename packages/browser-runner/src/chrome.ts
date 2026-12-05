import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

// Keeps the agent's own Chrome running: separate profile, DevTools only on loopback.

export const CDP_PORT = 9222;
export const CDP_HTTP = `http://127.0.0.1:${CDP_PORT}`;
const CHROME_BIN = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

export function chromeArgs(home: string): string[] {
  return [
    `--user-data-dir=${join(home, 'browser-agent', 'chrome-profile')}`,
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

  /** Start Chrome if its DevTools endpoint doesn't answer; resolves once it does (or after ~15 s). */
  ensure(): Promise<void> {
    this.starting ??= (async () => {
      if (await cdpVersion()) return;
      mkdirSync(join(this.home, 'browser-agent', 'chrome-profile'), { recursive: true });
      console.log('[chrome] starting');
      const child = spawn(CHROME_BIN, chromeArgs(this.home), { detached: true, stdio: 'ignore' });
      child.unref();
      for (let i = 0; i < 30; i++) {
        await new Promise((r) => setTimeout(r, 500));
        if (await cdpVersion()) return;
      }
      console.error('[chrome] DevTools endpoint did not come up');
    })().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }
}
