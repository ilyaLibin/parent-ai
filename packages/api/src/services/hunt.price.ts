import type { HuntPrice, HuntPriceInput } from '@parent-ai/shared';

// Pure: price tracking for 'price' hunts (e.g. flights). Offers come from a model that read
// web pages, so they are validated here; only "complete" offers (everything the brief requires
// included, e.g. baggage for every passenger) in ILS take part in the comparisons.

export interface PriceOfferReport extends HuntPriceInput {
  priceText: string | null;
  deal: boolean;
  dealReason: string | null;
}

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

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** "LY" + "TLV-BKK" → "LY:TLV-BKK"; the stable identity of an option across runs. */
export function optionKey(airline: string | null, route: string | null): string {
  const a = (airline ?? '?').toUpperCase().replace(/[^A-Z0-9+]/g, '') || '?';
  const r = (route ?? '?').toUpperCase().replace(/[^A-Z-]/g, '') || '?';
  return `${a}:${r}`;
}

export function parseOffers(raw: unknown): PriceOfferReport[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, 40).flatMap((x) => {
    const o = (x ?? {}) as Record<string, unknown>;
    const total = Number(o.totalIls);
    if (!Number.isFinite(total) || total <= 0 || total > 10_000_000) return [];
    const airline = clip(o.airline, 40);
    const route = clip(o.route, 40);
    const stops = Number(o.stops);
    const depart = typeof o.departDate === 'string' && DATE_RE.test(o.departDate) ? o.departDate : null;
    const ret = typeof o.returnDate === 'string' && DATE_RE.test(o.returnDate) ? o.returnDate : null;
    return [{
      optionKey: optionKey(airline, route),
      label: clip(o.label, 120),
      airline, route,
      stops: Number.isInteger(stops) && stops >= 0 && stops < 5 ? stops : null,
      departDate: depart, returnDate: ret,
      total: Math.round(total),
      currency: 'ILS',
      complete: o.baggageIncluded === true,
      url: httpUrl(o.url),
      source: clip(o.source, 60),
      note: clip(o.note, 300),
      priceText: clip(o.priceText, 80),
      deal: o.deal === true,
      dealReason: clip(o.dealReason, 200),
    }];
  });
}

export type Trend = 'first' | 'down' | 'up' | 'same';

export interface Comparison { trend: Trend; previous: number | null; delta: number | null; pct: number | null }

/** Within 2% counts as "same". */
export function compare(current: number, previous: number | null): Comparison {
  if (previous === null) return { trend: 'first', previous: null, delta: null, pct: null };
  const delta = current - previous;
  const pct = previous ? (delta / previous) * 100 : 0;
  const trend: Trend = Math.abs(pct) < 2 ? 'same' : delta < 0 ? 'down' : 'up';
  return { trend, previous, delta, pct };
}

type Priced = Pick<HuntPrice, 'runId' | 'optionKey' | 'total' | 'complete' | 'currency'>;

const comparable = <T extends Pick<HuntPrice, 'complete' | 'currency'>>(p: T) => p.complete && p.currency === 'ILS';

function cheapest<T extends { total: number }>(xs: T[]): T | null {
  return xs.reduce<T | null>((best, x) => (!best || x.total < best.total ? x : best), null);
}

/** The best of the newest earlier run that had a comparable price (history: earlier runs only). */
function previousRunBest(history: Priced[]): number | null {
  const ok = history.filter(comparable);
  if (!ok.length) return null;
  const lastRun = Math.max(...ok.map((p) => p.runId));
  return cheapest(ok.filter((p) => p.runId === lastRun))!.total;
}

export interface OptionLine {
  offer: PriceOfferReport;
  vsLastWeek: Comparison;
  low: number | null;
}

export interface PriceSummary {
  best: PriceOfferReport | null;
  vsLastWeek: Comparison | null;
  vsLow: Comparison | null;
  /** The lowest comparable total before this run. */
  previousLow: number | null;
  /** The cheapest offer per option this run, cheapest first. */
  options: OptionLine[];
  incomplete: PriceOfferReport[];
  deal: { offer: PriceOfferReport; reason: string } | null;
}

/** A deal must be clearly below the running low (5%+). The first run sets the baseline: no deals. */
export const DEAL_BELOW_LOW = 0.95;

export function summarizePrices(offers: PriceOfferReport[], history: Priced[]): PriceSummary {
  const ok = offers.filter(comparable);
  const best = cheapest(ok);
  const hist = history.filter(comparable);
  const previousLow = cheapest(hist)?.total ?? null;
  const prevBest = previousRunBest(history);

  const byKey = new Map<string, PriceOfferReport>();
  for (const o of ok) if (!byKey.has(o.optionKey) || o.total < byKey.get(o.optionKey)!.total) byKey.set(o.optionKey, o);
  const options = [...byKey.values()].sort((a, b) => a.total - b.total).map((o) => {
    const same = hist.filter((h) => h.optionKey === o.optionKey);
    return { offer: o, vsLastWeek: compare(o.total, previousRunBest(same)), low: cheapest(same)?.total ?? null };
  });

  let deal: PriceSummary['deal'] = null;
  if (best && previousLow !== null && best.total <= previousLow * DEAL_BELOW_LOW) {
    const pct = Math.round((1 - best.total / previousLow) * 100);
    deal = { offer: best, reason: `${pct}% מתחת למחיר הנמוך שנראה עד היום` };
  } else if (best && previousLow !== null && best.deal && best.total <= previousLow) {
    deal = { offer: best, reason: best.dealReason ?? 'הסוכן סימן כמציאה, ומתחת לנמוך שנראה עד היום' };
  }

  return {
    best,
    vsLastWeek: best ? compare(best.total, prevBest) : null,
    vsLow: best ? compare(best.total, previousLow) : null,
    previousLow,
    options,
    incomplete: offers.filter((o) => !comparable(o)),
    deal,
  };
}
