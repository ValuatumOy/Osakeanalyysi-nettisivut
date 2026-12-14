import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

// The shop's picker beyond Wisdom: FMP listings grouped by ISIN onto the home
// line, depositary lines and funds left out, and Wisdom's own rows first.
const require = createRequire(import.meta.url);
process.env.WISDOM_API_TOKEN = 'test-token';
const SEARCH_ID = require.resolve('../../server/search.js');
const GLOBAL_ID = require.resolve('../../server/global-search.js');

function load(t, { wisdom = [], wisdomByCode = null, fmp = {}, env = {} } = {}) {
  const keys = ['GLOBAL_SEARCH_ENABLED', 'FMP_API_KEY', ...Object.keys(env)];
  const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  process.env.GLOBAL_SEARCH_ENABLED = 'true';
  process.env.FMP_API_KEY = 'fmp-test';
  Object.assign(process.env, env);
  const originalFetch = global.fetch;
  const calls = [];
  global.fetch = async (url) => {
    const u = new URL(url);
    calls.push(u);
    let body;
    if (u.pathname.startsWith('/rest/company')) body = u.searchParams.has('code') && wisdomByCode ? wisdomByCode : wisdom;
    else {
      const path = u.pathname.split('/').pop();
      const key = path === 'profile' ? `profile:${u.searchParams.get('symbol')}` : `${path}:${u.searchParams.get('query')}`;
      body = fmp[key] || [];
    }
    return { ok: true, status: 200, async json() { return body; } };
  };
  t.after(() => {
    global.fetch = originalFetch;
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    delete require.cache[SEARCH_ID];
    delete require.cache[GLOBAL_ID];
  });
  delete require.cache[SEARCH_ID];
  delete require.cache[GLOBAL_ID];
  return { search: require(SEARCH_ID), global: require(GLOBAL_ID), calls };
}

const profile = (symbol, isin, exchange, extra = {}) => [{
  symbol, isin, exchange, companyName: extra.companyName || `Company ${symbol}`, country: extra.country || isin.slice(0, 2),
  isAdr: false, isEtf: false, isFund: false, isActivelyTrading: true, industry: 'Industrials', ...extra,
}];

const NESTLE_FMP = {
  'search-name:nestle': [
    { symbol: 'NSRGY', exchange: 'OTC', name: 'Nestlé S.A.' },
    { symbol: 'NESM.DE', exchange: 'XETRA', name: 'Nestlé S.A.' },
    { symbol: 'NSTL.TO', exchange: 'TSX', name: 'Nestlé S.A.' },
    { symbol: 'NESN.SW', exchange: 'SIX', name: 'Nestlé S.A.' },
    { symbol: 'NESTF', exchange: 'NASDAQ', name: 'Nestle Leverage Shares 2x ETP' },
  ],
  'profile:NESM.DE': profile('NESM.DE', 'CH0038863350', 'XETRA', { country: 'CH' }),
  // A Canadian depositary receipt: its own CA ISIN on a Swiss company.
  'profile:NSTL.TO': profile('NSTL.TO', 'CA64108U1003', 'TSX', { country: 'CH' }),
  'profile:NESN.SW': profile('NESN.SW', 'CH0038863350', 'SIX', { companyName: 'Nestlé S.A.', exchangeFullName: 'SIX Swiss Exchange' }),
};

test('isValidIsin checks the ISO 6166 check digit', () => {
  const { isValidIsin } = require(GLOBAL_ID);
  assert.equal(isValidIsin('JP3633400001'), true);
  assert.equal(isValidIsin('CH0038863350'), true);
  assert.equal(isValidIsin('US0378331005'), true);
  assert.equal(isValidIsin('US0378331006'), false);
  assert.equal(isValidIsin('NOTANISIN'), false);
});

