import type { Hunt } from '@parent-ai/shared';
import type { HuntListingReport, HuntReport, SiteStatus } from './hunt.prompt.js';

// Pure: the Telegram texts of a hunt (plain text — they carry web content, so no parse_mode).

export const TG_LIMIT = 3800;
export const REPLY_HINT = '↩️ השב להודעה הזו כדי להוסיף הנחיה לחיפוש (למשל "תוסיף גם את אתר X"). "נמצא" עוצר את החיפוש.';

export type Keyboard = { text: string; callback_data: string }[][];

export function huntKeyboard(huntId: number, opts: { retry?: boolean } = {}): Keyboard {
  return [[
    { text: opts.retry ? '🔁 נסה שוב עכשיו' : '▶️ חפש שוב עכשיו', callback_data: `hunt:run:${huntId}` },
    { text: '✅ נמצא — עצור', callback_data: `hunt:found:${huntId}` },
  ]];
}

const SITE_STATUS: Record<SiteStatus, string> = {
  ok: '', no_results: 'אין תוצאות', login_required: 'דורש התחברות — דילגתי', blocked: 'חסום (CAPTCHA) — דילגתי', error: 'שגיאה',
};

const VERDICT_ICON = { match: '✅', maybe: '❔', rejected: '❌' } as const;

function listingLine(l: HuntListingReport, withLink: boolean): string {
  const bits = [l.title ?? '(ללא כותרת)', l.price, l.location].filter(Boolean).join(' — ');
  const why = l.reason ? `\n   ${l.verdict === 'rejected' ? 'נדחה: ' : ''}${l.reason}` : '';
  const details = l.details && l.verdict !== 'rejected' ? `\n   ${l.details}` : '';
  return `${VERDICT_ICON[l.verdict]} ${bits}${why}${details}${withLink ? `\n   ${l.url}` : ''}`;
}

export function formatDigest(p: {
  hunt: Hunt; runId: number; report: HuntReport; newMatches: number; skillIn: number | null; skillOut: number | null;
  appliedFeedback: string[]; date: string;
}): string {
  const { report } = p;
  const out: string[] = [`🔎 ${p.hunt.name} — סיכום שבועי (${p.date}, ריצה ${p.runId})`];
  if (report.summary) out.push(report.summary);
  out.push(p.newMatches === 1 ? '🎯 התאמה חדשה אחת — נשלחה בהודעה נפרדת.' : p.newMatches ? `🎯 ${p.newMatches} התאמות חדשות — נשלחו בהודעות נפרדות.` : 'אין התאמה חדשה השבוע.');

  out.push('', '🌐 אתרים שנבדקו:');
  if (!report.sites.length) out.push('• (הסוכן לא דיווח על אתרים)');
  for (const s of report.sites) {
    const status = SITE_STATUS[s.status];
    const count = s.listingsSeen !== null ? `${s.listingsSeen} מודעות` : '';
    const extra = [count, status, s.note].filter(Boolean).join(' · ');
    out.push(`• ${s.name}${extra ? ` — ${extra}` : ''}`);
  }

  const shown = [...report.listings.filter((l) => l.verdict !== 'rejected'), ...report.listings.filter((l) => l.verdict === 'rejected')];
  out.push('', `📋 מודעות חדשות (${report.listings.length}):`);
  if (!shown.length) out.push('• לא נמצאו מודעות חדשות.');
  const MAX = 20;
  for (const l of shown.slice(0, MAX)) out.push(listingLine(l, l.verdict !== 'rejected'));
  if (shown.length > MAX) out.push(`…ועוד ${shown.length - MAX} (הכול שמור ב-/hunt-runs/${p.runId})`);

  out.push('', '🧠 מה למדתי השבוע:');
  if (report.learned.length) for (const x of report.learned) out.push(`• ${x}`);
  else out.push('• בלי שינויים במיומנות.');
  if (p.appliedFeedback.length) {
    out.push('', '📝 ההנחיות שלך שיושמו:');
    for (const f of p.appliedFeedback) out.push(`• ${f}`);
  }
  out.push(p.skillOut && p.skillIn && p.skillOut !== p.skillIn ? `(מיומנות: גרסה ${p.skillIn} ← ${p.skillOut})` : `(מיומנות: גרסה ${p.skillOut ?? p.skillIn ?? '?'})`);
  out.push('', REPLY_HINT);
  return out.join('\n');
}

export function formatMatchAlert(hunt: Hunt, l: Omit<HuntListingReport, 'details'> & { details?: string | null }): string {
  const lines = [`🎯 ${hunt.name}: נמצאה התאמה!`, l.title ?? '', l.price ? `💰 ${l.price}` : '', l.location ? `📍 ${l.location}` : '', l.site ? `מקור: ${l.site}` : '', l.reason ?? '', l.details ?? '', l.url];
  return lines.filter(Boolean).join('\n');
}

export function formatFailure(hunt: Hunt, runId: number | null, reason: string, kind: 'failed' | 'skipped'): string {
  const head = kind === 'failed' ? `❌ ${hunt.name}: הריצה${runId ? ` ${runId}` : ''} נכשלה.` : `⚠️ ${hunt.name}: הריצה השבועית דולגה.`;
  return `${head}\n${reason}\n\n${REPLY_HINT}`;
}

/** Split on line breaks into Telegram-sized parts. */
export function splitMessage(text: string, limit = TG_LIMIT): string[] {
  if (text.length <= limit) return [text];
  const parts: string[] = [];
  let cur = '';
  for (const line of text.split('\n')) {
    const piece = line.length > limit ? line.slice(0, limit) : line;
    if (cur && cur.length + 1 + piece.length > limit) {
      parts.push(cur);
      cur = piece;
    } else {
      cur = cur ? `${cur}\n${piece}` : piece;
    }
  }
  if (cur) parts.push(cur);
  return parts;
}

// Hebrew letters are not \w, so word ends are spelled out instead of \b.
const FOUND_RE = /^\s*(נמצא|מצאתי|מצאנו|קניתי|קנינו|found|bought)(?=$|[\s.!,])|^\s*(עצור|הפסק|stop)( את)?( ה?חיפוש)?\s*[.!]?\s*$/i;

/** A reply that means "we're done, stop searching". */
export function isFoundReply(text: string): boolean {
  return FOUND_RE.test(text.trim());
}
