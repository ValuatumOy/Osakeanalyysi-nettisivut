import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

// A fresh order for a company Wisdom does not have yet: the checkout takes the
// ISIN from the server-side search (never from the browser), records it on the
// session, and with NEW_COMPANY_MANUAL_CAPTURE charges only on delivery.
const require = createRequire(import.meta.url);
const { createFreshReportCheckout, isCompletedCheckout, CheckoutError } = require('../../server/checkout.js');
const { toBrowserCompany } = require('../../server/company-search-upstream.js');

function fakeStripe() {
  const created = [];
  return {
    created,
    products: { retrieve: async () => { throw new Error('none'); }, list: async () => ({ data: [] }) },
    prices: { retrieve: async () => { throw new Error('none'); } },
    checkout: { sessions: { create: async (params) => { created.push(params); return { id: 'cs_test', url: 'https://checkout.example/cs_test' }; } } },
  };
}

// The API: /api/search-companies returns `rows` without ISINs, and
// /api/company-order answers for a picked company (by default: ready, as listed).
function upstreamReturns(rows, t, order) {
  const originalFetch = global.fetch;
  const listed = rows.map(({ isin, ...row }) => row);
  global.fetch = async (url) => ({
    ok: true, status: 200,
    async json() {
      return String(url).includes('/api/company-order') ? (order || { status: 'ready', company: rows[0] }) : { results: listed };
    },
  });
  t.after(() => { global.fetch = originalFetch; });
}

function withEnv(t, values) {
  const saved = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  Object.assign(process.env, values);
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

const TOYOTA = {
  companyName: 'Toyota Motor Corp.', ticker: '7203.T', exchange: 'Tokyo Stock Exchange',
  isin: 'JP3633400001', newCompany: true, orderable: true,
};

test('a new company is ordered with the ISIN the search gave, and is charged at checkout by default', async (t) => {
  upstreamReturns([TOYOTA], t);
  const stripe = fakeStripe();
  // The browser cannot slip in its own ISIN: only the search's counts.
  await createFreshReportCheckout(stripe, { company: 'Toyota', ticker: '7203.t', isin: 'XX0000000000' });
  const session = stripe.created[0];
  assert.equal(session.metadata.ticker, '7203.T');
  assert.equal(session.metadata.newCompany, 'true');
  assert.equal(session.metadata.isin, 'JP3633400001');
  assert.equal(session.metadata.exchange, 'Tokyo Stock Exchange');
  assert.equal(session.metadata.captureOnDelivery, undefined);
  assert.equal(session.payment_intent_data, undefined);
  assert.equal(session.invoice_creation.enabled, true);
});

test('with NEW_COMPANY_MANUAL_CAPTURE a new company is charged on delivery, without an invoice', async (t) => {
  withEnv(t, { NEW_COMPANY_MANUAL_CAPTURE: 'true' });
  upstreamReturns([TOYOTA], t);
  const stripe = fakeStripe();
  await createFreshReportCheckout(stripe, { company: 'Toyota', ticker: '7203.T' });
  const session = stripe.created[0];
  assert.deepEqual(session.payment_intent_data, { capture_method: 'manual' });
  assert.equal(session.metadata.captureOnDelivery, 'true');
  // Stripe refuses invoice_creation together with manual capture.
  assert.equal(session.invoice_creation, undefined);
  assert.equal(session.automatic_tax.enabled, true);
});

test('manual capture never applies to a company Wisdom has', async (t) => {
  withEnv(t, { NEW_COMPANY_MANUAL_CAPTURE: 'true' });
  upstreamReturns([{ companyName: 'Nokia Oyj', ticker: 'NOKIA.HE', orderable: true }], t);
  const stripe = fakeStripe();
  await createFreshReportCheckout(stripe, { company: 'Nokia', ticker: 'NOKIA.HE' });
  const session = stripe.created[0];
  assert.equal(session.payment_intent_data, undefined);
  assert.equal(session.metadata.newCompany, undefined);
  assert.equal(session.metadata.isin, undefined);
  assert.equal(session.invoice_creation.enabled, true);
});

test('a Wisdom company outside the old venues can be ordered once the API marks it orderable', async (t) => {
  upstreamReturns([{ companyName: 'Barclays PLC', ticker: 'BARC.L', orderable: true }], t);
  const stripe = fakeStripe();
  await createFreshReportCheckout(stripe, { company: 'Barclays', ticker: 'BARC.L' });
  assert.equal(stripe.created[0].metadata.ticker, 'BARC.L');
});

test('without the API\'s word a listing outside the venues is still refused', async (t) => {
  upstreamReturns([{ companyName: 'Barclays PLC', ticker: 'BARC.L' }], t);
  const stripe = fakeStripe();
  await assert.rejects(() => createFreshReportCheckout(stripe, { company: 'Barclays', ticker: 'BARC.L' }), CheckoutError);
  assert.equal(stripe.created.length, 0);
});

test('a session charged on delivery counts as completed once the card is authorized', () => {
  const base = { status: 'complete', payment_status: 'unpaid', amount_total: 5000 };
  assert.equal(isCompletedCheckout({ ...base, metadata: { captureOnDelivery: 'true' } }), true);
  assert.equal(isCompletedCheckout({ ...base, metadata: {} }), false);
  assert.equal(isCompletedCheckout({ ...base, status: 'open', metadata: { captureOnDelivery: 'true' } }), false);
});

test('the browser sees neither the ISIN nor whether Wisdom has the company', () => {
  assert.deepEqual(toBrowserCompany({ ...TOYOTA, industry: 'Auto' }), {
    companyName: 'Toyota Motor Corp.', ticker: '7203.T', exchange: 'Tokyo Stock Exchange', industry: 'Auto',
  });
});

test('no confirmed ISIN, no sale', async (t) => {
  upstreamReturns([TOYOTA], t, { status: 'unavailable' });
  const stripe = fakeStripe();
  await assert.rejects(
    () => createFreshReportCheckout(stripe, { company: 'Toyota', ticker: '7203.T' }),
    (err) => err instanceof CheckoutError && err.status === 400 && /cannot offer a report on this company/.test(err.message),
  );
  assert.equal(stripe.created.length, 0);
});

test('a company Wisdom has under the ISIN is ordered as Wisdom\'s, not created', async (t) => {
  upstreamReturns([TOYOTA], t, { status: 'ready', company: { companyName: 'Toyota Motor', ticker: 'TM', orderable: true } });
  const stripe = fakeStripe();
  await createFreshReportCheckout(stripe, { company: 'Toyota', ticker: '7203.T' });
  assert.equal(stripe.created[0].metadata.ticker, 'TM');
  assert.equal(stripe.created[0].metadata.newCompany, undefined);
  assert.equal(stripe.created[0].metadata.isin, undefined);
});
