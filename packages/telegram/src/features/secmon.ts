import { Composer } from 'grammy';
import { secmonCallback, secmonOwner, secmonSign } from '../secmon-sign.js';

// Security monitor (host LaunchAgents, packages/secmon): its alerts are sent straight to Telegram with buttons
// "sm:<act>:<token>". The bot is the only getUpdates consumer, so the presses arrive here; they are signed and
// handed to the api (→ a file the monitor picks up in ~2 s). The monitor answers in the chat itself.
// /secmon asks it for its status (pause / resume button).

const API_BASE = process.env.API_URL || 'http://localhost:3033';
const isOwner = (chatId?: number, fromId?: number) => secmonOwner(chatId, fromId, process.env.TELEGRAM_CHAT_ID);

async function post(kind: 'callback' | 'command', act: string, tok?: string): Promise<{ ok: boolean; error?: string }> {
  const token = process.env.TELEGRAM_BOT_TOKEN || '';
  const ts = Date.now();
  const sig = secmonSign(token, ts, kind, act, tok ?? '');
  const res = await fetch(`${API_BASE}/secmon/action`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ts, kind, act, ...(tok ? { tok } : {}), sig }),
  });
  if (res.ok) return { ok: true };
  return { ok: false, error: ((await res.json().catch(() => ({}))) as { error?: string }).error ?? `HTTP ${res.status}` };
}

export const secmonFeature = new Composer();

secmonFeature.on('callback_query:data', async (ctx, next) => {
  const cb = secmonCallback(ctx.callbackQuery.data);
  if (!cb) return next();
  if (!isOwner(ctx.chat?.id, ctx.from?.id)) return ctx.answerCallbackQuery({ text: 'לא מורשה' });
  try {
    const r = await post('callback', cb.act, cb.tok);
    await ctx.answerCallbackQuery({ text: r.ok ? '⏳ מבצע…' : `שגיאה: ${r.error}`.slice(0, 190) });
  } catch (err) {
    await ctx.answerCallbackQuery({ text: `שגיאה: ${err instanceof Error ? err.message : String(err)}`.slice(0, 190) });
  }
});

secmonFeature.command('secmon', async (ctx, next) => {
  if (!isOwner(ctx.chat.id, ctx.from?.id)) return next();
  try {
    const r = await post('command', 'status');
    if (!r.ok) await ctx.reply(`ניטור האבטחה לא זמין: ${r.error}`);
  } catch (err) {
    await ctx.reply(`ניטור האבטחה לא זמין: ${err instanceof Error ? err.message : String(err)}`);
  }
});
