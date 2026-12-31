import { db } from '@parent-ai/shared';
import { israelDay } from './reelbanana.service.js';
import { addDays, hereNow, lastFetchAt, siteStats, type FilmStats, type HereRow, type Stops } from './reelbanana.hits.js';

// GET /reelbanana/live?days=1|7|30 — the dashboard's /site page (behind Cloudflare Access, like the rest of
// the dashboard). The shape is exactly the `Live` interface at the top of dashboard app/site/site.tsx.

export const LIVE_DAYS = [1, 7, 30] as const;

export interface Live {
  at: number | null;
  fresh: boolean;
  here: HereRow[];
  since: string;
  until: string;
  totals: { open: number; visit: number; play: number; q1: number; q2: number; q3: number; end: number; game: number; secs: number };
  before: { visit: number; play: number };
  days: { day: string; visits: number }[];
  hours: number[];
  sources: { src: string; visits: number; plays: number; ends: number; secs: number }[];
  films: FilmStats[];
  stops: Stops;
  pages: { page: string; open: number }[];
  lands: { name: string; n: number }[];
  devices: { name: string; n: number }[];
  asks: number;
  people: Unique;
  players: Unique;
}

/** Different browsers: today, this week (from Sunday), this calendar month, new today. */
export interface Unique {
  today: number;
  week: number;
  month: number;
  fresh: number;
}

const byN = (a: { n: number; name: string }, b: { n: number; name: string }) => b.n - a.n || a.name.localeCompare(b.name);

function marksSum(since: string, until: string, kind: string): { name: string; n: number }[] {
  return db
    .prepare(`SELECT name, SUM(n) AS n FROM reelbanana_marks WHERE day >= ? AND day <= ? AND kind = ? GROUP BY name`)
    .all(since, until, kind) as { name: string; n: number }[];
}

/** Children's questions and reports whose time (UTC on the site) falls on an Israel day in the period. */
function asksIn(since: string, until: string): number {
  const rows = db
    .prepare(`SELECT at FROM reelbanana_asks WHERE status = 'ok' AND at >= ? AND at < ?`)
    .all(`${addDays(since, -1)} 00:00:00`, `${addDays(until, 2)} 00:00:00`) as { at: string }[];
  return rows.filter((r) => {
    const d = israelDay(Date.parse(r.at.replace(' ', 'T') + 'Z'));
    return d >= since && d <= until;
  }).length;
}

/** Sunday of the (Israel) week that holds `day`. */
export function weekStart(day: string): string {
  const [y, m, d] = day.split('-').map(Number);
  return addDays(day, -new Date(Date.UTC(y, m - 1, d)).getUTCDay());
}

/** Unique browsers of one kind, read from the stored marks with their own ranges (not the page's days choice). */
export function uniqueCounts(kind: 'people' | 'players', today: string): Unique {
  const one = (name: string, since: string) =>
    (db.prepare(`SELECT COALESCE(SUM(n), 0) AS n FROM reelbanana_marks WHERE kind = ? AND name = ? AND day >= ? AND day <= ?`).get(kind, name, since, today) as { n: number }).n;
  return {
    today: one('day', today),
    week: one('week', weekStart(today)),
    month: one('month', `${today.slice(0, 8)}01`),
    fresh: one('new', today),
  };
}

export function liveStats(days: number, fresh: boolean, nowMs = Date.now()): Live {
  const until = israelDay(nowMs);
  const since = addDays(until, -(days - 1));
  const cur = siteStats(since, until);
  const prev = siteStats(addDays(since, -days), addDays(since, -1));

  const secsBySrc = new Map(marksSum(since, until, 'secs').map((m) => [m.name, m.n]));
  const playsBySrc = new Map(marksSum(since, until, 'play').map((m) => [m.name, m.n]));
  const endsBySrc = new Map(marksSum(since, until, 'end').map((m) => [m.name, m.n]));
  const visitsBySrc = new Map(cur.visitsBySource.map((s) => [s.src, s.visits]));
  const names = new Set([...visitsBySrc.keys(), ...playsBySrc.keys(), ...endsBySrc.keys(), ...secsBySrc.keys()]);
  const sources = [...names]
    .map((src) => ({ src, visits: visitsBySrc.get(src) ?? 0, plays: playsBySrc.get(src) ?? 0, ends: endsBySrc.get(src) ?? 0, secs: secsBySrc.get(src) ?? 0 }))
    .sort((a, b) => b.visits - a.visits || b.plays - a.plays || a.src.localeCompare(b.src));

  const hours = new Array<number>(24).fill(0);
  for (const m of marksSum(until, until, 'hour')) hours[Number(m.name)] = m.n;

  return {
    at: lastFetchAt(),
    fresh,
    here: hereNow(nowMs),
    since,
    until,
    totals: { ...cur.totals, secs: [...secsBySrc.values()].reduce((a, n) => a + n, 0) },
    before: { visit: prev.totals.visit, play: prev.totals.play },
    days: cur.visitsByDay,
    hours,
    sources,
    films: cur.films,
    stops: cur.stops,
    pages: cur.opensByPage,
    lands: marksSum(since, until, 'land').sort(byN),
    devices: marksSum(since, until, 'device').sort(byN),
    asks: asksIn(since, until),
    people: uniqueCounts('people', until),
    players: uniqueCounts('players', until),
  };
}
