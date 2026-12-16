// Claude Code's usage-limit error → when it resets. A copy of the browser runner's parser
// (packages/browser-runner/src/dev.ts), used by the api to retry task runs that failed only
// because the owner's subscription hit its limit (collection imports run Claude on it).

const TZ = 'Asia/Jerusalem';
/** Start a little after the announced reset. */
export const LIMIT_MARGIN_MS = 2 * 60_000;
/** A limit message whose reset time can't be read: try again after this. */
export const LIMIT_FALLBACK_MS = 60 * 60_000;

interface Zoned { y: number; mo: number; d: number; h: number; mi: number; wd: number }
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** Wall-clock parts of an instant in a time zone. */
function zoned(t: number, tz = TZ): Zoned {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', weekday: 'short', hourCycle: 'h23',
  }).formatToParts(new Date(t));
  const g = (k: string) => parts.find((p) => p.type === k)?.value ?? '';
  return { y: +g('year'), mo: +g('month'), d: +g('day'), h: +g('hour') % 24, mi: +g('minute'), wd: WEEKDAYS.indexOf(g('weekday').slice(0, 3).toLowerCase()) };
}

/** The instant of a wall-clock time in a time zone (day/month overflow is fine). */
function fromZoned(y: number, mo: number, d: number, h: number, mi: number, tz = TZ): number {
  const want = Date.UTC(y, mo - 1, d, h, mi);
  let t = want;
  for (let i = 0; i < 3; i++) {
    const z = zoned(t, tz);
    const diff = want - Date.UTC(z.y, z.mo - 1, z.d, z.h, z.mi);
    if (!diff) break;
    t += diff;
  }
  return t;
}

const validTz = (tz: string) => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};

/**
 * Claude Code's usage-limit error ("You've hit your 5-hour limit · resets 3pm (Asia/Jerusalem)",
 * "Claude AI usage limit reached|1734567890", "weekly limit · resets Mon 9am", "resets Dec 18, 3:30pm")
 * → when to resume (reset + margin). null = not a usage-limit message.
 */
export function parseUsageLimit(text: string, now: number): number | null {
  if (!/(?:you'?ve|you have) hit your [^\n]{0,40}limit|usage limit reached|(?:5-hour|weekly|session|opus|usage) limit (?:reached|hit)/i.test(text)) return null;
  const epoch = text.match(/limit reached\|(\d{10,13})/i);
  if (epoch) {
    const n = Number(epoch[1]);
    return Math.max(now, n < 1e12 ? n * 1000 : n) + LIMIT_MARGIN_MS;
  }
  const m = text.match(/resets?\s+(?:at\s+)?([^\n(]*?)\s*(?:\(([^)]+)\))?\s*(?:$|\n|[.·])/im);
  const when = m?.[1]?.trim().toLowerCase() ?? '';
  const tm = when.match(/(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*$/);
  if (!tm) return now + LIMIT_FALLBACK_MS;
  const tz = m?.[2] && validTz(m[2].trim()) ? m[2].trim() : TZ;
  let h = Number(tm[1]);
  const mi = Number(tm[2] ?? 0);
  if (tm[3] === 'pm' && h < 12) h += 12;
  if (tm[3] === 'am' && h === 12) h = 0;
  if (h > 23 || mi > 59) return now + LIMIT_FALLBACK_MS;
  const z = zoned(now, tz);
  const rest = when.slice(0, tm.index).replace(/\bat\b|,/g, ' ').trim();
  const md = rest.match(/([a-z]{3})[a-z]*\.?\s+(\d{1,2})/);
  const wdName = rest.match(/\b(sun|mon|tue|wed|thu|fri|sat)[a-z]*/);
  let at: number;
  if (md && MONTHS.includes(md[1])) {
    const mo = MONTHS.indexOf(md[1]) + 1;
    at = fromZoned(z.y, mo, Number(md[2]), h, mi, tz);
    if (at < now - 86_400_000) at = fromZoned(z.y + 1, mo, Number(md[2]), h, mi, tz);
  } else if (wdName && z.wd >= 0) {
    const add = (WEEKDAYS.indexOf(wdName[1]) - z.wd + 7) % 7;
    at = fromZoned(z.y, z.mo, z.d + add, h, mi, tz);
    if (at <= now) at = fromZoned(z.y, z.mo, z.d + add + 7, h, mi, tz);
  } else {
    at = fromZoned(z.y, z.mo, z.d, h, mi, tz);
    if (at <= now) at = fromZoned(z.y, z.mo, z.d + 1, h, mi, tz);
  }
  return at + LIMIT_MARGIN_MS;
}
