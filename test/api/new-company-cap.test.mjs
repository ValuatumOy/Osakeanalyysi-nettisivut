import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';

// The daily cap on orders for companies Wisdom does not have: the API's search
// stops offering them once NEW_COMPANY_DAILY_CAP were ordered in 24 hours.
const require = createRequire(import.meta.url);
const API_ID = require.resolve('../../server/lambda/api.js');
const ORDERS_STORE_ID = require.resolve('../../server/aws/orders-store.js');

function load(t, orders, env = {}) {
  const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  let scans = 0;
  require.cache[ORDERS_STORE_ID] = {
    id: ORDERS_STORE_ID, filename: ORDERS_STORE_ID, loaded: true,
    exports: { STATUS: {}, async list() { scans += 1; if (orders instanceof Error) throw orders; return orders; } },
  };
  delete require.cache[API_ID];
  t.after(() => {
    delete require.cache[API_ID];
    delete require.cache[ORDERS_STORE_ID];
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  return { api: require(API_ID), scans: () => scans };
}

const NOW = Date.parse('2026-12-14T12:00:00Z');
const at = hoursAgo => new Date(NOW - hoursAgo * 3600 * 1000).toISOString();

test('new companies are offered until the cap is reached within 24 hours', async (t) => {
  const recent = [
    { id: 'a', newCompany: true, createdAt: at(1) },
    { id: 'b', newCompany: true, createdAt: at(30) }, // older than a day
    { id: 'c', createdAt: at(1) }, // a company Wisdom has
  ];
  const { api } = load(t, recent, { NEW_COMPANY_DAILY_CAP: '2' });
  assert.equal(await api.newCompanyOrdersOpen(NOW), true);

  const { api: full } = load(t, [...recent, { id: 'd', newCompany: true, createdAt: at(2) }], { NEW_COMPANY_DAILY_CAP: '2' });
  assert.equal(await full.newCompanyOrdersOpen(NOW), false);
});

test('the count is reused for a minute', async (t) => {
  const { api, scans } = load(t, [], { NEW_COMPANY_DAILY_CAP: '5' });
  await api.newCompanyOrdersOpen(NOW);
  await api.newCompanyOrdersOpen(NOW + 30 * 1000);
  assert.equal(scans(), 1);
  await api.newCompanyOrdersOpen(NOW + 61 * 1000);
  assert.equal(scans(), 2);
});

test('a cap of 0 or a failed count offers no new companies', async (t) => {
  const { api: off } = load(t, [], { NEW_COMPANY_DAILY_CAP: '0' });
  assert.equal(await off.newCompanyOrdersOpen(NOW), false);
  const { api: broken } = load(t, new Error('dynamo down'), { NEW_COMPANY_DAILY_CAP: '5' });
  assert.equal(await broken.newCompanyOrdersOpen(NOW), false);
});
