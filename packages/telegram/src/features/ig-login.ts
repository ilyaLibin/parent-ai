import { Composer, type Api } from 'grammy';
import * as api from '../api-client.js';
import { ReloginWatcher, isOwnerChat, parseLoginCode, shouldConsumeAsCode } from '../ig-relogin.js';
import { ASK_CODE, CODE_RECEIVED, RELOGIN_OK, WRONG_CODE, reloginFailedMessage } from '../recipe-format.js';
import { settingsKeyboard } from './recipe.js';
import { runPendingReels } from './pending.js';

// Instagram re-login: when an import finds the burner account logged out, the api
// starts a login in the fetcher. Here the bot follows that login, asks for the SMS
// code, takes the user's code reply, and on success retries the waiting reels.

const POLL_MS = 3000;
const MAX_POLLS = (40 * 60_000) / POLL_MS; // backstop: 3 code tries × 10 min + page loads

let watcher: ReloginWatcher | null = null;

function getWatcher(tg: Api): ReloginWatcher {
  watcher ??= new ReloginWatcher({
    getLogin: api.getIgLogin,
    sleep: () => new Promise((r) => setTimeout(r, POLL_MS)),
    maxPolls: MAX_POLLS,
    onSuccess: () => runPendingReels(tg),
    send: async (chatId, key) => {
      if (key === 'ask_code') await tg.sendMessage(chatId, ASK_CODE);
      else if (key === 'wrong_code') await tg.sendMessage(chatId, WRONG_CODE);
      else if (key === 'success') await tg.sendMessage(chatId, RELOGIN_OK);
      else await tg.sendMessage(chatId, reloginFailedMessage(key.slice('failed:'.length)), { reply_markup: settingsKeyboard() });
    },
  });
  return watcher;
}

/** Follow the running login for this chat; its reel already waits in the api's pending list. */
export function queueForRelogin(tg: Api, chatId: number): void {
  getWatcher(tg).add(chatId);
}

export const igLoginFeature = new Composer();

// A message that is only 6–8 digits, from the owner's chat, while Instagram waits for
// a code, is that code. Must run before the recipe and chat features.
igLoginFeature.on('message:text', async (ctx, next) => {
  if (!parseLoginCode(ctx.message.text) || !isOwnerChat(ctx.chat.id, process.env.TELEGRAM_CHAT_ID)) return next();
  const login = await api.getIgLogin();
  const code = shouldConsumeAsCode(ctx.message.text, login?.state ?? null);
  if (!code) return next();
  await ctx.deleteMessage().catch(() => undefined); // keep the code out of the chat history
  const ok = await api.submitIgCode(code);
  await ctx.reply(ok ? CODE_RECEIVED : 'לא הצלחתי להעביר את הקוד — נסה שוב');
});
