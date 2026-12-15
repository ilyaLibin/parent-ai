import type { Hunt } from '@parent-ai/shared';
import type { HuntListingReport, HuntReport, SiteStatus } from './hunt.prompt.js';
import type { Comparison, PriceOfferReport, PriceSummary, Trend } from './hunt.price.js';

// Pure: the Telegram texts of a hunt (plain text — they carry web content, so no parse_mode).

export const TG_LIMIT = 3800;
export const REPLY_HINT = '↩️ השב להודעה הזו כדי להוסיף הנחיה לחיפוש (למשל "תוסיף גם את אתר X"). "נמצא" עוצר את החיפוש.';

export type Keyboard = { text: string; callback_data: string }[][];

export function huntKeyboard(huntId: number, opts: { retry?: boolean; stopLabel?: string } = {}): Keyboard {
  return [[
    { text: opts.retry ? '🔁 נסה שוב עכשיו' : '▶️ חפש שוב עכשיו', callback_data: `hunt:run:${huntId}` },
    { text: opts.stopLabel ?? '✅ נמצא — עצור', callback_data: `hunt:found:${huntId}` },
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

// --- price hunts ---

export function ils(n: number): string {
  return `${Math.round(n).toLocaleString('en-US')} ₪`;
}

function shortDate(iso: string | null): string {
  if (!iso) return '?';
  const [, m, d] = iso.split('-');
  return `${Number(d)}.${Number(m)}`;
}

function offerLine(o: PriceOfferReport): string {
  const name = o.label ?? `${o.airline ?? '?'} ${o.route ?? ''}`.trim();
  const stops = o.stops === 0 ? 'ישיר' : o.stops === 1 ? 'עצירה אחת' : o.stops ? `${o.stops} עצירות` : '';
  const route = o.route && !name.includes(o.route) ? o.route : '';
  return `${name}${route ? ` (${route})` : ''}${stops && !name.includes(stops) ? ` · ${stops}` : ''} · ${shortDate(o.departDate)}–${shortDate(o.returnDate)}${o.source ? ` · ${o.source}` : ''}`;
}

const TREND_ICON: Record<Trend, string> = { first: '🆕', down: '↘️', up: '↗️', same: '➡️' };

export function trendText(c: Comparison, what: string): string {
  if (c.trend === 'first' || c.previous === null) return `${TREND_ICON.first} אין עדיין ${what} להשוואה`;
  const pct = Math.abs(Math.round(c.pct ?? 0));
  if (c.trend === 'same') return `${TREND_ICON.same} כמעט ללא שינוי לעומת ${what} (${ils(c.previous)})`;
  const dir = c.trend === 'down' ? 'ירד' : 'עלה';
  return `${TREND_ICON[c.trend]} ${dir} ${ils(Math.abs(c.delta ?? 0))} (${pct}%) לעומת ${what} (${ils(c.previous)})`;
}

export function formatPriceDigest(p: {
  hunt: Hunt; runId: number; report: HuntReport; prices: PriceSummary; skillIn: number | null; skillOut: number | null;
  appliedFeedback: string[]; date: string;
}): string {
  const { report, prices } = p;
  const out: string[] = [`✈️ ${p.hunt.name} — מעקב מחירים שבועי (${p.date}, ריצה ${p.runId})`];
  if (report.summary) out.push(report.summary);

  out.push('');
  if (prices.week) {
    out.push(`📊 השבוע: ${prices.week.runs} בדיקות${prices.week.low !== null ? ` · הנמוך השבוע: ${ils(prices.week.low)}` : ''}`);
  }
  if (prices.best) {
    out.push(`💰 המחיר הכי טוב ${prices.week ? 'היום' : 'השבוע'} (משפחה, כולל מזוודות): ${ils(prices.best.total)}`);
    out.push(`   ${offerLine(prices.best)}`);
    if (prices.best.url) out.push(`   ${prices.best.url}`);
    if (prices.vsLastWeek) out.push(trendText(prices.vsLastWeek, 'השבוע שעבר'));
    if (prices.vsLow && prices.previousLow !== null) {
      out.push(prices.best.total < prices.previousLow ? `📉 שיא נמוך חדש! (הנמוך הקודם: ${ils(prices.previousLow)})` : `הנמוך שנראה עד היום: ${ils(prices.previousLow)}`);
    }
    if (prices.deal) out.push(`🔥 מציאה: ${prices.deal.reason} — נשלחה גם בהודעה נפרדת.`);
    else if (prices.previousLow !== null) out.push('אין מציאה השבוע.');
  } else {
    out.push(`💰 לא נמצא ${prices.week ? 'היום' : 'השבוע'} מחיר שאפשר להשוות (משפחה מלאה כולל מזוודות).`);
  }
  if (report.availability) out.push('', `📅 זמינות: ${report.availability}`);

  if (prices.options.length) {
    out.push('', '📋 לפי אפשרות (הזול ביותר לכל חברה/מסלול):');
    for (const o of prices.options.slice(0, 10)) {
      const t = o.vsLastWeek.trend === 'first' ? 'חדש' : o.vsLastWeek.trend === 'same' ? 'ללא שינוי'
        : `${o.vsLastWeek.trend === 'down' ? '↘️' : '↗️'} ${Math.abs(Math.round(o.vsLastWeek.pct ?? 0))}%`;
      out.push(`• ${ils(o.offer.total)} — ${offerLine(o.offer)} (${t}${o.low !== null ? `, שפל ${ils(o.low)}` : ''})`);
      if (o.offer.url && o.offer !== prices.best) out.push(`   ${o.offer.url}`);
    }
  }
  if (prices.incomplete.length) {
    out.push('', `⚠️ ${prices.incomplete.length} מחירים בלי אישור שהמזוודות כלולות לכל הנוסעים — לא נכנסו להשוואה:`);
    for (const o of prices.incomplete.slice(0, 4)) out.push(`• ${o.priceText ?? ils(o.total)} — ${offerLine(o)}${o.note ? ` — ${o.note}` : ''}`);
  }

  out.push('', '🌐 איפה חיפשתי:');
  if (!report.sites.length) out.push('• (הסוכן לא דיווח על אתרים)');
  for (const s of report.sites) {
    const status = SITE_STATUS[s.status];
    out.push(`• ${s.name}${[status, s.note].filter(Boolean).length ? ` — ${[status, s.note].filter(Boolean).join(' · ')}` : ''}`);
  }
  out.push('', '🧠 מה למדתי השבוע:');
  if (report.learned.length) for (const x of report.learned) out.push(`• ${x}`);
  else out.push('• בלי שינויים במיומנות.');
  if (p.appliedFeedback.length) {
    out.push('', '📝 ההנחיות שלך שיושמו:');
    for (const f of p.appliedFeedback) out.push(`• ${f}`);
  }
  out.push(p.skillOut && p.skillIn && p.skillOut !== p.skillIn ? `(מיומנות: גרסה ${p.skillIn} ← ${p.skillOut})` : `(מיומנות: גרסה ${p.skillOut ?? p.skillIn ?? '?'})`);
  out.push('', REPLY_HINT_PRICE);
  return out.join('\n');
}

export const REPLY_HINT_PRICE = '↩️ השב להודעה הזו כדי לשנות את החיפוש (למשל "תבדוק גם את Etihad", "רק טיסות ישירות"). "עצור" מפסיק את המעקב.';

export function formatDealAlert(hunt: Hunt, deal: { offer: PriceOfferReport; reason: string }): string {
  const o = deal.offer;
  return [`🔥 ${hunt.name}: מחיר טוב!`, `${ils(o.total)} למשפחה, כולל מזוודות`, offerLine(o), deal.reason, o.note ?? '', o.url ?? '']
    .filter(Boolean).join('\n');
}
