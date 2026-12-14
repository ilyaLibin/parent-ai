import type { Hunt, HuntFeedback, HuntListing, ListingVerdict } from '@parent-ai/shared';

// Pure: the prompt a hunt run gives Claude Code (browser runner), and the parsing of the
// JSON report its final message must end with. The report comes from a model that read
// arbitrary web pages, so everything in it is validated, capped and treated as plain text.

export const HUNT_MAX_TURNS = 150;
export const HUNT_TIMEOUT_MIN = 45;
export const SKILL_MAX_CHARS = 12_000;
export const OWNER_NOTES_HEADING = '## Owner notes (not merged yet)';

export const SITE_STATUSES = ['ok', 'no_results', 'login_required', 'blocked', 'error'] as const;
export type SiteStatus = (typeof SITE_STATUSES)[number];

export interface HuntSiteReport { name: string; url: string | null; status: SiteStatus; listingsSeen: number | null; note: string | null }
export interface HuntListingReport {
  url: string; site: string | null; title: string | null; price: string | null; location: string | null;
  verdict: ListingVerdict; reason: string | null;
  /** Facts the brief asks for (e.g. turnover, what's included, broker), Hebrew, short. */
  details: string | null;
}

export interface HuntReport {
  summary: string;
  sites: HuntSiteReport[];
  listings: HuntListingReport[];
  learned: string[];
  feedbackApplied: number[];
  /** The full new skill, only when it changed. */
  skill: string | null;
}

const REPORT_SHAPE = `{
  "summary": "one line, Hebrew",
  "sites": [{ "name": "site name", "url": "https://… (the search URL you used)", "status": "ok | no_results | login_required | blocked | error", "listingsSeen": 12, "note": "Hebrew, short" }],
  "listings": [{ "url": "https://… (the listing itself)", "site": "site name", "title": "…", "price": "asking price as written, or null", "location": "city / area", "verdict": "match | maybe | rejected", "reason": "Hebrew, short — why it fits or why rejected", "details": "Hebrew, short — the facts the brief asks you to report, or null" }],
  "learned": ["Hebrew, one line per skill change: what you added/dropped/changed and why"],
  "feedbackApplied": [12],
  "skillChanged": true,
  "skill": "the FULL new skill markdown — only when skillChanged is true, otherwise null"
}`;

function fmtDate(ms: number): string {
  return new Date(ms).toLocaleDateString('he-IL', { timeZone: 'Asia/Jerusalem' });
}

export function buildHuntPrompt(p: {
  hunt: Hunt;
  runNumber: number;
  skill: { version: number; content: string };
  feedback: HuntFeedback[];
  known: HuntListing[];
  now?: number;
}): string {
  const now = p.now ?? Date.now();
  const feedback = p.feedback.length
    ? p.feedback.map((f) => `- [#${f.id}] ${f.text}`).join('\n')
    : '(none)';
  const known = p.known.length
    ? p.known.map((l) => `- ${l.url} — ${l.verdict}${l.title ? ` — ${l.title}` : ''}${l.price ? ` — ${l.price}` : ''}`).join('\n')
    : '(none yet)';
  return `# Scheduled search: ${p.hunt.name} — run #${p.runNumber}, ${fmtDate(now)}

This is an unattended weekly search. Nobody is watching; the owner reads a digest in Telegram later.
These instructions override the "Finishing", "Talking to the owner" and "about 3 sites" rules of your CLAUDE.md:
check every site the skill ranks as useful, even when the first ones have nothing.

## What we are looking for
${p.hunt.brief}

## Your skill file (version ${p.skill.version}) — your memory from earlier runs; follow it
<skill>
${p.skill.content}
</skill>

## Owner instructions to apply this run
${feedback}
Apply each one to the skill (add the site, change the filter, …) and search accordingly; merge
them into the right sections and remove the "${OWNER_NOTES_HEADING}" section if the skill has one.
List the ids you applied in "feedbackApplied".

## Listings already known (don't open them again and don't report them again, unless one now looks different, e.g. price dropped or sold)
${known}

## How to work
- Follow the skill: start with its best sources and its saved search URLs, queries and filters.
  Use Google for the searches the skill lists, or to discover a new source when coverage is thin or the owner asked.
- Budget: about ${HUNT_MAX_TURNS} steps and ${HUNT_TIMEOUT_MIN} minutes. Read a results page in one go (one snapshot,
  or one browser_evaluate script that returns title/price/location/link for every result). About 4–7 sites.
- A login wall or CAPTCHA: don't log in, don't use bin/need-login, bin/ask or bin/notify — mark the
  site "login_required" or "blocked", note it, and move on.
- Never contact sellers, never submit forms, never pay.
- Judge each new listing strictly against the brief and its match / maybe / reject rules: "match" (fits
  and looks available — worth contacting the seller), "maybe" (could fit, something unclear), "rejected"
  (with a short reason taken from the brief's reject rules, or: sold, a wanted-ad, too far…). Report the
  listing's own URL, not the search page, and put the facts the brief asks for in "details".
- Update the skill — it is what you will know next week. Keep what worked (exact search URLs with
  filters, categories, sort order), drop or demote what didn't (say why and when), add rejection rules
  you learned. Markdown, under ~6000 characters. No personal details of the owner.

## Final message — read by a program
Even if you were told you ran out of steps, your final message must end with exactly one fenced
\`\`\`json block (nothing after it) in this shape:
${REPORT_SHAPE}`;
}

