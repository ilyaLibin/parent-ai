import type { Api } from 'grammy';
import * as api from '../api-client.js';
import { PendingRunner } from '../pending-runner.js';
import { saveReel } from './recipe.js';

// Reels that failed on a dead Instagram/Facebook login wait in the api (recipe_pending).
// Once that site's cookies are saved again — pasted in Settings or by an automatic
// login — they are imported here with the normal card.

const CHECK_MS = 60_000;

let runner: PendingRunner<api.PendingReel> | null = null;

export function runPendingReels(tg: Api): Promise<void> {
  runner ??= new PendingRunner({
    fetchReady: api.getReadyPendingReels,
    retry: async (p) => {
      const chatId = p.chatId ?? Number(process.env.TELEGRAM_CHAT_ID);
      if (!chatId) return;
      await saveReel(tg, chatId, p.url, p.force);
    },
  });
  return runner.run();
}

export function startPendingReels(tg: Api): void {
  setInterval(() => void runPendingReels(tg), CHECK_MS).unref();
}
