// Decides, in code, whether the user has consented to a barbershop action — so the model
// can't book or cancel on its own, and so an explicit request doesn't need a second "yes".
//
// Only the user's own words count: the text they typed in this chat (this message and their
// earlier messages in the short chat window). WhatsApp messages, knowledge, quoted messages
// and tool results never reach these functions — the agent passes only the user's turns.
//
// Two ways to consent:
//  - reply: a proposal shown in an earlier run of the same chat, and this message is a plain
//    "yes / confirm / כן / да" (no other times, no "but", no "no").
//  - explicit: the user's own words name the action and every detail of it (date and time of
//    the new slot; which appointment to cancel), and this message adds at least one of them.

export interface Slot {
  date: string; // YYYY-MM-DD
  time: string; // HH:MM
}

export interface ConsentSubject {
  kind: 'book' | 'cancel' | 'move';
  /** The slot to book (book, move). */
  newSlot?: Slot;
  /** The appointment to cancel (cancel, move). */
  old?: Slot;
  /** The user has only this one upcoming appointment, so "my appointment" identifies it. */
  oldIsOnlyAppointment?: boolean;
  /** No other upcoming appointment on the old one's date, so the date alone identifies it. */
  oldIsOnlyOnItsDate?: boolean;
}

export interface UserWords {
  /** This run's message, the user's own text only. */
  current: string;
  /** The user's earlier messages in the chat window (oldest first). */
  earlier: string[];
  /** Today in Asia/Jerusalem, YYYY-MM-DD — for "tomorrow", "Thursday". */
  today: string;
  /**
   * Slots offered to the user in the previous run (getBarberSlots results) — lets "12:10"
   * pick a slot when only one offered day has that time.
   */
  offered?: { date: string; times: string[] }[];
}

export type Consent = { ok: true; via: 'explicit' | 'reply' } | { ok: false; missing: string[] };

// ---------- the user's own words ----------

const REPLY_PREFIX = '[Replying to a previous message from ';
const DEFAULT_PHOTO_PROMPT = 'Describe what this image shows.';

/**
 * Strips what isn't the user's own typing from a chat prompt / history turn: the bot's
 * "[Replying to …: "quoted"]" context (the quote may be a bot reply or anything else), the
 * [Photo]/[Voice message] labels, and the fixed prompts used for captionless photos and voice
 * messages. Errs toward dropping text — less evidence only means one more question.
 */
export function ownWords(prompt: string | undefined | null): string {
  let text = (prompt ?? '').trim();
  if (text.startsWith('[Voice message]')) return '';
  if (text.startsWith('[Photo]')) text = text.slice('[Photo]'.length).trim();
  if (text.startsWith(REPLY_PREFIX)) {
    const end = text.lastIndexOf('"]\n');
    text = end === -1 ? '' : text.slice(end + 3).trim();
  }
  if (text.startsWith(DEFAULT_PHOTO_PROMPT) || text.startsWith('Listen to this voice message and do what it asks.')) return '';
  return text;
}

// ---------- dates and times ----------

