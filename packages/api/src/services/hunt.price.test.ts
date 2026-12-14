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
