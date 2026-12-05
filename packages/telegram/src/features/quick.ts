import { Composer, Keyboard, type Context } from 'grammy';
import * as api from '../api-client.js';
import { isOwnerChat } from '../ig-relogin.js';
import { QUICK_ACTIONS, quickByText, quickKeyboardRows, type QuickAction } from '../quick-actions.js';
import { sendBrowserLink } from './browser.js';

// One-tap buttons under the message box (a persistent reply keyboard) and matching commands
// for the scheduled updates (kids, reminders, Harel) and the live browser. Owner only.

const owner = (chatId: number) => isOwnerChat(chatId, process.env.TELEGRAM_CHAT_ID);

export const quickFeature = new Composer();

export function quickKeyboard(): Keyboard {
  const kb = new Keyboard();
  quickKeyboardRows().forEach((row, i) => {
    if (i > 0) kb.row();
    for (const label of row) kb.text(label);
  });
  return kb.resized().persistent();
}

async function runQuick(ctx: Context, action: QuickAction): Promise<void> {
  const run = action.run;
  if (run.kind === 'browser') return sendBrowserLink(ctx);
  await ctx.reply(`מריץ: ${action.label}…`);
  // Not awaited: an agent run takes a while and the bot handles updates one at a time.
  // The Harel route sends its own failure message to Telegram, so a 500 from it is already reported.
  const job = run.kind === 'harel'
    ? api.runHarelReport().catch((err) => {
        if (String(err?.message ?? err).startsWith('API error 500')) return { success: true } as { success: boolean; error?: string };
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

quickFeature.command(['menu', 'start'], async (ctx, next) => {
  if (!owner(ctx.chat.id)) return next();
  await ctx.reply('כפתורים מהירים:', { reply_markup: quickKeyboard() });
});

for (const action of QUICK_ACTIONS) {
  if (action.run.kind === 'browser') continue; // /browser belongs to the browser feature
  quickFeature.command(action.command, async (ctx, next) => {
    if (!owner(ctx.chat.id)) return next();
    await runQuick(ctx, action);
  });
}

quickFeature.on('message:text', async (ctx, next) => {
  const action = quickByText(ctx.message.text);
  if (!action || ctx.message.reply_to_message || !owner(ctx.chat.id)) return next();
  await runQuick(ctx, action);
});
