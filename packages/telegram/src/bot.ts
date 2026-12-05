import { Bot } from 'grammy';
import { summaryFeature } from './features/summary.js';
import { statusFeature } from './features/status.js';
import { chatFeature } from './features/chat.js';
import { checklistFeature } from './features/checklist.js';
import { recipeFeature } from './features/recipe.js';
import { feedFeature } from './features/feed.js';
import { igLoginFeature } from './features/ig-login.js';
import { browserFeature, startBrowserEvents } from './features/browser.js';
import { startPendingReels } from './features/pending.js';
import { feedUrl } from './feed-url.js';

const token = process.env.TELEGRAM_BOT_TOKEN;
if (!token) {
  throw new Error('TELEGRAM_BOT_TOKEN must be set in .env');
}

export const bot = new Bot(token);

// Register command features
bot.use(summaryFeature);
bot.use(statusFeature);
bot.use(checklistFeature);

// Browser agent (replies to its questions, /web, /browser, /webstop) — before the login-code
// handler, since an answer to the agent may be a code too
bot.use(browserFeature);

// Instagram login codes, then reel links → recipe import (both before the free-text chat feature)
bot.use(igLoginFeature);
bot.use(recipeFeature);
bot.use(feedFeature);

// Chat feature handles free-text messages (must be last)
bot.use(chatFeature);

// Register commands for Telegram autocomplete
bot.api.setMyCommands([
  { command: 'today', description: "Today's school schedule" },
  { command: 'report', description: 'Daily school report (agent)' },
  { command: 'summary', description: 'Summarize all groups' },
  { command: 'status', description: 'System status' },
  { command: 'groups', description: 'List tracked groups' },
  { command: 'recipes', description: 'Recipe feed' },
  { command: 'web', description: 'Do something on a website (browser agent)' },
  { command: 'browser', description: 'Open the live browser' },
  { command: 'webstop', description: 'Stop the running browser task' },
]);

// The recipe feed one tap away, next to the message box.
const recipeFeedUrl = feedUrl();
// Set for the user's chat: Telegram accepts a web_app default menu button but keeps
// reporting (and showing) "commands", while the per-chat button takes effect.
const menuChatId = Number(process.env.TELEGRAM_CHAT_ID);
if (recipeFeedUrl && menuChatId) {
  bot.api
    .setChatMenuButton({ chat_id: menuChatId, menu_button: { type: 'web_app', text: '🍽 מתכונים', web_app: { url: recipeFeedUrl } } })
    .catch((err) => console.error('[bot] setChatMenuButton failed:', err));
}

// Reels waiting for a renewed Instagram/Facebook login are retried once it is back.
startPendingReels(bot.api);
startBrowserEvents(bot.api);

// Error handler
bot.catch((err) => {
  console.error('Bot error:', err);
});
