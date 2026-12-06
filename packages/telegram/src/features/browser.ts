import { Composer, GrammyError, InlineKeyboard, type Api, type Context } from 'grammy';
import * as runner from '../browser-client.js';
import { isOwnerChat } from '../ig-relogin.js';
import { BUSY, CONTINUING, NOT_WAITING, OPEN_BROWSER, dropOnSendError, eventMessage, needsViewerLink, parseCallback, replyAction, splitText } from '../browser-format.js';

// Browser agent (Claude Code + Chrome on the Mac mini): /web starts a task, /browser opens
// the live browser, /webstop stops the running task. The runner's events (questions, login
// requests, results) are polled and sent here; a reply to a question goes back to the task.

const POLL_MS = 3000;
const owner = (chatId: number) => isOwnerChat(chatId, process.env.TELEGRAM_CHAT_ID);

export const browserFeature = new Composer();

browserFeature.command('web', async (ctx, next) => {
  if (!runner.browserConfigured() || !owner(ctx.chat.id)) return next();
  const prompt = ctx.match.trim();
  if (!prompt) return ctx.reply('שימוש: /web <מה לעשות באתר>');
  const t = await runner.submitTask(String(ctx.chat.id), prompt);
  // "started" arrives as an event when it actually starts
  if (t.status === 'queued') await ctx.reply('נכנס לתור — משימה אחרת רצה עכשיו.');
});

async function sendBrowserLink(ctx: Context): Promise<void> {
  const url = await runner.viewerLink();
  await ctx.reply('הדפדפן של הסוכן (הקישור תקף 24 שעות):', { reply_markup: new InlineKeyboard().url(OPEN_BROWSER, url) });
}

browserFeature.command('browser', async (ctx, next) => {
  if (!runner.browserConfigured() || !owner(ctx.chat.id)) return next();
  await sendBrowserLink(ctx);
});

browserFeature.command('webstop', async (ctx, next) => {
  if (!runner.browserConfigured() || !owner(ctx.chat.id)) return next();
  const running = (await runner.activeTasks()).find((t) => t.status === 'running');
  if (!running) return ctx.reply('אין משימה שרצה עכשיו.');
  await runner.cancelTask(running.id);
  await ctx.reply('עצרתי את המשימה.');
});

// The owner's details for forms and orders (name, address, phone, email). They go straight to
// the runner's OWNER.md, which only the browser agent reads — never through the Gemini agent.
browserFeature.command('profile', async (ctx, next) => {
  if (!runner.browserConfigured() || !owner(ctx.chat.id)) return next();
  const text = ctx.match.trim();
  if (!text) {
    const current = await runner.getProfile();
    return ctx.reply(current
      ? `הפרטים שסוכן הדפדפן משתמש בהם:\n\n${current}\n\nלהחלפה: /profile ואחריו כל הפרטים, שורה לכל פרט.`
      : 'אין פרטים שמורים. שלח /profile ואחריו שם, כתובת, טלפון ואימייל, שורה לכל פרט.');
  }
  if (text.length > 4000) return ctx.reply('ארוך מדי.');
  await runner.setProfile(text);
  await ctx.reply('נשמר. סוכן הדפדפן ישתמש בפרטים האלה בטפסים ובהזמנות (ועדיין ישאל לפני תשלום).');
});

browserFeature.on('callback_query:data', async (ctx, next) => {
  const cb = parseCallback(ctx.callbackQuery.data);
  if (!cb || !runner.browserConfigured() || !ctx.chat || !owner(ctx.chat.id)) return next();
  if (cb.action === 'done') {
    const status = await runner.loginDone(cb.taskId);
    await ctx.answerCallbackQuery({ text: status === 200 ? CONTINUING : NOT_WAITING });
  } else {
    await runner.cancelTask(cb.taskId).catch(() => undefined);
    await ctx.answerCallbackQuery({ text: 'עצרתי' });
  }
});

// A reply to any of a task's messages (question, result, …) goes to that task: it answers a
// question or continues the finished task in the same Claude session. Other messages pass through.
browserFeature.on('message:text', async (ctx, next) => {
  const replyTo = ctx.message.reply_to_message;
  if (!replyTo?.from?.is_bot || !runner.browserConfigured() || !owner(ctx.chat.id)) return next();
  const status = await runner.reply(replyTo.message_id, ctx.message.text).catch((): 'error' => 'error');
  const action = replyAction(status);
  if (action === 'next') return next(); // not a browser question, or the runner is down
  await ctx.reply(action === 'continuing' ? CONTINUING : BUSY);
});

/** Deliver runner events to Telegram; each is acked once sent, so a restart neither loses nor repeats them. */
export async function deliverEvents(tg: Api): Promise<void> {
  for (const e of await runner.events(0)) {
    if (!owner(Number(e.chatId))) {
      // Defence in depth: the browser holds the owner's logins, its output goes only to the owner.
      console.error(`[browser] dropping event ${e.seq} for non-owner chat`);
      await runner.ack(e.seq);
      continue;
    }
    try {
      const url = needsViewerLink(e.type) ? await runner.viewerLink() : undefined;
      const m = eventMessage(e, url);
      const parts = splitText(m.text);
      for (const [i, part] of parts.entries()) {
        const last = i === parts.length - 1; // buttons / force-reply go on the last part
        const sent = await tg.sendMessage(e.chatId, part, {
          ...(last && m.keyboard ? { reply_markup: m.keyboard } : {}),
          ...(last && m.forceReply ? { reply_markup: { force_reply: true, input_field_placeholder: 'תשובה' } } : {}),
          link_preview_options: { is_disabled: true },
        });
        // every part maps back to the task, so a reply to any of them reaches it
        await runner.taskMessage(e.taskId, sent.message_id);
      }
    } catch (err) {
      // Only a chat Telegram will never accept is dropped; anything else is retried next tick.
      if (!(err instanceof GrammyError && dropOnSendError(err.error_code, err.description))) throw err;
      console.error(`[browser] dropping event ${e.seq}: ${err.description}`);
    }
    await runner.ack(e.seq);
  }
}

export function startBrowserEvents(tg: Api): void {
  if (!runner.browserConfigured()) return;
  let busy = false;
  setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      await deliverEvents(tg);
    } catch (err) {
      console.error('[browser] event delivery:', err instanceof Error ? err.message : err);
    } finally {
      busy = false;
    }
  }, POLL_MS).unref();
}
