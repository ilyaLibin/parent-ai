import { Composer, type Context } from 'grammy';
import * as api from '../api-client.js';
import { isOwnerChat } from '../ig-relogin.js';
import { QUICK_ACTIONS, type QuickAction } from '../quick-actions.js';

// Commands that run the scheduled updates (kids, reminders, Harel) now. Owner only.

const owner = (chatId: number) => isOwnerChat(chatId, process.env.TELEGRAM_CHAT_ID);

export const quickFeature = new Composer();

async function runQuick(ctx: Context, action: QuickAction): Promise<void> {
  const run = action.run;
  await ctx.reply(`מריץ: ${action.label}…`);
  // Not awaited: an agent run takes a while and the bot handles updates one at a time.
  // The Harel route sends its own failure message to Telegram, so a 500 from it is already reported.
  const job: Promise<{ success: boolean; error?: string }> = run.kind === 'harel'
    ? api.runHarelReport().catch((err) => {
        if (String(err?.message ?? err).startsWith('API error 500')) return { success: true };
        throw err;
      })
    : api.executeTaskByName(run.name);
  job
    .then((r) => {
      if (!r.success) return ctx.reply(`${action.label} נכשל: ${r.error ?? 'שגיאה לא ידועה'}`);
    })
    .catch((err) => ctx.reply(`${action.label} נכשל: ${err instanceof Error ? err.message : String(err)}`))
    .catch((err) => console.error('[bot] quick action reply failed:', err));
}

for (const action of QUICK_ACTIONS) {
  quickFeature.command(action.command, async (ctx, next) => {
    if (!owner(ctx.chat.id)) return next();
    await runQuick(ctx, action);
  });
}
