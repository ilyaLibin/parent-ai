import { createCronJob, createHunt, getHuntBySlug, getMetaFlag, setMetaFlag, updateHunt } from '@parent-ai/shared';

// Seeded hunts, each created once on api startup (tracked in _meta, so deleting one from the DB
// does not bring it back). The schedule is a normal legacy cron_jobs row, so it can be paused or
// moved in the dashboard. The first hunt (a wooden storage shed, slug `wooden-shed`) was a
// misunderstanding and is retired; what was wanted is a lumber-yard business.

const SIX_MONTHS_MS = 182 * 24 * 3600_000;
export const WEEKLY_SCHEDULE = '0 6 * * 0'; // Sundays 06:00 (the cron container runs in Asia/Jerusalem)

export const LUMBER_SLUG = 'lumber-yard-business';
export const LUMBER_NAME = 'עסק מחסן עצים למכירה';

export const LUMBER_BRIEF = `לקנות עסק: מחסן עצים פעיל — עסק שמוכר עץ (קורות, דקים, לוחות, עץ לבנייה ולנגרות) ומבצע חיתוך לפי מידה ללקוחות. לא מחפשים מוצר מעץ — מחפשים את העסק עצמו.
- אזור: עדיפות לצפון — חיפה והקריות, נשר, טבעון, יקנעם, עמק יזרעאל, עפולה, עכו, כרמיאל, נהריה, הגליל, העמקים, הגולן. מרכז הארץ — "maybe". דרום — "maybe" רק אם יוצא דופן, אחרת rejected.
- "match" = עסק פעיל (going concern) שמוכר עצים/קורות/דקים עם חיתוך לפי מידה ומוצע למכירה — כולו, מניות/שותפות שליטה, או המלאי + האתר + הציוד שלו כעסק חי (כולל מכירה מכונס נכסים / מפרק).
- "maybe" = קרוב אבל לא בדיוק: עסק חומרי בניין עם מחלקת עץ גדולה, נגרייה שמוכרת עץ לקהל, יבואן/סיטונאי עץ, מחסן עצים שמחפש שותף או משקיע, כינוס נכסים של מחסן עצים עם מעט פרטים, או מודעת "עסק למכירה" שלא ברור מה הוא מוכר.
- rejected = מחסני עץ לגינה (מבנים) ומוצרי עץ למכירה, רהיטים ונגריית רהיטים בלבד, עצים להסקה בלבד, קרקע/נכס/מבנה/שטח אחסון בלי העסק, ציוד בודד בלי העסק, מודעות "מחפש לקנות", עסקים מתחומים אחרים.
- לכל מודעה רלוונטית, ב-details: מחיר מבוקש, מחזור/רווח אם כתוב, מה כלול (מלאי, ציוד ומסורים, מבנה — בבעלות או בשכירות, עובדים, רכבים/מלגזות, לקוחות), גודל השטח, ומי מפרסם (בעלים / מתווך / כונס — שם בלבד). אל תיצור קשר עם אף אחד.
- תקציב עדיין לא נקבע — הבעלים יוסיף גבולות בתגובה לסיכום.`;

export const LUMBER_SKILL = `# Skill: finding a lumber-yard business (מחסן עצים) for sale in Israel

What counts is a BUSINESS for sale (going concern), not wood products. Business-for-sale ads are rare and
often vague ("עסק רווחי בתחום הבנייה") — open the vague ones in the north and read them.

## Search terms (Hebrew first)
- "מחסן עצים למכירה", "עסק מחסן עצים למכירה", "מחסן עצים עסק למכירה", "עסק עצים למכירה", "עסק לחומרי בניין ועצים למכירה"
- "מכירת עסק עצים", "קורות ודקים עסק למכירה", "נגרייה ומחסן עצים למכירה", "עסק למכירה בצפון עצים"
- Receivership / liquidation: "כונס נכסים מחסן עצים", "מכירת עסק כונס נכסים עצים", "פירוק חברה עצים הזמנה להציע הצעות", "מכרז מכירת מלאי עץ"
- Skip results with: "מחסן עץ לגינה", מחסני גינה, "עצים להסקה", רהיטים, "מחפש לקנות", "דרוש"

## Sources (ALL UNVERIFIED seed list — rank them after the first run; save exact working URLs and filters)
1. Yad2 — businesses for sale (עסקים למכירה, under נדל"ן מסחרי / commercial). Find the section from Yad2's own menu
   or a Google search "יד2 עסקים למכירה"; filter to the north if possible; search "עצים" / "עץ" / "חומרי בניין".
2. Business brokers (מתווכי עסקים) — Google "מתווך עסקים צפון", "תיווך עסקים למכירה", "עסקים למכירה אתר";
   keep the brokers and business-for-sale sites that list Israeli businesses with categories, drop the rest.
3. Facebook groups for buying/selling businesses ("קנייה ומכירה של עסקים", "עסקים למכירה בישראל",
   "עסקים למכירה בצפון") and Facebook Marketplace — needs a login in the agent's Chrome; if logged out
   mark "login_required" (the owner can log in via /browser).
4. Business-for-sale classifieds of the press: Globes and TheMarker (classifieds / "עסקים למכירה" / legal
   notices) — check whether they still exist and are searchable.
5. Receivership / liquidation notices (כינוס נכסים, פירוק, "הזמנה להציע הצעות") — via Google with the terms
   above; lawyers' and receivers' notice pages often list going concerns for sale.
6. Other classifieds with a business category (e.g. Homeless "עסקים למכירה", Komo, Madlan commercial) —
   unverified; keep only if they have a business-for-sale section with recent ads.
7. Market watch (optional, once a month): a list of the lumber yards operating in the north (directories such
   as d.co.il / b144 "מחסן עצים" + city) — a yard advertising "closing down" / "selling the business" is a lead.

## Judging
- match: an operating lumber yard selling beams/decking/boards with cutting to size, offered for sale (whole
  business, controlling share, or stock + site + equipment as a going concern; receivership sale counts).
- maybe: building-materials business with a big wood department, carpentry that sells wood to the public,
  wood importer/wholesaler, a yard looking for a partner/investor, or a vague "business for sale" ad in the north.
- rejected: garden sheds and wood products, furniture makers, firewood-only, land/property/warehouse without
  the business, single machines, wanted-to-buy ads, other industries.
- Always fill "details": asking price, turnover/profit if stated, what is included, area, owned/rented site,
  who advertises (owner / broker / receiver). Never contact anyone.

## Run log (keep the last ~8 lines)
`;

export function seedHunts(): void {
  const flag = `hunt_seed:${LUMBER_SLUG}`;
  if (getMetaFlag(flag) || getHuntBySlug(LUMBER_SLUG)) return;
  const now = Date.now();
  const hunt = createHunt({ slug: LUMBER_SLUG, name: LUMBER_NAME, brief: LUMBER_BRIEF, skill: LUMBER_SKILL, intervalDays: 7, endsAt: now + SIX_MONTHS_MS, now });
  const job = createCronJob({ name: `hunt: ${LUMBER_NAME}`, schedule: WEEKLY_SCHEDULE, endpoint: `/hunts/${hunt.id}/run`, method: 'POST', body: '{"trigger":"cron"}', enabled: true, prompt: null });
  updateHunt(hunt.id, { cronJobId: job.id });
  setMetaFlag(flag, String(now));
  console.log(`[hunt] seeded "${hunt.name}" (hunt ${hunt.id}, cron job ${job.id})`);
}
