import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

// The shop's picker beyond Wisdom: Wisdom's own rows first, then companies the
// collector's company-lookup Lambda finds; the ISIN only for a picked company.
const require = createRequire(import.meta.url);
process.env.WISDOM_API_TOKEN = 'test-token';
const SEARCH_ID = require.resolve('../../server/search.js');
const GLOBAL_ID = require.resolve('../../server/global-search.js');

// wisdom: rows for the free-text query; wisdomBy: { 'ticker=X' | 'code=X': rows }.
function load(t, { query = '', wisdom = [], wisdomBy = {}, companies = [], isin, enabled = 'true' } = {}) {
  const saved = { flag: process.env.GLOBAL_SEARCH_ENABLED, fn: process.env.COMPANY_LOOKUP_FUNCTION, fetch: global.fetch };
  process.env.GLOBAL_SEARCH_ENABLED = enabled;
  process.env.COMPANY_LOOKUP_FUNCTION = 'company-lookup';
  global.fetch = async (url) => {
    const [[param, value]] = [...new URL(url).searchParams];
    const body = wisdomBy[`${param}=${value}`] ?? (value === query ? wisdom : []);
    if (body instanceof Error) throw body;
    return { ok: true, status: 200, async json() { return body; } };
  };
  t.after(() => {
    global.fetch = saved.fetch;
    for (const [key, value] of [['GLOBAL_SEARCH_ENABLED', saved.flag], ['COMPANY_LOOKUP_FUNCTION', saved.fn]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    delete require.cache[SEARCH_ID];
    delete require.cache[GLOBAL_ID];
  });
  delete require.cache[SEARCH_ID];
  delete require.cache[GLOBAL_ID];
  const calls = [];
  const lookup = require(GLOBAL_ID);
  lookup.invoke = async (payload) => {
    calls.push(payload);
    const answer = payload.op === 'search' ? { companies } : isin;
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { search: require(SEARCH_ID), calls };
}

const NESTLE = { companyName: 'Nestlé S.A.', ticker: 'NESN.SW', industry: 'Packaged Foods', exchange: 'Swiss', country: 'CH' };
const INDIA = { companyName: 'Nestlé India Limited', ticker: 'NESTLEIND.NS', industry: 'Packaged Foods', exchange: 'NSE', country: 'IN' };
const shop = { global: true };

test('Wisdom comes first, then companies it lacks; every row is orderable', async (t) => {
  const { search } = load(t, {
    query: 'nestle',
    wisdom: [{ companyName: 'Nestle SA', ticker: 'NESN.SW' }, { companyName: 'Barclays', ticker: 'BARC.L' }],
    companies: [NESTLE, INDIA],
  });
  const rows = await search.searchCompanies('nestle', shop);
  assert.deepEqual(rows.map(r => [r.ticker, Boolean(r.newCompany), r.orderable]), [
    ['NESN.SW', false, true], ['BARC.L', false, true], ['NESTLEIND.NS', true, true],
  ]);
});

test('a company Wisdom lists under another name or line is not offered as new', async (t) => {
  const byTicker = load(t, {
    companies: [{ companyName: 'Neste Oyj', ticker: 'NESTE.HE' }],
    wisdomBy: { 'ticker=NESTE.HE': [{ companyName: 'Neste Corporation', ticker: 'NESTE.HE' }, { companyName: 'Prefix', ticker: 'NESTE.HEX' }] },
  });
  assert.deepEqual(await byTicker.search.searchCompanies('neste oyj', shop),
    [{ companyName: 'Neste Corporation', ticker: 'NESTE.HE', industry: undefined, orderable: true }]);

  const byName = load(t, {
    query: 'asml', wisdom: [{ companyName: 'ASML Holding NV', ticker: 'ASML' }],
    companies: [{ companyName: 'ASML Holding N.V.', ticker: 'ASML.AS' }],
  });
  assert.deepEqual((await byName.search.searchCompanies('asml', shop)).map(r => r.ticker), ['ASML']);
});

test('a candidate whose Wisdom check fails is left out, and a lookup outage leaves the Wisdom rows', async (t) => {
  const failing = load(t, { companies: [NESTLE], wisdomBy: { 'ticker=NESN.SW': new Error('boom') } });
  assert.deepEqual(await failing.search.searchCompanies('nestle', shop), []);

  const down = load(t, { query: 'nokia', wisdom: [{ companyName: 'Nokia', ticker: 'NOKIA.HE' }], companies: new Error('down') });
  assert.deepEqual((await down.search.searchCompanies('nokia', shop)).map(r => r.ticker), ['NOKIA.HE']);
});

test('a failed lookup marks the answer partial and is not cached; a later search asks again', async (t) => {
  const { search, calls } = load(t, { query: 'techtronic', companies: new Error('Request aborted') });
  assert.deepEqual(await search.searchCompaniesWithStatus('techtronic', shop), { results: [], complete: false });
  const lookup = require(GLOBAL_ID);
  lookup.clearCache();
  lookup.invoke = async (payload) => { calls.push(payload); return { companies: [{ companyName: 'Techtronic Industries Company Limited', ticker: '0669.HK' }] }; };
  const again = await search.searchCompaniesWithStatus('techtronic', shop);
  assert.equal(again.complete, true);
  assert.deepEqual(again.results.map(r => r.ticker), ['0669.HK']);
  assert.equal(calls.filter(c => c.op === 'search').length, 2);
});

test('one or two letters search Wisdom only; the lookup starts from the third', async (t) => {
  const { search, calls } = load(t, { query: 'te', wisdom: [{ companyName: 'Telia', ticker: 'TELIA.ST' }], companies: [NESTLE] });
  assert.deepEqual((await search.searchCompanies('te', shop)).map(r => r.ticker), ['TELIA.ST']);
  assert.deepEqual(calls, []);
  await search.searchCompanies('tec', shop);
  assert.deepEqual(calls.map(c => c.q), ['tec']);
});

test('past the daily cap, without the flag and in the members area only Wisdom is offered', async (t) => {
  const { search, calls } = load(t, { companies: [NESTLE] });
  assert.deepEqual(await search.searchCompanies('nestle', { global: true, allowNew: false }), []);
  assert.deepEqual(await search.searchCompanies('nestle'), []);
  const off = load(t, { companies: [NESTLE], enabled: 'false' });
  assert.deepEqual(await off.search.searchCompanies('nestle', shop), []);
  assert.equal(calls.length + off.calls.length, 0);
});

test('a picked new company is ready once its ISIN is known', async (t) => {
  const { search, calls } = load(t, { companies: [NESTLE], isin: { status: 'found', isin: 'CH0038863350' } });
  const { status, company } = await search.resolveCompany('nesn.sw', 'Nestlé S.A.');
  assert.equal(status, 'ready');
  assert.deepEqual([company.ticker, company.isin, company.newCompany], ['NESN.SW', 'CH0038863350', true]);
  assert.deepEqual(calls.at(-1), { op: 'isin', ticker: 'NESN.SW', companyName: 'Nestlé S.A.' });
});

test('a picked company Wisdom has under the ISIN comes back as Wisdom\'s', async (t) => {
  const { search } = load(t, {
    companies: [NESTLE], isin: { status: 'found', isin: 'CH0038863350' },
    wisdomBy: { 'code=CH0038863350': [{ companyName: 'Nestle', ticker: 'NSRGY', companyCode: 'CH0038863350' }] },
  });
  const { company } = await search.resolveCompany('NESN.SW', 'Nestlé S.A.');
  assert.deepEqual([company.ticker, company.newCompany, company.isin], ['NSRGY', undefined, undefined]);
});

test('pending, unconfirmed and unlisted picks are told apart; an outage or a malformed ISIN throws', async (t) => {
  const pick = (isin) => load(t, { companies: [NESTLE], isin }).search.resolveCompany('NESN.SW', '');
  assert.deepEqual(await pick({ status: 'pending' }), { status: 'pending' });
  assert.deepEqual(await pick({ status: 'not_found' }), { status: 'unavailable' });
  await assert.rejects(pick(new Error('OpenFIGI 429')));
  await assert.rejects(pick({ status: 'found', isin: 'nonsense' }), /malformed/);
  assert.deepEqual(await load(t).search.resolveCompany('NOPE.SW', ''), { status: 'unknown' });
});

test('a company Wisdom has needs no ISIN lookup', async (t) => {
  const { search, calls } = load(t, { query: 'NOKIA.HE', wisdom: [{ companyName: 'Nokia', ticker: 'NOKIA.HE' }] });
  assert.equal((await search.resolveCompany('NOKIA.HE', 'Nokia')).status, 'ready');
  assert.equal(calls.some(c => c.op === 'isin'), false);
});
