import { config } from 'dotenv';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
config({ path: resolve(__dirname, '..', '..', '..', '.env') });

async function main() {
  const { serve } = await import('@hono/node-server');
  const { app } = await import('./app.js');

  const PORT = process.env.API_PORT ? parseInt(process.env.API_PORT, 10) : 3033;

  serve({ fetch: app.fetch, port: PORT }, () => {
    console.log(`API server running on http://localhost:${PORT}`);
  });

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
}

main();
