// Isolated runs (e.g. the api's price trackers) browse in a browser context of their own:
// Playwright MCP started with --isolated creates it over CDP (Target.createBrowserContext — no
// cookies, no history) and closes it when it exits. This is the safety net for when it doesn't
// (claude killed on timeout/cancel, MCP crash): every context created during the run is disposed
// afterwards, with all its tabs. Target.getBrowserContexts never lists the default context — the
// shared agent profile with the owner's logins — so it can never be disposed or cleared here.

export interface ContextCdp {
  send(method: string, params?: object): Promise<any>;
  close(): void;
}

export async function browserContextIds(cdp: ContextCdp): Promise<string[]> {
  const r = await cdp.send('Target.getBrowserContexts');
  return Array.isArray(r?.browserContextIds) ? r.browserContextIds.filter((id: unknown) => typeof id === 'string') : [];
}

/** Disposes the contexts that weren't there before the run. Returns the disposed ids. */
export async function disposeNewContexts(cdp: ContextCdp, before: ReadonlySet<string>): Promise<string[]> {
  const disposed: string[] = [];
  for (const id of await browserContextIds(cdp)) {
    if (before.has(id)) continue;
    try {
      await cdp.send('Target.disposeBrowserContext', { browserContextId: id });
      disposed.push(id);
    } catch {
      // already gone (Playwright closed it in the meantime)
    }
  }
  return disposed;
}

/**
 * Runs `run` and then disposes every browser context created meanwhile. `connect` returns a
 * browser-level CDP connection, or null when Chrome isn't reachable (then nothing is cleaned).
 */
export async function withContextCleanup<T>(
  connect: () => Promise<ContextCdp | null>,
  run: () => Promise<T>,
  log: (msg: string) => void = console.log,
): Promise<T> {
  let before: Set<string> | null = null;
  try {
    const cdp = await connect();
    if (cdp) {
      try {
        before = new Set(await browserContextIds(cdp));
      } finally {
        cdp.close();
      }
    }
  } catch (err) {
    log(`[contexts] cannot list contexts before the run: ${(err as Error).message}`);
  }
  try {
    return await run();
  } finally {
    if (before) {
      try {
        const cdp = await connect();
        if (cdp) {
          try {
            const gone = await disposeNewContexts(cdp, before);
            if (gone.length) log(`[contexts] disposed ${gone.length} leftover browser context(s)`);
          } finally {
            cdp.close();
          }
        }
      } catch (err) {
        log(`[contexts] cleanup failed: ${(err as Error).message}`);
      }
    }
  }
}