// --- parsing ---

function clip(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null;
  const s = v.replace(/\s+/g, ' ').trim();
  if (!s) return null;
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function httpUrl(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  try {
    const u = new URL(v.trim());
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : null;
  } catch {
    return null;
  }
}

function extractJson(text: string): unknown {
  const blocks = [...text.matchAll(/```(?:json)?\s*\n([\s\S]*?)\n?```/g)];
  const candidates = blocks.reverse().map((m) => m[1]);
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first >= 0 && last > first) candidates.push(text.slice(first, last + 1));
  for (const c of candidates) {
    try {
      const v = JSON.parse(c);
      if (v && typeof v === 'object' && !Array.isArray(v)) return v;
    } catch {
      // try the next one
    }
  }
  throw new Error('no JSON report in the final message');
}

const VERDICTS: ListingVerdict[] = ['match', 'maybe', 'rejected'];

export function parseHuntReport(text: string): HuntReport {
  const raw = extractJson(text) as Record<string, unknown>;
  const sites: HuntSiteReport[] = (Array.isArray(raw.sites) ? raw.sites : []).slice(0, 30).flatMap((s) => {
    const o = (s ?? {}) as Record<string, unknown>;
    const name = clip(o.name, 80);
    if (!name) return [];
    const status = SITE_STATUSES.includes(o.status as SiteStatus) ? (o.status as SiteStatus) : 'error';
    const seen = Number(o.listingsSeen);
    return [{ name, url: httpUrl(o.url), status, listingsSeen: Number.isFinite(seen) && seen >= 0 ? Math.round(seen) : null, note: clip(o.note, 300) }];
  });
  const seenUrls = new Set<string>();
  const listings: HuntListingReport[] = (Array.isArray(raw.listings) ? raw.listings : []).slice(0, 80).flatMap((l) => {
    const o = (l ?? {}) as Record<string, unknown>;
    const url = httpUrl(o.url);
    if (!url || seenUrls.has(url)) return [];
    seenUrls.add(url);
    const verdict = VERDICTS.includes(o.verdict as ListingVerdict) ? (o.verdict as ListingVerdict) : 'maybe';
    return [{ url, site: clip(o.site, 60), title: clip(o.title, 160), price: clip(o.price, 60), location: clip(o.location, 80), verdict, reason: clip(o.reason, 300), details: clip(o.details, 500) }];
  });
  const learned = (Array.isArray(raw.learned) ? raw.learned : []).slice(0, 15).flatMap((x) => clip(x, 300) ?? []);
  const feedbackApplied = (Array.isArray(raw.feedbackApplied) ? raw.feedbackApplied : [])
    .map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 50);
  let skill: string | null = null;
  if (raw.skillChanged === true && typeof raw.skill === 'string' && raw.skill.trim().length >= 50) {
    skill = raw.skill.trim().slice(0, SKILL_MAX_CHARS);
  }
  return { summary: clip(raw.summary, 400) ?? '', sites, listings, learned, feedbackApplied, skill };
}

/** The skill with the owner's not-yet-merged notes in their own section at the end. */
export function withOwnerNotes(skill: string, notes: HuntFeedback[]): string {
  const idx = skill.indexOf(OWNER_NOTES_HEADING);
  const base = (idx >= 0 ? skill.slice(0, idx) : skill).trimEnd();
  const existing = idx >= 0 ? skill.slice(idx + OWNER_NOTES_HEADING.length).split('\n').map((l) => l.trim()).filter(Boolean) : [];
  const lines = [...existing];
  for (const n of notes) {
    const line = `- [#${n.id}] ${n.text.replace(/\s+/g, ' ').trim()}`;
    if (!lines.includes(line)) lines.push(line);
  }
  if (!lines.length) return `${base}\n`;
  return `${base}\n\n${OWNER_NOTES_HEADING}\n${lines.join('\n')}\n`;
}
