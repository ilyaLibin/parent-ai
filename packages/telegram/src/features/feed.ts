import { Composer, InlineKeyboard } from 'grammy';
import { feedUrl, ideasUrl } from '../feed-url.js';

export const feedFeature = new Composer();

feedFeature.command('recipes', async (ctx) => {
  const url = feedUrl();
  if (!url) {
    await ctx.reply('הפיד לא מוגדר (FEED_URL)');
    return;
  }
  await ctx.reply('🍽 מה מבשלים היום?', { reply_markup: new InlineKeyboard().webApp('פתח את המתכונים', url) });
});

// Things to do with the kids: the ideas feed of kind=kids (kids collections plus
// anything tagged for kids, e.g. a family-friendly place from a trip list).
feedFeature.command('kids', async (ctx) => {
  const url = ideasUrl({ kind: 'kids' });
  if (!url) {
    await ctx.reply('הפיד לא מוגדר (FEED_URL)');
    return;
  }
  await ctx.reply('מה עושים עם הילדים?', { reply_markup: new InlineKeyboard().webApp('פתח רעיונות', url) });
});
