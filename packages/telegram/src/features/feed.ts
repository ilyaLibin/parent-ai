import { Composer, InlineKeyboard } from 'grammy';
import { feedUrl } from '../feed-url.js';

export const feedFeature = new Composer();

feedFeature.command('recipes', async (ctx) => {
  const url = feedUrl();
  if (!url) {
    await ctx.reply('הפיד לא מוגדר (FEED_URL)');
    return;
  }
  await ctx.reply('🍽 מה מבשלים היום?', { reply_markup: new InlineKeyboard().webApp('פתח את המתכונים', url) });
});
