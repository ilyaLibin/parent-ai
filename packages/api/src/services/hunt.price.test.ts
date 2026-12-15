import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compare, optionKey, parseOffers, summarizePrices } from './hunt.price.js';

const offer = (o: Record<string, unknown>) => ({ airline: 'LY', route: 'TLV-BKK', stops: 0, departDate: '2027-12-20', returnDate: '2028-01-06', totalIls: 24000, baggageIncluded: true, url: 'https://example.com/f', source: 'Google Flights', ...o });

test('parseOffers validates, keys by airline + route, keeps incomplete ones apart', () => {
  const out = parseOffers([offer({}), offer({ totalIls: 'cheap' }), offer({ airline: 'ey', route: 'tlv-auh-bkk', stops: 1, baggageIncluded: false, departDate: '20.12.2027', url: 'javascript:x' })]);
  assert.equal(out.length, 2);
  assert.equal(out[0].optionKey, 'LY:TLV-BKK');
  assert.equal(out[1].optionKey, 'EY:TLV-AUH-BKK');
  assert.equal(out[1].complete, false);
  assert.equal(out[1].departDate, null);
  assert.equal(out[1].url, null);
  assert.equal(optionKey(null, null), '?:?');
});

test('compare: within 2% is the same', () => {
  assert.equal(compare(100, null).trend, 'first');
  assert.equal(compare(101, 100).trend, 'same');
  assert.equal(compare(90, 100).trend, 'down');
  assert.equal(compare(110, 100).trend, 'up');
});

test('summarizePrices: trend vs last run and the low; a deal only clearly below the low', () => {
  const first = summarizePrices(parseOffers([offer({}), offer({ airline: 'EY', route: 'TLV-AUH-BKK', totalIls: 20000, baggageIncluded: false })]), []);
  assert.equal(first.best?.total, 24000); // the incomplete 20,000 is not compared
  assert.equal(first.vsLastWeek?.trend, 'first');
  assert.equal(first.deal, null);
  assert.equal(first.incomplete.length, 1);

  const hist = [
    { runId: 1, optionKey: 'LY:TLV-BKK', total: 24000, complete: true, currency: 'ILS' },
    { runId: 2, optionKey: 'LY:TLV-BKK', total: 26000, complete: true, currency: 'ILS' },
    { runId: 2, optionKey: 'EY:TLV-AUH-BKK', total: 18000, complete: false, currency: 'ILS' },
  ];
  const up = summarizePrices(parseOffers([offer({ totalIls: 25000 })]), hist);
  assert.equal(up.vsLastWeek?.trend, 'down'); // vs run 2's 26,000
  assert.equal(up.previousLow, 24000);
  assert.equal(up.deal, null);
  const deal = summarizePrices(parseOffers([offer({ totalIls: 22000 })]), hist);
  assert.ok(deal.deal?.reason.includes('8%'));
  // the agent's flag alone needs at least the low
  assert.equal(summarizePrices(parseOffers([offer({ totalIls: 24500, deal: true })]), hist).deal, null);
  assert.ok(summarizePrices(parseOffers([offer({ totalIls: 23800, deal: true, dealReason: 'מבצע' })]), hist).deal);
});

test('summarizePrices for daily trackers: vs the run ~a week earlier, a 3% new low is a deal, week stats', () => {
  const DAY = 86400_000;
  const now = 100 * DAY;
  const hist = [
    { runId: 1, optionKey: 'LY:TLV-BKK', total: 30000, complete: true, currency: 'ILS', seenAt: now - 8 * DAY },
    { runId: 2, optionKey: 'LY:TLV-BKK', total: 28000, complete: true, currency: 'ILS', seenAt: now - 7 * DAY },
    { runId: 3, optionKey: 'LY:TLV-BKK', total: 25000, complete: true, currency: 'ILS', seenAt: now - 1 * DAY },
  ];
  const opts = { compareBefore: now - 6.5 * DAY, dealBelowLow: 0.97, weekSince: now - 7 * DAY };
  const s = summarizePrices(parseOffers([offer({ totalIls: 24000 })]), hist, opts);
  assert.equal(s.vsLastWeek?.previous, 28000); // run 2, a week ago — not yesterday's 25,000
  assert.equal(s.options[0].vsLastWeek.previous, 28000);
  assert.ok(s.deal?.reason.includes('4%')); // 24,000 vs the low 25,000
  assert.deepEqual(s.week, { runs: 3, low: 24000 }); // runs 2 and 3 + this one
  // 2% under the low is not "clear"; the weekly default needs 5%
  assert.equal(summarizePrices(parseOffers([offer({ totalIls: 24500 })]), hist, opts).deal, null);
  assert.equal(summarizePrices(parseOffers([offer({ totalIls: 24000 })]), hist).deal, null);
  assert.equal(summarizePrices(parseOffers([offer({})]), hist).week, undefined);
});
