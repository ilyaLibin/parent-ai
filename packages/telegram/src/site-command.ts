import { secmonOwner } from './secmon-sign.js';

// /site: reelbanana.com visit counts for the last 7 days, the same text as the Sunday report.
// Only for the owner's own chat (and the owner as sender); anywhere else the bot stays silent.

export interface SiteDeps {
  ownerChatId: string | undefined;
  fetchReport: () => Promise<string>;
  /** liveUrl: the dashboard's /site page for a web_app button "פתח עמוד חי" (null = no button). */
  reply: (text: string, liveUrl: string | null) => Promise<unknown>;
  liveUrl?: string | null;
}

/** Returns false when the command was not the owner's (nothing fetched, nothing sent). */
export async function handleSite(chatId: number | undefined, fromId: number | undefined, deps: SiteDeps): Promise<boolean> {
  if (!secmonOwner(chatId, fromId, deps.ownerChatId)) return false;
  let text: string;
  try {
    text = await deps.fetchReport();
  } catch (err) {
    text = `נתוני האתר לא זמינים: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300);
  }
  await deps.reply(text, deps.liveUrl ?? null);
  return true;
}
