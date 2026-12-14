import { createCronJob, createHunt, getHuntBySlug, getMetaFlag, setMetaFlag, updateHunt } from '@parent-ai/shared';

// The first hunt: a wooden storage shed, weekly for ~6 months. Seeded once on api startup
// (tracked in _meta, so deleting it from the DB does not bring it back). Its schedule is a
// normal legacy cron_jobs row, so it can be paused or moved in the dashboard.

export const SHED_SLUG = 'wooden-shed';
const SIX_MONTHS_MS = 182 * 24 * 3600_000;
export const SHED_SCHEDULE = '0 6 * * 0'; // Sundays 06:00 (the cron container runs in Asia/Jerusalem)

export const SHED_BRIEF = `מחסן עץ לגינה (מחסן אחסון / כלי גינה) למכירה — יד שנייה או חדש.
- עדיפות לצפון: חיפה והקריות, נשר, טבעון, יקנעם, עמק יזרעאל, עכו, כרמיאל, נהריה, הגליל. מרכז הארץ — רק אם המחיר טוב במיוחד ("maybe"). דרום — לא.
- עץ בלבד: לא פלסטיק, לא מתכת/פח, לא כתר, לא PVC. לא בית עץ למגורים, צימר, פרגולה או בית ילדים.
- גודל ותקציב עדיין לא נקבעו — דווח גודל (מידות) ומחיר של כל מודעה. הבעלים יוסיף גבולות בתגובה לסיכום.
- "match" = מחסן עץ אמיתי למכירה, במחיר ובמיקום סבירים, שנראה זמין עכשיו.`;

export const SHED_SKILL = `# Skill: finding a wooden storage shed (מחסן עץ) for sale

## Search terms
- Use: "מחסן עץ", "מחסן עץ יד 2", "מחסן גינה עץ", "מחסן עץ למכירה", "בית כלים מעץ"
- Skip results with: כתר, פלסטיק, פח, מתכת, PVC, צימר, "בית עץ למגורים", "מחפש"/"דרוש" (wanted ads)

## Sites (unverified seed list — rank them after the first run, keep the exact search URLs that work)
1. Yad2 (yad2.co.il) — יד שנייה → לבית ולגן; search "מחסן עץ"; area: north / Haifa. Strong bot protection: on a CAPTCHA mark "blocked".
2. Facebook Marketplace — search "מחסן עץ", location Haifa, radius ~60 km. Needs a Facebook login in the agent's Chrome; if logged out mark "login_required" (the owner can log in via /browser).
3. Facebook second-hand groups of the north (Haifa/Krayot/Galilee) — only when logged in.
4. Homeless (homeless.co.il) — second-hand section.
5. Agora (agora.co.il) — giveaways and cheap items.
6. New sheds: a Google search such as "מחסן עץ צפון מחיר" for makers/sellers in the north — for new options and a price reference; once a month is enough unless the owner asks.

## Judging
- Not wood, wanted ad, sold/removed → rejected.
- Makers that build to order: "maybe" with a starting price and the area they serve.
- Far from the north: "maybe" only when clearly cheap; otherwise rejected.

## Run log (keep the last ~8 lines)
`;

export function seedHunts(): void {
  const flag = `hunt_seed:${SHED_SLUG}`;
  if (getMetaFlag(flag) || getHuntBySlug(SHED_SLUG)) return;
  const now = Date.now();
  const hunt = createHunt({ slug: SHED_SLUG, name: 'מחסן עץ', brief: SHED_BRIEF, skill: SHED_SKILL, intervalDays: 7, endsAt: now + SIX_MONTHS_MS, now });
  const job = createCronJob({ name: 'hunt: מחסן עץ', schedule: SHED_SCHEDULE, endpoint: `/hunts/${hunt.id}/run`, method: 'POST', body: '{"trigger":"cron"}', enabled: true, prompt: null });
  updateHunt(hunt.id, { cronJobId: job.id });
  setMetaFlag(flag, String(now));
  console.log(`[hunt] seeded "${hunt.name}" (hunt ${hunt.id}, cron job ${job.id})`);
}
