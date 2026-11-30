import { Composer, type Api } from 'grammy';
import * as api from '../api-client.js';
import { RetryQueue, nextAction, parseLoginCode, shouldConsumeAsCode, type LoginView } from '../ig-relogin.js';
import { ASK_CODE, CODE_RECEIVED, RELOGIN_OK, WRONG_CODE, reloginFailedMessage } from '../recipe-format.js';
import { saveReel, settingsKeyboard } from './recipe.js';

// Instagram re-login: when an import finds the burner account logged out, the api
// starts a login in the fetcher. Here the bot follows that login, asks for the SMS
// code, takes the user's code reply, and retries the reels that were waiting.

const POLL_MS = 3000;
const WATCH_MS = 11 * 60_000; // the fetcher gives up on a code after 10 minutes

const queue = new RetryQueue();
let watching = false;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function queueForRelogin(tg: Api, chatId: number, url: string, force: boolean): void {
  queue.add(chatId, url, force);
  if (!watching) void watch(tg);
}

async function watch(tg: Api): Promise<void> {
  watching = true;
  let prev: LoginView | null = null;
  const end = Date.now() + WATCH_MS;
  const tell = (text: string, withSettings = false) => {
    const chats = new Set(queue.peekChats());
    return Promise.all([...chats].map((chatId) =>
      tg.sendMessage(chatId, text, { reply_markup: withSettings ? settingsKeyboard() : undefined }).catch(() => undefined)));
  };
  try {
    while (Date.now() < end) {
      await sleep(POLL_MS);
      const cur = await api.getIgLogin();
      if (!cur) continue;
      const action = nextAction(prev, cur);
      prev = cur;
      if (action === 'ask_code') await tell(ASK_CODE);
      else if (action === 'wrong_code') await tell(WRONG_CODE);
      else if (action === 'success') {
        await tell(RELOGIN_OK);
        for (const item of queue.drain()) await saveReel(tg, item.chatId, item.url, item.force).catch((err) => console.error('[bot] retry failed:', err));
        return;
      } else if (action === 'failed') {
        await tell(reloginFailedMessage(cur.error), true);
        queue.drain();
        return;
      }
    }
    await tell(reloginFailedMessage('code_timeout'), true);
    queue.drain();
  } finally {
    watching = false;
  }
}

export const igLoginFeature = new Composer();

// A message that is only 6–8 digits, while Instagram waits for a code, is that code.
// Must run before the recipe and chat features.
igLoginFeature.on('message:text', async (ctx, next) => {
  if (!parseLoginCode(ctx.message.text)) return next();
  const login = await api.getIgLogin();
  const code = shouldConsumeAsCode(ctx.message.text, login?.state ?? null);
  if (!code) return next();
  await ctx.deleteMessage().catch(() => undefined); // keep the code out of the chat history
  const ok = await api.submitIgCode(code);
  await ctx.reply(ok ? CODE_RECEIVED : 'לא הצלחתי להעביר את הקוד — נסה שוב');
});
