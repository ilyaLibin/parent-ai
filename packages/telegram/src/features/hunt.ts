import { Composer, InlineKeyboard } from 'grammy';
import * as api from '../api-client.js';
import { isOwnerChat } from '../ig-relogin.js';
import { huntCallback, huntStatusLine } from '../hunt-format.js';

// Hunts: weekly Claude Code searches (e.g. a lumber-yard business for sale). The api sends their digests and
// alerts; here a reply to any of those messages becomes an instruction for the next run
// ("נמצא" stops the hunt), the digest's buttons run it now / stop it, and /hunts lists them.

const owner = (chatId: number) => isOwnerChat(chatId, process.env.TELEGRAM_CHAT_ID);

export const huntFeature = new Composer();

huntFeature.on('message:text', async (ctx, next) => {
  const replyTo = ctx.message.reply_to_message;
  if (!replyTo?.from?.is_bot || !owner(ctx.chat.id) || ctx.message.text.startsWith('/')) return next();
  const r = await api.huntReply(replyTo.message_id, ctx.message.text);
  if (!r) return next();
  if (r.action === 'found') {
    await ctx.reply(`✅ מעולה! עצרתי את החיפוש "${r.hunt.name}". כל הממצאים שמורים.`);
  } else {
    await ctx.reply(`📝 נשמר במיומנות של "${r.hunt.name}" (גרסה ${r.skillVersion}) — הסוכן ייישם את זה בריצה הבאה.`);
  }
});

huntFeature.on('callback_query:data', async (ctx, next) => {
  const cb = huntCallback(ctx.callbackQuery.data);
  if (!cb || !ctx.chat || !owner(ctx.chat.id)) return next();
  try {
    if (cb.action === 'run') {
      const r = await api.runHunt(cb.huntId);
      await ctx.answerCallbackQuery({ text: r.started ? 'מתחיל לחפש — הסיכום יגיע כשיסיים' : `לא התחיל: ${r.reason ?? ''}`.slice(0, 190) });
    } else {
      const h = await api.setHuntStatus(cb.huntId, cb.action === 'found' ? 'found' : 'active');
      await ctx.answerCallbackQuery({ text: cb.action === 'found' ? 'עצרתי את החיפוש' : 'החיפוש חודש' });
      await ctx.reply(cb.action === 'found' ? `✅ עצרתי את החיפוש "${h.name}". כל הממצאים שמורים.` : `▶️ החיפוש "${h.name}" פעיל שוב.`);
    }
  } catch (err) {
    await ctx.answerCallbackQuery({ text: `שגיאה: ${err instanceof Error ? err.message : String(err)}`.slice(0, 190) });
  }
});

huntFeature.command('hunts', async (ctx, next) => {
  if (!owner(ctx.chat.id)) return next();
  const hunts = await api.listHunts();
  if (!hunts.length) return ctx.reply('אין חיפושים.');
  for (const h of hunts) {
    const kb = new InlineKeyboard();
    if (h.status === 'active') kb.text('▶️ חפש עכשיו', `hunt:run:${h.id}`).text('✅ נמצא — עצור', `hunt:found:${h.id}`);
    else kb.text('▶️ חדש את החיפוש', `hunt:resume:${h.id}`);
    await ctx.reply(huntStatusLine(h), { reply_markup: kb });
  }
});
