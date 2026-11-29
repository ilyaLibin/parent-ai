import { Composer, InlineKeyboard, InputFile } from 'grammy';
import * as api from '../api-client.js';
import { extractReelUrl, formatRecipeCard, errorMessage } from '../recipe-format.js';
import { feedUrl } from '../feed-url.js';

export const recipeFeature = new Composer();

// A shared Instagram/Facebook reel link is saved as a recipe instead of going to the
// general agent. Must be registered before chatFeature.
recipeFeature.on(['message:text', 'message:caption'], async (ctx, next) => {
  const text = ctx.message.text ?? ctx.message.caption ?? '';
  const reel = extractReelUrl(text);
  if (!reel) return next();

  console.log(`[bot] Recipe import${reel.force ? ' (force)' : ''}: ${reel.url}`);
  const pending = await ctx.reply('⏳ שומר מתכון…');
  const result = await api.importRecipe(reel.url, reel.force);

  if (!result.ok) {
    console.warn(`[bot] Recipe import failed: ${result.error}${result.site ? ` (${result.site})` : ''}`);
    const message = result.error === 'api_down' ? 'משהו השתבש בשמירת המתכון' : errorMessage(result.error, result.site);
    await ctx.api.editMessageText(ctx.chat.id, pending.message_id, message).catch(() => ctx.reply(message));
    return;
  }

  const { recipe, duplicate } = result;
  const card = formatRecipeCard(recipe, duplicate);
  const cover = recipe.thumbnails[0] ? await api.getRecipeImage(recipe.id, recipe.thumbnails[0]) : null;
  try {
    const url = feedUrl();
    const reply_markup = url ? new InlineKeyboard().webApp('🍽 לפיד', url) : undefined;
    if (cover) await ctx.replyWithPhoto(new InputFile(cover, 'cover.jpg'), { caption: card.caption, reply_markup });
    else await ctx.reply(card.caption, { reply_markup });
    await ctx.reply(card.steps ?? 'השלבים ארוכים מדי להודעה — שאל אותי על המתכון');
  } finally {
    await ctx.api.deleteMessage(ctx.chat.id, pending.message_id).catch(() => undefined);
  }
});
