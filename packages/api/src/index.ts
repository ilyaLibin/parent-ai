import { config } from 'dotenv';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
config({ path: resolve(__dirname, '..', '..', '..', '.env') });

async function main() {
  const { serve } = await import('@hono/node-server');
  const { app } = await import('./app.js');

  const PORT = process.env.API_PORT ? parseInt(process.env.API_PORT, 10) : 3033;

  serve({ fetch: app.fetch, port: PORT, ...(process.env.API_HOST ? { hostname: process.env.API_HOST } : {}) }, () => {
    console.log(`API server running on http://localhost:${PORT}`);
  });

  // A dev session's private api (scripts/sandbox-api.sh): no background jobs that reach the outside world.
  if (process.env.SANDBOX === '1') {
    console.log('SANDBOX=1: fridge warm-up, Harel keep-alive, the hunt watcher and automatic run retries are off');
    return;
  }

  // Fridge speaker: find the shopping list id in the background, so the first turn doesn't wait for it.
  const { warmFridge } = await import('./services/fridge.service.js');
  warmFridge();

  const { startHarelKeepAlive } = await import('./services/harel.service.js');
  startHarelKeepAlive();

  // Hunts: seed the wooden-shed search once, then poll running searches and watch for missed weeks.
  const { seedHunts } = await import('./services/hunt.seed.js');
  seedHunts();
  const { startHuntWatcher } = await import('./services/hunt.service.js');
  startHuntWatcher();

  // Security monitor (host LaunchAgents): one Telegram alert if its heartbeat stops for >2 h.
  // Task runs that failed on Claude's usage limit: retried once it has reset.
  const { startRetryWatcher } = await import('./services/run-retry.js');
  startRetryWatcher();

  const { startSecmonDeadman } = await import('./services/secmon.service.js');
  startSecmonDeadman();

  // reelbanana.com: children's questions (encrypted for this Mac's key) → Telegram, every 10 min.
  const { startReelbananaAsks } = await import('./services/reelbanana.service.js');
  startReelbananaAsks();
  const { startReelbananaHits } = await import('./services/reelbanana.hits.js');
  startReelbananaHits();
}

main();
