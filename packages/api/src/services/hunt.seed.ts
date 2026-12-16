import { createCronJob, createHunt, getHuntBySlug, getMetaFlag, setMetaFlag, updateHunt } from '@parent-ai/shared';

// Seeded hunts, each created once on api startup (tracked in _meta, so deleting one from the DB
// does not bring it back). The schedule is a normal legacy cron_jobs row, so it can be paused or
// moved in the dashboard. The first hunt (a wooden storage shed, slug `wooden-shed`) was a
// misunderstanding and is retired; what was wanted is a lumber-yard business.

const SIX_MONTHS_MS = 182 * 24 * 3600_000;
// Hunts run at night (Israel time — the cron container has TZ=Asia/Jerusalem) so Claude's usage
// window is fresh during the day: daily trackers 00:30, weekly hunts 01:30 (runs take ≤45 min).
export const WEEKLY_SCHEDULE = '30 1 * * 0'; // Sundays 01:30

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

export const FLIGHTS_SLUG = 'flights-thailand-winter-2027';
export const FLIGHTS_NAME = 'טיסות לתאילנד — חורף 2027–28';
export const FLIGHTS_SCHEDULE = '30 1 * * 3'; // Wednesdays 01:30 — a different day from the lumber hunt
/** The travel season is over by then; the tracker expires (cron row disabled). */
export const FLIGHTS_ENDS_AT = Date.UTC(2028, 1, 15);

export const FLIGHTS_BRIEF = `מעקב מחירים של טיסות הלוך-חזור מישראל (TLV) לתאילנד — בנגקוק (BKK), או פוקט (HKT) / שדה תאילנדי אחר אם זה זול או פשוט יותר.
- מתי: חורף 2027–2028 — יציאה בערך בין 1.12.2027 ל-10.2.2028, חזרה עד סוף פברואר 2028, משך 14–21 יום. התאריכים גמישים: חפש את חלונות התאריכים הזולים.
- נוסעים: 2 מבוגרים + 2 ילדים (בני 5 ו-9 היום, כלומר בערך 6 ו-10 בזמן הטיסה — מחיר ילד, לא תינוק).
- טיסה ישירה עדיפה. לכל היותר עצירה אחת פשוטה: כרטיס אחד, בלי החלפת שדה, בלי לינה בדרך. לא מסלולים מסובכים ולא כרטיסים נפרדים.
- המחיר להשוואה: סה"כ לכל המשפחה (4 נוסעים), הלוך-חזור, כולל מזוודה לבטן + טרולי לתא לכל נוסע. אם הכבודה לא כלולה בתעריף — הוסף את המחיר שלה לפי החברה וציין זאת. אם אי אפשר לאשר שהכול כלול — baggageIncluded=false.
- רק חיפוש: לעולם לא להזמין, לא להזין שמות נוסעים, פרטים או תשלום, לא להתחבר. אתר שמראה מחיר רק אחרי שמות — לדלג ולציין.
- טיסות כשנה קדימה עוד לא תמיד פתוחות להזמנה (חברות פותחות בדרך כלל כ-11 חודשים מראש). אם התאריכים עוד לא פתוחים זו לא תקלה: דווח ב-availability מה כבר פתוח ומתי צפוי להיפתח. ב-offers רק מחירים לתאריכי העונה הזו; מחירי ייחוס לתאריכים קרובים יותר — רק בטקסט של availability.
- מציאה = מחיר משפחתי מלא שנמוך בבירור מהמחיר הנמוך שנראה עד עכשיו.`;

export const FLIGHTS_SKILL = `# Skill: family flights TLV → Thailand, winter 2027–28 (price tracking)

Goal each run: the cheapest COMPLETE family total (2 adults + 2 children, round trip, checked bag + cabin trolley
per passenger) per airline/route, across several date windows of the season, plus what is bookable yet.

## Route facts (ALL UNVERIFIED — confirm and correct)
- Direct TLV–BKK: El Al (LY) has flown it; Israir and Arkia have run seasonal direct flights to BKK / HKT at times.
- One simple stop (single ticket): Gulf carriers via their hub (e.g. Etihad via AUH, flydubai/Emirates via DXB),
  Air India via DEL, others — check which actually sell TLV–Thailand on one ticket this season.
- Booking horizon: airlines typically open ~330–360 days ahead, so Dec 2027 dates may open around Dec 2026–Jan 2027.
  Record per airline when its schedule for the season opened.

## Sources (ALL UNVERIFIED seed list — rank them after the first run; save exact working URLs)
1. Google Flights — set 2 adults + 2 children, round trip, bags (1 checked + 1 carry-on) so prices include them;
   the date grid / price graph shows the cheapest windows.
2. Skyscanner, Kayak (has a bag-fee option), Kiwi.com (bags per passenger) — for cross-checking and one-stop options.
3. Airline sites: El Al (elal.com), Israir, Arkia — direct fares; check which fare brand includes a checked bag.
4. Israeli agencies: Gulliver, Issta, Daka90, Lastminute — flights-only searches if they show family totals.
Skip any site that needs passenger names or a login to show a price (note it).

## Method
- Sample date windows across the season, e.g. depart ~10.12, ~20.12, ~1.1, ~15.1, ~1.2 with 14 / 18 / 21 nights;
  keep the cheapest per airline/route and the cheapest windows overall.
- Baggage: confirm the fare includes 23 kg checked + cabin trolley for each passenger; otherwise add the airline's
  bag fees (say so in "note") or mark baggageIncluded=false.
- Prices in other currencies: convert to ILS and state the rate.

## Run log (keep the last ~8 lines)
`;

interface Seed {
  slug: string; name: string; brief: string; skill: string; kind: 'listings' | 'price'; schedule: string;
  endsAt: (now: number) => number;
}

const SEEDS: Seed[] = [
  { slug: LUMBER_SLUG, name: LUMBER_NAME, brief: LUMBER_BRIEF, skill: LUMBER_SKILL, kind: 'listings', schedule: WEEKLY_SCHEDULE, endsAt: (now) => now + SIX_MONTHS_MS },
  { slug: FLIGHTS_SLUG, name: FLIGHTS_NAME, brief: FLIGHTS_BRIEF, skill: FLIGHTS_SKILL, kind: 'price', schedule: FLIGHTS_SCHEDULE, endsAt: () => FLIGHTS_ENDS_AT },
];

export function seedHunts(): void {
  for (const seed of SEEDS) {
    const flag = `hunt_seed:${seed.slug}`;
    if (getMetaFlag(flag) || getHuntBySlug(seed.slug)) continue;
    const now = Date.now();
    const hunt = createHunt({ slug: seed.slug, name: seed.name, brief: seed.brief, skill: seed.skill, kind: seed.kind, intervalDays: 7, endsAt: seed.endsAt(now), now });
    const job = createCronJob({ name: `hunt: ${seed.name}`, schedule: seed.schedule, endpoint: `/hunts/${hunt.id}/run`, method: 'POST', body: '{"trigger":"cron"}', enabled: true, prompt: null });
    updateHunt(hunt.id, { cronJobId: job.id });
    setMetaFlag(flag, String(now));
    console.log(`[hunt] seeded "${hunt.name}" (hunt ${hunt.id}, ${seed.kind}, cron job ${job.id})`);
  }
}
