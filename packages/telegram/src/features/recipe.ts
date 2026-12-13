import { Composer, InlineKeyboard, InputFile, type Api } from 'grammy';
import * as api from '../api-client.js';
import { extractReelUrl, formatRecipeCard, errorMessage, RELOGIN_STARTED, PENDING_NOTE } from '../recipe-format.js';
import { feedUrl, settingsUrl } from '../feed-url.js';
import { queueForRelogin } from './ig-login.js';
import { reelHint, wantsRecipe, formatCollectResult, collectErrorMessage } from '../collect-format.js';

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

recipeFeature.command('collections', async (ctx) => {
  try {
    const list = await api.listCollections();
    await ctx.reply(list.length
      ? list.map((c) => `🗂 ${c.name} — ${c.itemCount} פריטים`).join('\n')
      : 'אין עדיין אוספים. שלח קישור לרילס (אפשר עם מילה כמו "צ׳כיה") ו-Claude ישמור ממנו את המקומות והדברים.');
  } catch {
    await ctx.reply('לא הצלחתי לטעון את האוספים');
  }
});

/**
 * A reel for a collection: Claude (host runner) watches its frames + transcript and saves the
 * places / products / ideas into a collection it picks (or the owner's note names). Falls back
 * to the recipe importer when Claude says it's a recipe or the analyzer isn't set up.
 */
export async function collectReel(tg: Api, chatId: number, url: string, hint: string | null, force: boolean): Promise<void> {
  console.log(`[bot] Collect${force ? ' (force)' : ''}: ${url}${hint ? ` — ${hint}` : ''}`);
  const pending = await tg.sendMessage(chatId, '⏳ Claude מנתח את הסרטון… (כמה דקות)');
  const done = () => tg.deleteMessage(chatId, pending.message_id).catch(() => undefined);
  const result = await api.collectReel(url, hint, force);
  if (!result.ok) {
    if (result.error === 'analyzer_unavailable') {
      await done();
      return saveReel(tg, chatId, url, force);
    }
    console.warn(`[bot] Collect failed: ${result.error}${result.site ? ` (${result.site})` : ''}`);
    const message = collectErrorMessage(result.error) ?? errorMessage(result.error, result.site).replace('בשמירת המתכון', 'בניתוח הסרטון');
    await tg.editMessageText(chatId, pending.message_id, message, {
      reply_markup: SETTINGS_ERRORS.has(result.error) ? settingsKeyboard() : undefined,
    }).catch(() => tg.sendMessage(chatId, message));
    return;
  }
  if (result.route === 'recipe') {
    await done();
    return saveReel(tg, chatId, url, force);
  }
  const { text, caption } = formatCollectResult(result);
  const first = result.route === 'collection' ? [...result.added, ...result.merged].find((i) => i.coverPath) : undefined;
  const photo = caption && first?.coverPath ? await api.getCollectionImage(first.coverPath) : null;
  try {
    if (photo) await tg.sendPhoto(chatId, new InputFile(photo, 'item.jpg'), { caption: text });
    else await tg.sendMessage(chatId, text, { link_preview_options: { is_disabled: true } });
  } finally {
    await done();
  }
}

// A shared Instagram/Facebook reel link goes to Claude's collection analysis (or straight to
// the recipe importer when the note says "מתכון"), not to the general agent. Must be
// registered before chatFeature.
recipeFeature.on(['message:text', 'message:caption'], async (ctx, next) => {
  const text = ctx.message.text ?? ctx.message.caption ?? '';
  const reel = extractReelUrl(text);
  if (!reel) return next();
  const hint = reelHint(text, reel.url);
  if (wantsRecipe(hint)) return saveReel(ctx.api, ctx.chat.id, reel.url, reel.force);
  await collectReel(ctx.api, ctx.chat.id, reel.url, hint, reel.force);
});