test('one row per company, on its home market; OTC, ETPs and depositary lines are dropped', async (t) => {
  const { global, calls } = load(t, { fmp: NESTLE_FMP });
  const rows = await global.searchGlobal('nestle');
  assert.deepEqual(rows, [{
    companyName: 'Nestlé S.A.', ticker: 'NESN.SW', industry: 'Industrials', exchange: 'SIX Swiss Exchange',
    country: 'CH', isin: 'CH0038863350', newCompany: true,
  }]);
  // The OTC line and the ETP are never profiled.
  const profiled = calls.filter(u => u.pathname.endsWith('/profile')).map(u => u.searchParams.get('symbol'));
  assert.deepEqual(profiled.sort(), ['NESM.DE', 'NESN.SW', 'NSTL.TO']);
});

test('an ADR and a fund are not companies to create', async (t) => {
  const { global } = load(t, {
    fmp: {
      'search-name:toyota': [
        { symbol: 'TM', exchange: 'NYSE', name: 'Toyota Motor Corporation' },
        { symbol: '7203.T', exchange: 'JPX', name: 'Toyota Motor Corp.' },
        { symbol: 'TOYF', exchange: 'NASDAQ', name: 'Toyota Holders' },
      ],
      'profile:TM': profile('TM', 'US8923313071', 'NYSE', { isAdr: true, country: 'JP' }),
      'profile:7203.T': profile('7203.T', 'JP3633400001', 'JPX'),
      'profile:TOYF': profile('TOYF', 'US0000000000', 'NASDAQ', { isFund: true }),
    },
  });
  assert.deepEqual((await global.searchGlobal('toyota')).map(r => r.ticker), ['7203.T']);
});

test('a company listed only abroad keeps its New York listing', async (t) => {
  const { global } = load(t, {
    fmp: {
      'search-name:spotify': [
        { symbol: '639.DE', exchange: 'XETRA', name: 'Spotify Technology S.A.' },
        { symbol: 'SPOT', exchange: 'NYSE', name: 'Spotify Technology S.A.' },
      ],
      'profile:639.DE': profile('639.DE', 'LU1778762911', 'XETRA', { country: 'SE' }),
      'profile:SPOT': profile('SPOT', 'LU1778762911', 'NYSE', { country: 'SE' }),
    },
  });
  assert.deepEqual((await global.searchGlobal('spotify')).map(r => r.ticker), ['SPOT']);
});

test('the shop search puts Wisdom first, drops new rows Wisdom already has, and marks every row orderable', async (t) => {
  const { search } = load(t, {
    wisdom: [
      { companyName: 'Nestle SA (old)', ticker: 'NESN.SW', companyCode: 'CH0038863350' },
      { companyName: 'Barclays', ticker: 'BARC.L', companyCode: 'GB0031348658' },
    ],
    fmp: {
      ...NESTLE_FMP,
      'search-name:nestle': [...NESTLE_FMP['search-name:nestle'], { symbol: 'NESTLEIND.NS', exchange: 'NSE', name: 'Nestlé India Limited' }],
      'profile:NESTLEIND.NS': profile('NESTLEIND.NS', 'INE239A01024', 'NSE', { country: 'IN', companyName: 'Nestlé India Limited' }),
    },
  });
  const rows = await search.searchCompanies('nestle', { global: true });
  assert.deepEqual(rows.map(r => [r.ticker, Boolean(r.newCompany), r.orderable]), [
    ['NESN.SW', false, true],
    // No longer limited to the US and Nordic venues: the gap fill now refreshes any listing.
    ['BARC.L', false, true],
    ['NESTLEIND.NS', true, true],
  ]);
  assert.equal(rows[2].isin, 'INE239A01024');
  assert.equal(rows[0].isin, undefined);
});

test('past the daily cap the shop search offers only what Wisdom has', async (t) => {
  const { search } = load(t, { wisdom: [], fmp: NESTLE_FMP });
  assert.deepEqual(await search.searchCompanies('nestle', { global: true, allowNew: false }), []);
});

