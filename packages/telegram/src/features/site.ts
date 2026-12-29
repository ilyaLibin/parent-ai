import { Composer } from 'grammy';
import { handleSite } from '../site-command.js';

const API_BASE = process.env.API_URL || 'http://localhost:3033';

async function fetchReport(): Promise<string> {
  const res = await fetch(`${API_BASE}/reelbanana/site-report`, { signal: AbortSignal.timeout(60_000) });
  const body = (await res.json().catch(() => null)) as { text?: string; error?: string } | null;
  if (!res.ok || typeof body?.text !== 'string') throw new Error(body?.error ?? `HTTP ${res.status}`);
  return body.text;
}

export const siteFeature = new Composer();

siteFeature.command('site', async (ctx) => {
  // Plain text (page names and sources come from strangers), no link previews.
  await handleSite(ctx.chat.id, ctx.from?.id, {
    ownerChatId: process.env.TELEGRAM_CHAT_ID,
    fetchReport,
    reply: (text) => ctx.reply(text, { link_preview_options: { is_disabled: true } }),
  });
});
