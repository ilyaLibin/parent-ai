// Reel-link detection and the recipe card the bot replies with. Plain text (no
// Markdown) so recipe content can never break Telegram's parser.

const URL_RE = /https?:\/\/[^\s<>"']+/gi;
const SITE_PATHS: { hosts: Set<string>; paths: RegExp }[] = [
  { hosts: new Set(['instagram.com', 'www.instagram.com']), paths: /^\/(reels?|p|tv)\/[^/]+/ },
  { hosts: new Set(['facebook.com', 'www.facebook.com', 'm.facebook.com']), paths: /^\/(reel\/|share\/[rv]\/|watch|[^/]+\/videos\/|videos\/)/ },
  { hosts: new Set(['fb.watch']), paths: /^\/./ },
];
const CAPTION_LIMIT = 1024;
const STEPS_LIMIT = 4000;

export function extractReelUrl(text: string): { url: string; force: boolean } | null {
  for (const match of text.match(URL_RE) ?? []) {
    let u: URL;
    try {
      u = new URL(match);
    } catch {
      continue;
    }
    const host = u.hostname.toLowerCase();
    if (SITE_PATHS.some((s) => s.hosts.has(host) && s.paths.test(u.pathname))) {
      return { url: match, force: text.includes('עדכן') };
    }
  }
  return null;
}

export interface RecipeCardInput {
  title: string;
  tags: string[];
  totalMinutes: number | null;
  ingredients: { text: string }[];
  steps: string[];
}

export function formatRecipeCard(r: RecipeCardInput, duplicate: boolean): { caption: string; steps: string | null } {
  const head = [
    ...(duplicate ? ['כבר שמור ✅'] : []),
    `🍽 ${r.title}`,
    [r.tags.map((t) => `#${t.replace(/\s+/g, '_')}`).join(' '), r.totalMinutes ? `⏱ ${r.totalMinutes} דק׳` : '']
      .filter(Boolean).join('  '),
    '',
  ].join('\n');
  const tail = `\n\n👨‍🍳 ${r.steps.length} שלבים`;

  const lines: string[] = [];
  let used = head.length + tail.length;
  for (const [i, ing] of r.ingredients.entries()) {
    const line = `• ${ing.text}`;
    const remaining = r.ingredients.length - i - 1;
    const reserve = remaining > 0 ? 2 : 0; // room for "\n…"
    if (used + line.length + 1 + reserve > CAPTION_LIMIT) {
      lines.push('…');
      break;
    }
    lines.push(line);
    used += line.length + 1;
  }

  const steps = r.steps.map((s, i) => `${i + 1}. ${s}`).join('\n');
  return { caption: head + '\n' + lines.join('\n') + tail, steps: steps.length <= STEPS_LIMIT ? steps : null };
}

const SITE_NAME: Record<string, string> = { instagram: 'אינסטגרם', facebook: 'פייסבוק' };

export function errorMessage(code: string, site?: string): string {
  const name = SITE_NAME[site ?? ''] ?? 'אינסטגרם/פייסבוק';
  switch (code) {
    case 'login_required':
    case 'rate_limited':
      return `${name} חוסם — צריך לחדש cookies → Settings בדשבורד`;
    case 'checkpoint':
      return `${name} מבקש אימות חשבון — בדוק ב-Settings`;
    case 'not_a_recipe':
      return 'לא נראה כמו מתכון';
    case 'fetcher_down':
      return 'שירות ההורדה לא זמין';
    case 'too_long':
      return 'הסרטון ארוך מדי (מעל 10 דקות)';
    case 'unsupported_url':
      return 'הקישור הזה לא נתמך';
    case 'unavailable':
      return `לא הצלחתי להוריד את הסרטון מ${name}`;
    default:
      return 'משהו השתבש בשמירת המתכון';
  }
}

// Instagram re-login (the fetcher logs the burner account in again by itself).
export const RELOGIN_STARTED = 'אינסטגרם התנתק — מתחבר מחדש… הסרטון נשמר בהמתנה';
export const PENDING_NOTE = 'נשמר בהמתנה — אשלים כשהחיבור יחזור';
export const ASK_CODE = 'אינסטגרם שלח קוד ב-SMS — שלח לי אותו כאן';
export const WRONG_CODE = 'הקוד שגוי — שלח שוב';
export const CODE_RECEIVED = 'בודק את הקוד…';
export const RELOGIN_OK = 'התחברתי מחדש לאינסטגרם';

export function reloginFailedMessage(error: string | undefined): string {
  switch (error) {
    case 'bad_password':
      return 'אינסטגרם אומר שהסיסמה שגויה — עדכן אותה ב-Settings';
    case 'checkpoint':
      return 'אינסטגרם מבקש אימות חשבון — בדוק ב-Settings';
    case 'code_timeout':
      return 'לא קיבלתי קוד תוך 10 דקות — שלח את הרילס שוב כדי לנסות שוב';
    case 'code_wrong':
      return 'הקוד היה שגוי 3 פעמים — שלח את הרילס שוב כדי לנסות שוב';
    default:
      return 'ההתחברות לאינסטגרם לא הצליחה — מה שאינסטגרם הציג נמצא ב-Settings';
  }
}
