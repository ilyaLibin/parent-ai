import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.ts';
import { Store } from './store.ts';
import { Scheduler } from './scheduler.ts';
import { processSpawner, runClaude } from './claude.ts';
import { Analyzer } from './analyze.ts';
import { DevSessions, lineSpawner } from './dev.ts';
import { VoiceJobs } from './voice.ts';
import { execFileSync } from 'node:child_process';
import { ChromeKeeper } from './chrome.ts';
import { Cdp } from './cdp.ts';
import { withContextCleanup } from './contexts.ts';
import { LiveBrowser } from './live.ts';
import { TabJanitor } from './tabs.ts';
import { createServer } from './server.ts';
import { attachViewer, viewerHttp } from './viewer.ts';

const WAIT_LIMIT_MS = 24 * 3600_000;

const cfg = loadConfig();
const downloads = join(cfg.agentHome, 'downloads');
mkdirSync(downloads, { recursive: true });

mkdirSync(cfg.stateHome, { recursive: true, mode: 0o700 });
const store = new Store(join(cfg.stateHome, 'runner.db'));
for (const t of store.failOrphans()) console.log(`[runner] task ${t.id} was running at shutdown → failed`);

const keeper = new ChromeKeeper(homedir());
await keeper.start();
const live = new LiveBrowser(keeper, downloads);
live.connect().catch((e) => console.error('[live]', e.message));

const localUrl = `http://127.0.0.1:${cfg.port}`;
// eslint-disable-next-line prefer-const
let scheduler: Scheduler;
const spawner = processSpawner((kill) => scheduler.registerKill(kill));
scheduler = new Scheduler(store, async (task, input) => {
  await keeper.ensure();
  // cancelled while Chrome was starting: don't spawn claude for it
  if (store.get(task.id)?.status !== 'running') return { kind: 'error', sessionId: null, reason: 'cancelled', auth: false };
  console.log(`[runner] task ${task.id} ${input.resume ? 'resumes' : 'starts'}${input.isolated ? ' (isolated browser context)' : ''}`);
  const before = await janitor.beforeRun();
  try {
    const go = () => runClaude(spawner, { ...input, taskId: task.id, workspace: cfg.agentHome, localUrl, oauthToken: cfg.oauthToken, cdpEndpoint: keeper.cdpEndpoint() });
    if (!input.isolated) return await go();
    // Playwright MCP (--isolated) closes its context itself; this disposes whatever it left behind.
    return await withContextCleanup(async () => {
      const v = await keeper.endpoint();
      return v ? Cdp.connect(v.webSocketDebuggerUrl) : null;
    }, go);
  } finally {
    await janitor.afterRun(task.id, before).catch((e) => console.error('[tabs]', e.message));
    // after the scheduler has stored the task's new status: silent tasks' tabs close now
    setTimeout(() => void janitor.sweep().catch((e) => console.error('[tabs]', e.message)), 2000).unref();
  }
});
const janitor = new TabJanitor({ store, browser: keeper, busy: () => scheduler.currentTaskId() !== null, watched: () => live.watching() });
janitor.start();

const analyzer = new Analyzer(processSpawner(), cfg.oauthToken);
const dev = new DevSessions(join(cfg.stateHome, 'dev.db'), { repo: cfg.devRepo, dataDir: cfg.devDataDir, oauthToken: cfg.oauthToken, parallel: cfg.devParallel }, lineSpawner);
dev.kick(); // sessions queued before a restart
console.log(`[runner] dev sessions: up to ${cfg.devParallel} at once`);

let voiceRepo: string | null = null;
try {
  voiceRepo = execFileSync('git', ['-C', cfg.devRepo, 'remote', 'get-url', 'origin'], { encoding: 'utf8', timeout: 10_000 }).trim() || null;
} catch { /* no repo: record.py falls back to its own checkout's origin */ }
const voice = new VoiceJobs({ tool: cfg.voiceTool, home: cfg.voiceHome, python: '/opt/homebrew/bin/python3', repoUrl: voiceRepo });
const resumed = voice.resume();
if (resumed.length) console.log(`[runner] voice jobs resumed: ${resumed.join(', ')}`);

const server = createServer({
  store, scheduler, token: cfg.token, viewerBase: cfg.viewerBase, analyzer, dev, voice,
  claudeProjectsDir: join(homedir(), '.claude', 'projects'),
  ownerProfilePath: join(cfg.agentHome, 'OWNER.md'),
  chromeHealth: () => janitor.health(),
  extra: viewerHttp(fileURLToPath(new URL('../public/', import.meta.url))),
});
attachViewer(server, { store, scheduler, live });
server.listen(cfg.port, cfg.bind, () => console.log(`[runner] listening on ${cfg.bind}:${cfg.port}`));

// Night sessions (00:00–04:30 Israel time) and sessions waiting for a usage-limit reset start on their own.
setInterval(() => dev.kick(), 60_000).unref();

setInterval(() => {
  for (const t of store.expireWaiting(WAIT_LIMIT_MS)) console.log(`[runner] task ${t.id} expired`);
}, 60_000).unref();

scheduler.kick(); // tasks queued before a restart

// Chrome is our child (DevTools over a pipe): quit it politely when launchd stops the runner.
let stopping = false;
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => {
    if (stopping) return;
    stopping = true;
    console.log(`[runner] ${sig}: closing Chrome`);
    void keeper.stop().catch(() => undefined).finally(() => process.exit(0));
  });
}