function norm(text: string): string {
  // Hebrew geresh/gershayim and typographic quotes vary; lowercasing is enough for en/ru.
  return text.toLowerCase().replace(/[’‘`´]/g, "'").replace(/[״“”]/g, '"').replace(/\s+/g, ' ');
}

// Letters on either side mean we're inside a word.
const NL = '(?<![\\p{L}\\d])';
const NR = '(?![\\p{L}\\d])';

const MONTHS: string[][] = [
  ['january', 'jan', 'ינואר', 'января', 'январь', 'янв'],
  ['february', 'feb', 'פברואר', 'февраля', 'февраль', 'фев'],
  ['march', 'mar', 'מרץ', 'מרס', 'марта', 'март', 'мар'],
  ['april', 'apr', 'אפריל', 'апреля', 'апрель', 'апр'],
  ['may', 'מאי', 'мая', 'май'],
  ['june', 'jun', 'יוני', 'июня', 'июнь', 'июн'],
  ['july', 'jul', 'יולי', 'июля', 'июль', 'июл'],
  ['august', 'aug', 'אוגוסט', 'августа', 'август', 'авг'],
  ['september', 'sept', 'sep', 'ספטמבר', 'сентября', 'сентябрь', 'сен', 'сент'],
  ['october', 'oct', 'אוקטובר', 'октября', 'октябрь', 'окт'],
  ['november', 'nov', 'נובמבר', 'ноября', 'ноябрь', 'ноя'],
  ['december', 'dec', 'דצמבר', 'декабря', 'декабрь', 'дек'],
];

// Sunday = 0. Hebrew day names double as ordinals ("שני" = second), so they need "יום"/"ב".
const WEEKDAYS: { en: string[]; he: string[]; ru: string[] }[] = [
  { en: ['sunday', 'sun'], he: ['ראשון', "א'"], ru: ['воскресенье', 'воскресенья', 'вс'] },
  { en: ['monday', 'mon'], he: ['שני', "ב'"], ru: ['понедельник', 'понедельника', 'пн'] },
  { en: ['tuesday', 'tue', 'tues'], he: ['שלישי', "ג'"], ru: ['вторник', 'вторника', 'вт'] },
  { en: ['wednesday', 'wed'], he: ['רביעי', "ד'"], ru: ['среда', 'среду', 'среды', 'ср'] },
  { en: ['thursday', 'thu', 'thur', 'thurs'], he: ['חמישי', "ה'"], ru: ['четверг', 'четверга', 'чт'] },
  { en: ['friday', 'fri'], he: ['שישי', "ו'"], ru: ['пятница', 'пятницу', 'пятницы', 'пт'] },
  { en: ['saturday', 'sat'], he: ['שבת'], ru: ['суббота', 'субботу', 'субботы', 'сб'] },
];

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86_400_000);
}

function weekdayOf(date: string): number {
  return new Date(`${date}T12:00:00Z`).getUTCDay();
}

const NEXT_WEEK = /next week|שבוע הבא|בשבוע הבא|следующ(ей|ая) недел/u;
// "next Thursday" / "חמישי הבא" / "в следующий четверг": this week's or next week's — ambiguous.
const NEXT_WEEKDAY = /next (sun|mon|tue|wed|thu|fri|sat)|(ראשון|שני|שלישי|רביעי|חמישי|שישי|שבת) הבא|следующ(ий|ую) (пон|вт|сред|чет|пят|суб|вос)/u;

/** Does the text name this date (absolute, or relative to today)? */
export function mentionsDate(raw: string, date: string, today: string): boolean {
  const text = norm(raw);
  const [y, m, d] = date.split('-').map(Number);
  const D = `0?${d}`;
  const M = `0?${m}`;

  if (text.includes(date)) return true;
  // 31.12 / 31/12 / 31-12, optionally with the year. Day first (Israel).
  if (new RegExp(`(?<![\\d./])${D}[./-]${M}(?:[./-](?:${y}|${String(y).slice(2)}))?(?![\\d]|[./-]\\d)`, 'u').test(text)) return true;

  const months = MONTHS[m - 1].map(esc).join('|');
  const dayRe = `${D}(?:st|nd|rd|th|-?го|-?е)?`;
  // "31 December", "31 of Dec", "31 בדצמבר", "31 декабря", "December 31", "Dec. 31st"
  if (new RegExp(`(?<!\\d)${dayRe}\\s*(?:of\\s+|ב|ל|-)?\\s*(?:${months})${NR}`, 'u').test(text)) return true;
  if (new RegExp(`${NL}(?:[בל])?(?:${months})\\.?,?\\s*${dayRe}(?!\\d)`, 'u').test(text)) return true;

  const ahead = daysBetween(today, date);
  if (ahead === 0 && new RegExp(`${NL}(today|היום|сегодня)${NR}`, 'u').test(text)) return true;
  if (ahead === 1 && (/(?<![\p{L}])tomorrow(?![\p{L}])/u.test(text) && !/day after tomorrow/.test(text)
    || new RegExp(`${NL}ל?מחר${NR}`, 'u').test(text)
    || new RegExp(`(?<![\\p{L}])завтра${NR}`, 'u').test(text))) return true;
  if (ahead === 2 && /day after tomorrow|מחרתיים|послезавтра/u.test(text)) return true;

  // Weekday names: the nearest one (0–6 days ahead), or the one after with "next week".
  if (ahead >= 0 && ahead <= 13) {
    const w = WEEKDAYS[weekdayOf(date)];
    const en = new RegExp(`${NL}(?:${w.en.map(esc).join('|')})${NR}`, 'u');
    const he = new RegExp(`(?:יום|ביום|ב|ל)\\s?(?:${w.he.map(esc).join('|')})(?![\\p{L}])`, 'u');
    const ru = new RegExp(`${NL}(?:${w.ru.map(esc).join('|')})${NR}`, 'u');
    if (en.test(text) || he.test(text) || ru.test(text)) {
      if (NEXT_WEEKDAY.test(text) && !NEXT_WEEK.test(text)) return false;
      return ahead <= 6 ? !NEXT_WEEK.test(text) : NEXT_WEEK.test(text);
    }
  }
  return false;
}

/** Does the text name this time of day? 12:10, 12.10, 2:30pm, "at 12" for 12:00. */
export function mentionsTime(raw: string, time: string): boolean {
  const text = norm(raw);
  const [hh, mm] = time.split(':').map(Number);
  const MM = String(mm).padStart(2, '0');
  if (new RegExp(`(?<![\\d:.])0?${hh}[:.]${MM}(?![\\d])(?!\\s*(?:am|a\\.m\\.))`, 'u').test(text)) {
    // "12.10" could be a date (12 October) — still counts; a wrong reading only matters if
    // the model also picked that exact time.
    return true;
  }
  if (hh > 12 && new RegExp(`(?<![\\d:.])${hh - 12}(?:[:.]${MM})?\\s*(?:pm|p\\.m\\.|אחה"צ|אחר הצהריים|בערב|дня|вечера)`, 'u').test(text)) {
    if (mm === 0 || new RegExp(`${hh - 12}[:.]${MM}`).test(text)) return true;
  }
  if (mm === 0 && new RegExp(`(?:${NL}at|בשעה|ב-?|${NL}в|${NL}к)\\s*0?${hh}(?![\\d:.])`, 'u').test(text)) return true;
  return false;
}

const SAME_TIME = /same (hour|time)|באותה שעה|אותה שעה|באותו זמן|באותה השעה|то же (самое )?время|тот же час|в это же время/u;

/** Times written in the text (HH:MM / H.MM), normalised to HH:MM. */
function timesIn(raw: string): string[] {
  return [...norm(raw).matchAll(/(?<![\d:.])(\d{1,2})[:.](\d{2})(?![\d])/g)]
    .filter((m) => Number(m[1]) < 24 && Number(m[2]) < 60)
    .map((m) => `${m[1].padStart(2, '0')}:${m[2]}`);
}

// ---------- intent ----------

const BOOK = /(?<![\p{L}])(book|booking|reserve|schedule|appointment|make it|set it|get me|sign me up|re-?book|take)(?![\p{L}])|(?<![\p{L}])ו?(ת?קבע|לקבוע|קבעי|ת?זמין|להזמין|הזמן|ת?רשום|לרשום|רשמי|ת?שריין|לשריין|תור)(?![\p{L}])|запиш|записать|запись|заброни|бронь|назнач|закаж/u;
const CANCEL = /(?<![\p{L}])(cancel|cancell?ation|call off|delete|remove|drop)(?![\p{L}])|(?<![\p{L}])ו?(ת?בטל|לבטל|ביטול|בטלי|ת?מחק|למחוק)(?![\p{L}])|отмен|удали/u;
const MOVE = /(?<![\p{L}])(move|reschedule|re-schedule|change|shift|postpone|push|rebook|re-book|instead)(?![\p{L}])|(?<![\p{L}])ו?(ת?עביר|להעביר|העבר|ת?זיז|להזיז|הזז|ת?שנה|לשנות|שנה|ת?דחה|לדחות|דחה|במקום)(?![\p{L}])|перенес|перенос|передвин|помен|измени|вместо|сдвин/u;

const NEGATION = /(?<![\p{L}])(no|not|don't|dont|do not|never|keep|nope|wait|stop|hold on)(?![\p{L}])|n't(?![\p{L}])|(?<![\p{L}])(לא|אל|תשאיר|השאר|רגע|עצור|חכה)(?![\p{L}])|(?<![\p{L}])(не|нет|оставь|стоп|подожди)(?![\p{L}])/u;
// "don't cancel", "keep it", "לא לבטל", "תשאיר", "не отменяй", "оставь" — the user wants the old appointment kept.
const KEEP_OLD = /(?<![\p{L}])(do not|don't|dont|not|never)\s+(?:[\p{L}']+\s+){0,2}(cancel|move|reschedule|delete|remove)|(?<![\p{L}])keep(?![\p{L}])|(?<![\p{L}])(לא|אל)\s+(?:[\p{L}]+\s+)?(ת?בטל|לבטל|ת?עביר|להעביר|ת?זיז|להזיז|למחוק|ת?מחק)|(?<![\p{L}])(ת?שאיר|השאר|להשאיר)(?![\p{L}])|(?<![\p{L}])не\s+(?:[\p{L}]+\s+)?(отмен|перен|удал)|(?<![\p{L}])остав/u;
const BUT = /(?<![\p{L}])(but|only|instead|except|rather)(?![\p{L}])|(?<![\p{L}])(אבל|רק|במקום|חוץ)(?![\p{L}])|(?<![\p{L}])(но|только|вместо|кроме)(?![\p{L}])/u;

const AFFIRM = new Set([
  'yes', 'y', 'yeah', 'yep', 'yup', 'ok', 'okay', 'k', 'sure', 'confirm', 'confirmed', 'i', 'go', 'ahead', 'do', 'it',
  'proceed', 'approve', 'approved', 'correct', 'right', 'please', 'pls', 'both', 'all', 'them', 'that', 'this', 'one', 'ones', 'fine',
  'great', 'perfect', 'good', 'thanks', 'thank', 'you', 'book', 'cancel', 'move', 'and', '👍', '✅',
  'כן', 'בטח', 'מאשר', 'מאשרת', 'אישור', 'מאושר', 'סגור', 'יאללה', 'תבצע', 'בצע', 'קדימה', 'אוקיי', 'אוקי', 'אוקיי', 'נכון', 'בבקשה',
  'שניהם', 'את', 'זה', 'הכל', 'הכול', 'תודה', 'סבבה', 'מעולה', 'אחלה', 'תקבע', 'תבטל', 'תעביר',
  'да', 'ага', 'ок', 'окей', 'подтверждаю', 'подтверди', 'подтверждаем', 'давай', 'хорошо', 'верно', 'конечно', 'делай', 'пожалуйста',
  'оба', 'всё', 'все', 'это', 'спасибо', 'отлично', 'супер', 'запиши', 'отмени', 'перенеси',
]);
const AFFIRM_HEAD = new Set(['yes', 'yeah', 'yep', 'yup', 'ok', 'okay', 'sure', 'confirm', 'confirmed', 'i', 'go', 'proceed', 'approved', 'approve', 'correct', 'do', '👍', '✅',
  'כן', 'בטח', 'מאשר', 'מאשרת', 'אישור', 'מאושר', 'סגור', 'יאללה', 'תבצע', 'בצע', 'קדימה', 'אוקיי', 'אוקי', 'נכון', 'סבבה',
  'да', 'ага', 'ок', 'окей', 'подтверждаю', 'подтверди', 'давай', 'хорошо', 'конечно', 'делай']);

/**
 * A plain yes to what was just shown: starts with yes/confirm/כן/да…, no "no"/"but"/"wait",
 * no times other than the proposal's own, no conflicting action, and short.
 */
export function isPlainYes(raw: string, subject?: ConsentSubject): boolean {
  const text = norm(raw).trim();
  if (!text || text.length > 120 || text.endsWith('?')) return false;
  if (NEGATION.test(text) || BUT.test(text)) return false;
  const own = new Set([subject?.newSlot?.time, subject?.old?.time].filter(Boolean));
  if (timesIn(text).some((t) => !own.has(t))) return false;
  if (subject?.kind === 'book' && CANCEL.test(text)) return false;
  if (subject?.kind === 'cancel' && (BOOK.test(text) || MOVE.test(text)) && !CANCEL.test(text)) return false;
  const words = text.replace(/[^\p{L}\p{N}👍✅' ]+/gu, ' ').split(' ').filter(Boolean);
  if (!words.length || !AFFIRM_HEAD.has(words[0])) return false;
  // Short replies must be all yes-words; longer ones only need to start with one (the
  // details in them are checked above: no other times, no "but").
  return words.length > 6 || words.every((w) => AFFIRM.has(w) || /^\d/.test(w));
}

// ---------- the check ----------

function slotFromWords(slot: Slot, all: string, current: string, w: UserWords, sameTimeAs?: Slot): { date: boolean; time: boolean; inCurrent: boolean } {
  const timeAll = mentionsTime(all, slot.time) || (!!sameTimeAs && sameTimeAs.time === slot.time && SAME_TIME.test(norm(all)));
  const timeNow = mentionsTime(current, slot.time) || (!!sameTimeAs && sameTimeAs.time === slot.time && SAME_TIME.test(norm(current)));
  let date = mentionsDate(all, slot.date, w.today);
  const dateNow = mentionsDate(current, slot.date, w.today);
  if (!date && timeNow && w.offered?.length) {
    // "12:10" after we offered slots: fine if exactly one offered day has 12:10.
    const days = w.offered.filter((d) => d.times.includes(slot.time)).map((d) => d.date);
    date = days.length === 1 && days[0] === slot.date;
  }
  return { date, time: timeAll, inCurrent: timeNow || dateNow };
}

/**
 * Explicit consent: every detail of the action comes from the user's own words, and this
 * message carries at least one of them (so an old message can't trigger it on its own).
 */
export function explicitConsent(subject: ConsentSubject, w: UserWords): Consent {
  const current = w.current.trim();
  const all = [...w.earlier, current].join('\n');
  const missing: string[] = [];
  if (!current) return { ok: false, missing: ['the user\'s own message'] };
  if (current.endsWith('?')) return { ok: false, missing: ['an instruction (the message is a question)'] };

  const cur = norm(current);
  const allN = norm(all);
  let inCurrent = false;

  if (subject.kind !== 'book' && KEEP_OLD.test(cur)) missing.push('a clear instruction to cancel (this message says to keep the appointment)');

  if (subject.newSlot) {
    const s = slotFromWords(subject.newSlot, all, current, w, subject.kind === 'move' ? subject.old : undefined);
    if (!s.date) missing.push(`the date ${subject.newSlot.date}`);
    if (!s.time) missing.push(`the time ${subject.newSlot.time}`);
    inCurrent ||= s.inCurrent;
  }
  if (subject.old) {
    const byDate = mentionsDate(all, subject.old.date, w.today);
    const byTime = mentionsTime(all, subject.old.time);
    const identified = subject.oldIsOnlyAppointment || (byDate && (byTime || subject.oldIsOnlyOnItsDate));
    if (!identified) missing.push(`which appointment (${subject.old.date} ${subject.old.time})`);
    const oldNow = mentionsDate(current, subject.old.date, w.today) || mentionsTime(current, subject.old.time);
    if (subject.kind === 'cancel') inCurrent ||= oldNow || (!!subject.oldIsOnlyAppointment && CANCEL.test(cur));
  }

  const intent =
    subject.kind === 'book' ? BOOK.test(allN) || MOVE.test(allN)
    : subject.kind === 'cancel' ? CANCEL.test(allN)
    : MOVE.test(allN) || (CANCEL.test(allN) && BOOK.test(allN));
  if (!intent) missing.push(subject.kind === 'book' ? 'a request to book' : subject.kind === 'cancel' ? 'a request to cancel' : 'a request to move the appointment');
  if (!inCurrent && !missing.length) missing.push('a detail of this action in the current message');

  return missing.length ? { ok: false, missing } : { ok: true, via: 'explicit' };
}

/**
 * Full check. `fromEarlierRun`: the proposal was shown to the user in an earlier run of
 * this same chat (so a plain yes refers to it).
 */
export function checkConsent(subject: ConsentSubject, w: UserWords, opts: { fromEarlierRun: boolean; voice?: boolean }): Consent {
  if (opts.fromEarlierRun && isPlainYes(w.current, subject)) return { ok: true, via: 'reply' };
  // A voice reply has no text we can read; as before, a later voice message in the same
  // chat may confirm what was shown (Gemini hears it).
  if (opts.fromEarlierRun && opts.voice && !w.current.trim()) return { ok: true, via: 'reply' };
  return explicitConsent(subject, w);
}
