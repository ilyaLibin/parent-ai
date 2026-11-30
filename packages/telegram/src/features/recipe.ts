import { Composer, InlineKeyboard, InputFile, type Api } from 'grammy';
import * as api from '../api-client.js';
import { extractReelUrl, formatRecipeCard, errorMessage, RELOGIN_STARTED, PENDING_NOTE } from '../recipe-format.js';
import { feedUrl, settingsUrl } from '../feed-url.js';
import { queueForRelogin } from './ig-login.js';

export const recipeFeature = new Composer();

const SETTINGS_ERRORS = new Set(['login_required', 'rate_limited', 'checkpoint']);

export function settingsKeyboard(): InlineKeyboard | undefined {
  const url = settingsUrl();
  return url ? new InlineKeyboard().url('Settings', url) : undefined;
}

/** Import one reel and reply with its card. Also used to retry reels after a re-login. */
export async function saveReel(tg: Api, chatId: number, url: string, force: boolean): Promise<void> {
  console.log(`[bot] Recipe import${force ? ' (force)' : ''}: ${url}`);
  const pending = await tg.sendMessage(chatId, '⏳ שומר מתכון…');
  const edit = (text: string, reply_markup?: InlineKeyboard) =>
    tg.editMessageText(chatId, pending.message_id, text, { reply_markup }).catch(() => tg.sendMessage(chatId, text, { reply_markup }));
  const result = await api.importRecipe(url, force, chatId);

  if (!result.ok) {
    console.warn(`[bot] Recipe import failed: ${result.error}${result.site ? ` (${result.site})` : ''}`);
    if (result.error === 'relogin_started') {
      await edit(RELOGIN_STARTED);
      queueForRelogin(tg, chatId);
      return;
    }
    let message = result.error === 'api_down' ? 'משהו השתבש בשמירת המתכון' : errorMessage(result.error, result.site);
    if (result.pending) message += `\n${PENDING_NOTE}`;
    await edit(message, SETTINGS_ERRORS.has(result.error) ? settingsKeyboard() : undefined);
    return;
  }

  const { recipe, duplicate } = result;
  const card = formatRecipeCard(recipe, duplicate);
  const cover = recipe.thumbnails[0] ? await api.getRecipeImage(recipe.id, recipe.thumbnails[0]) : null;
  try {
    const feed = feedUrl();
    const reply_markup = feed ? new InlineKeyboard().webApp('🍽 לפיד', feed) : undefined;
    if (cover) await tg.sendPhoto(chatId, new InputFile(cover, 'cover.jpg'), { caption: card.caption, reply_markup });
    else await tg.sendMessage(chatId, card.caption, { reply_markup });
    await tg.sendMessage(chatId, card.steps ?? 'השלבים ארוכים מדי להודעה — שאל אותי על המתכון');
  } finally {
    await tg.deleteMessage(chatId, pending.message_id).catch(() => undefined);
  }
}

// A shared Instagram/Facebook reel link is saved as a recipe instead of going to the
// general agent. Must be registered before chatFeature.
recipeFeature.on(['message:text', 'message:caption'], async (ctx, next) => {
  const reel = extractReelUrl(ctx.message.text ?? ctx.message.caption ?? '');
  if (!reel) return next();
  await saveReel(ctx.api, ctx.chat.id, reel.url, reel.force);
});
