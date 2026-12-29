import { Bot } from 'grammy';
import { summaryFeature } from './features/summary.js';
import { statusFeature } from './features/status.js';
import { chatFeature } from './features/chat.js';
import { checklistFeature } from './features/checklist.js';
import { recipeFeature } from './features/recipe.js';
import { feedFeature } from './features/feed.js';
import { igLoginFeature } from './features/ig-login.js';
import { browserFeature, startBrowserEvents } from './features/browser.js';
import { quickFeature } from './features/quick.js';
import { huntFeature } from './features/hunt.js';
import { secmonFeature } from './features/secmon.js';
import { siteFeature } from './features/site.js';
import { botCommands } from './quick-actions.js';
import { startPendingReels } from './features/pending.js';

const token = process.env.TELEGRAM_BOT_TOKEN;
if (!token) {
  throw new Error('TELEGRAM_BOT_TOKEN must be set in .env');
}

export const bot = new Bot(token);

// Register command features
bot.use(summaryFeature);
bot.use(statusFeature);
bot.use(checklistFeature);

// Security monitor: alert buttons (sm:…) and /secmon
bot.use(secmonFeature);

// reelbanana.com visit counts (/site, owner only)
bot.use(siteFeature);

// Hunts (weekly searches): replies to their digests become instructions for the next run
bot.use(huntFeature);

// Browser agent (replies to its questions, /web, /browser, /webstop) — before the login-code
// handler, since an answer to the agent may be a code too
bot.use(browserFeature);

// Quick commands (kids updates, reminders, Harel)
bot.use(quickFeature);

// Instagram login codes, then reel links → recipe import (both before the free-text chat feature)
bot.use(igLoginFeature);
bot.use(recipeFeature);
bot.use(feedFeature);

// Chat feature handles free-text messages (must be last)
bot.use(chatFeature);

// Register commands for Telegram autocomplete
bot.api.setMyCommands(botCommands()).catch((err) => console.error('[bot] setMyCommands failed:', err));

// The menu button next to the message box shows the command list (the recipe feed is /recipes).
// Set per chat: it replaces the earlier per-chat "מתכונים" web_app button.
const menuChatId = Number(process.env.TELEGRAM_CHAT_ID);
if (menuChatId) {
  bot.api
    .setChatMenuButton({ chat_id: menuChatId, menu_button: { type: 'commands' } })
    .catch((err) => console.error('[bot] setChatMenuButton failed:', err));
}

// Reels waiting for a renewed Instagram/Facebook login are retried once it is back.
startPendingReels(bot.api);
startBrowserEvents(bot.api);

// Error handler
bot.catch((err) => {
  console.error('Bot error:', err);
});