test('the members area keeps its Wisdom-only, venue-limited list', async (t) => {
  const { search, calls } = load(t, {
    wisdom: [{ companyName: 'Barclays', ticker: 'BARC.L' }, { companyName: 'Nokia', ticker: 'NOKIA.HE' }],
    fmp: NESTLE_FMP,
  });
  const rows = await search.searchCompanies('members-only');
  assert.deepEqual(rows, [{ companyName: 'Nokia', ticker: 'NOKIA.HE', industry: undefined }]);
  assert.equal(calls.some(u => u.hostname.includes('financialmodelingprep')), false);
});

test('an exact ticker the symbol search misses is looked up directly', async (t) => {
  const { search } = load(t, {
    fmp: { 'profile:7203.T': profile('7203.T', 'JP3633400001', 'JPX', { companyName: 'Toyota Motor Corp.' }) },
  });
  const rows = await search.searchCompanies('7203.T', { global: true });
  assert.deepEqual(rows.map(r => [r.ticker, r.isin]), [['7203.T', 'JP3633400001']]);
});

test('an FMP outage leaves the Wisdom rows', async (t) => {
  const { search } = load(t, { wisdom: [{ companyName: 'Nokia', ticker: 'NOKIA.HE', companyCode: 'FI0009000681' }] });
  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    if (String(url).includes('financialmodelingprep')) return { ok: false, status: 503, async json() { return null; } };
    return originalFetch(url);
  };
  const rows = await search.searchCompanies('nokia', { global: true });
  assert.deepEqual(rows.map(r => r.ticker), ['NOKIA.HE']);
});

test('global search is off without its flag or an FMP key', async (t) => {
  const { search, calls } = load(t, { wisdom: [], fmp: NESTLE_FMP, env: { GLOBAL_SEARCH_ENABLED: 'false' } });
  assert.deepEqual(await search.searchCompanies('nestle', { global: true }), []);
  assert.equal(calls.some(u => u.hostname.includes('financialmodelingprep')), false);
});

test('a candidate Wisdom has under its ISIN is offered as Wisdom\'s row, not created again', async (t) => {
  const { search } = load(t, {
    wisdom: [],
    wisdomByCode: [
      { companyName: 'Neste Corporation', ticker: 'NESTE.HE', companyCode: 'FI0009013296' },
      { companyName: 'Prefix only', ticker: 'X.HE', companyCode: 'FI00090132960' },
    ],
    fmp: {
      'search-name:neste oyj': [{ symbol: 'NESTE.HE', exchange: 'HEL', name: 'Neste Oyj' }],
      'profile:NESTE.HE': profile('NESTE.HE', 'FI0009013296', 'HEL', { companyName: 'Neste Oyj' }),
    },
  });
  const rows = await search.searchCompanies('neste oyj', { global: true });
  assert.deepEqual(rows, [{ companyName: 'Neste Corporation', ticker: 'NESTE.HE', industry: undefined, orderable: true }]);
});

test('a candidate whose Wisdom check fails is left out rather than offered for creation', async (t) => {
  const { search } = load(t, {
    fmp: {
      'search-name:neste oyj': [{ symbol: 'NESTE.HE', exchange: 'HEL', name: 'Neste Oyj' }],
      'profile:NESTE.HE': profile('NESTE.HE', 'FI0009013296', 'HEL'),
    },
  });
  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    if (String(url).includes('code=')) return { ok: false, status: 500, statusText: 'boom', async json() { return null; } };
    return originalFetch(url);
  };
  assert.deepEqual(await search.searchCompanies('neste oyj', { global: true }), []);
});

test('another line of a company Wisdom lists in the same results is not offered as new', async (t) => {
  const { search } = load(t, {
    wisdom: [{ companyName: 'ASML Holding NV', ticker: 'ASML', companyCode: 'USN070592100' }],
    wisdomByCode: [],
    fmp: {
      'search-symbol:asml': [{ symbol: 'ASML.AS', exchange: 'AMS', name: 'ASML Holding N.V.' }],
      'profile:ASML.AS': profile('ASML.AS', 'NL0010273215', 'AMS', { companyName: 'ASML Holding N.V.' }),
    },
  });
  assert.deepEqual((await search.searchCompanies('asml', { global: true })).map(r => r.ticker), ['ASML']);
});
