// Listed companies Wisdom does not have yet, for the fresh-report picker.
//
// Since wisdom-data-collector can create a company in Trunk from its ISIN
// (collector report-import.md §17.15, live 2026-12-09), a fresh order no longer
// needs the company to be in Wisdom: the order's gap fill creates it with five
// years of history before the report is rendered (server/reconciler.js). What
// the shop needs before charging is the company's home-market ordinary share:
// its ISIN, which keys the company in Trunk, and its ticker.
//
// FMP (financialmodelingprep.com, the data supplier the report engine already
// uses) gives both: `search-name` / `search-symbol` find the listings, and each
// listing's `profile` carries the company ISIN, so the listings of one company
// group under it and the one on an exchange of the ISIN's country is the home
// line. Yahoo's ISIN lookup, which the collector uses as a hint, returns nothing
// for most non-US tickers (checked 2026-12-14: 7203.T, SHEL.L, RY.TO, NESN.SW).
//
// Only ordinary shares are offered: OTC lines, German regional exchanges, ETFs,
// funds, ADRs and other depositary lines are dropped, because the collector
// refuses to create a company from them (depositary_isin, non_ordinary_share)
// and a refused creation is an order that cannot be delivered. The collector
// still makes the final call; this only keeps the obvious refusals out of the
// list.
//
// Off unless GLOBAL_SEARCH_ENABLED is true and FMP_API_KEY is set.

const FMP_BASE = () => (process.env.FMP_API_BASE || 'https://financialmodelingprep.com/stable').replace(/\/$/, '');
const API_KEY = () => process.env.FMP_API_KEY || '';
const TIMEOUT_MS = Number.parseInt(process.env.FMP_TIMEOUT_MS || '5000', 10);
// Listings profiled per search: each is one FMP call (cached for a day).
const MAX_PROFILED = Number.parseInt(process.env.GLOBAL_SEARCH_MAX_PROFILED || '10', 10);
const PROFILE_TTL_MS = 24 * 60 * 60 * 1000;
const SEARCH_TTL_MS = 10 * 60 * 1000;

function isEnabled() {
  return /^(1|true|yes|on)$/i.test(process.env.GLOBAL_SEARCH_ENABLED || '') && Boolean(API_KEY());
}

// FMP exchange code -> ISO country of the exchange (FMP /available-exchanges,
// 2026-12-14; FMP writes the UK as "UK", an ISIN as GB). Exchanges left out are
// never a company's home line: OTC, the German regional floors and Frankfurt's
// (XETRA is the German home market), the International Order Book, CBOE (ETFs),
// pan-European venues and Moscow.
const EXCHANGE_COUNTRY = {
  NYSE: 'US', NASDAQ: 'US', AMEX: 'US',
  TSX: 'CA', TSXV: 'CA', NEO: 'CA', CNQ: 'CA',
  LSE: 'GB', DUB: 'IE', AMS: 'NL', BRU: 'BE', PAR: 'FR', LIS: 'PT', BME: 'ES', MIL: 'IT',
  XETRA: 'DE', SIX: 'CH', VIE: 'AT', WSE: 'PL', PRA: 'CZ', ATH: 'GR', IST: 'TR',
  STO: 'SE', HEL: 'FI', CPH: 'DK', OSL: 'NO', ICE: 'IS',
  JPX: 'JP', KSC: 'KR', KOE: 'KR', HKSE: 'HK', SHH: 'CN', SHZ: 'CN', TAI: 'TW', TWO: 'TW',
  NSE: 'IN', BSE: 'IN', ASX: 'AU', NZE: 'NZ', SES: 'SG', KLS: 'MY', SET: 'TH', JKT: 'ID',
  SAO: 'BR', MEX: 'MX', BUE: 'AR', SGO: 'CL', JNB: 'ZA',
  SAU: 'SA', TLV: 'IL', DFM: 'AE', DOH: 'QA',
};

// Crown dependencies and Ireland list their companies in London; their ISIN
// country is not the exchange's.
const HOME_ALSO = { GB: ['JE', 'GG', 'IM'] };

// ISIN countries whose lines on a foreign company are depositary receipts with
// an ISIN of their own: US ADRs, Canadian CDRs (NSTL.TO, NOVO.TO), Argentine
// CEDEARs (RIO.BA), Brazilian BDRs, Mexican SIC lines. FMP does not flag the
// CDRs and CEDEARs as ADRs, but gives the company's own country.
const DEPOSITARY_ISIN_COUNTRIES = new Set(['US', 'CA', 'AR', 'BR', 'MX']);

// Names of lines that are not a company's ordinary share.
const NOT_A_SHARE = /\b(ETF|ETP|ETN|UCITS|fund|trust units?|notes?|bonds?|debentures?|warrants?|rights?|preferred|preference|pref|depositary|ADR|ADS|GDR|CDR|CEDEAR|ADRhedged|leverage shares|daily|3x|2x|-1x)\b/i;

const ISIN_RE = /^[A-Z]{2}[A-Z0-9]{9}[0-9]$/;

// ISO 6166 check digit (Luhn over the letters spelled as numbers).
function isValidIsin(value) {
  const isin = String(value || '').toUpperCase();
  if (!ISIN_RE.test(isin)) return false;
  const digits = isin.slice(0, 11).split('').map(ch => (/[A-Z]/.test(ch) ? String(ch.charCodeAt(0) - 55) : ch)).join('');
  let sum = 0;
  for (let i = 0; i < digits.length; i += 1) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 0) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return (10 - (sum % 10)) % 10 === Number(isin[11]);
}

const cache = new Map(); // key -> { at, ttl, value }
function cached(key, ttl, compute) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < hit.ttl) return hit.value;
  const value = compute();
  cache.set(key, { at: Date.now(), ttl, value });
  // A failed call is not remembered.
  Promise.resolve(value).catch(() => cache.delete(key));
  if (cache.size > 3000) cache.delete(cache.keys().next().value);
  return value;
}

async function fmp(path, params) {
  const query = new URLSearchParams({ ...params, apikey: API_KEY() });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let res;
  try {
    res = await fetch(`${FMP_BASE()}/${path}?${query}`, { headers: { accept: 'application/json' }, signal: controller.signal });
  } catch (err) {
    throw new Error(err.name === 'AbortError' ? `FMP ${path} timed out` : `FMP ${path} failed: ${err.message}`);
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) throw new Error(`FMP ${path} ${res.status}`);
  const data = await res.json().catch(() => null);
  return Array.isArray(data) ? data : [];
}

function profile(symbol) {
  return cached(`profile:${symbol}`, PROFILE_TTL_MS, async () => (await fmp('profile', { symbol }))[0] || null);
}

function exchangeCountry(code) {
  return EXCHANGE_COUNTRY[String(code || '').toUpperCase()] || '';
}

// A search hit worth profiling: a listing on an exchange that can be a home
// market, under a name that is not a fund, an ETP or a depositary line.
function plausibleListing(hit) {
  return Boolean(hit && hit.symbol && exchangeCountry(hit.exchange) && !NOT_A_SHARE.test(String(hit.name || '')));
}

// The profile of an ordinary share, actively traded, with a valid ISIN that is
// the company's own (not a depositary line's).
function ordinaryShare(p) {
  if (!(p && p.symbol && isValidIsin(p.isin))) return false;
  if (p.isAdr === true || p.isEtf === true || p.isFund === true || p.isActivelyTrading === false) return false;
  if (NOT_A_SHARE.test(String(p.companyName || ''))) return false;
  const isinCountry = String(p.isin).slice(0, 2).toUpperCase();
  const domicile = String(p.country || '').toUpperCase();
  return !(DEPOSITARY_ISIN_COUNTRIES.has(isinCountry) && domicile && domicile !== isinCountry);
}

// Is this listing on the ISIN's home market?
function isHomeListing(p) {
  const country = exchangeCountry(p.exchange);
  const isinCountry = String(p.isin).slice(0, 2).toUpperCase();
  return Boolean(country) && (country === isinCountry || (HOME_ALSO[country] || []).includes(isinCountry));
}

// Which listing of one ISIN to offer: the home market's, else New York, else
// London, else whichever the search found first.
function listingRank(p) {
  if (isHomeListing(p)) return 0;
  const country = exchangeCountry(p.exchange);
  if (country === 'US') return 1;
  if (country === 'GB') return 2;
  return 3;
}

function toCandidate(p) {
  return {
    companyName: String(p.companyName || p.symbol).trim(),
    ticker: String(p.symbol).trim().toUpperCase(),
    industry: String(p.industry || '').trim() || undefined,
    exchange: String(p.exchangeFullName || p.exchange || '').trim() || undefined,
    country: String(p.country || '').trim() || undefined,
    isin: String(p.isin).toUpperCase(),
    newCompany: true,
  };
}

// Companies for a free-text query, best match first, one row per company (its
// home line). Rows: { companyName, ticker, industry, exchange, country, isin,
// newCompany: true }. Throws when FMP cannot be reached; [] when nothing fits.
function searchGlobal(rawQuery) {
  const query = String(rawQuery || '').trim();
  if (!query || !isEnabled()) return Promise.resolve([]);
  return cached(`search:${query.toLowerCase()}`, SEARCH_TTL_MS, async () => {
    const [bySymbol, byName] = await Promise.all([
      fmp('search-symbol', { query, limit: '20' }),
      fmp('search-name', { query, limit: '50' }),
    ]);
    // An exact ticker first, then FMP's own order (symbol hits, then name hits).
    const exact = bySymbol.filter(hit => String(hit.symbol).toUpperCase() === query.toUpperCase());
    const seen = new Set();
    const listings = [...exact, ...bySymbol, ...byName]
      .filter(plausibleListing)
      .filter(hit => !seen.has(hit.symbol) && seen.add(hit.symbol))
      .slice(0, MAX_PROFILED);

    const profiles = await Promise.all(listings.map(hit => profile(hit.symbol).catch(() => null)));
    // One row per ISIN, in first-seen order, on its home-market listing when
    // the search found one; a company listed only abroad (Spotify: LU ISIN,
    // NYSE) keeps its foreign listing, and the collector settles the ticker.
    const byIsin = new Map();
    for (const p of profiles) {
      if (!ordinaryShare(p)) continue;
      const isin = p.isin.toUpperCase();
      const held = byIsin.get(isin);
      if (!held || listingRank(p) < listingRank(held)) byIsin.set(isin, p);
    }
    return [...byIsin.values()].map(toCandidate);
  });
}

// The candidate for one exact ticker (the checkout re-checks the buyer's
// choice), or null when it is not an ordinary share on an exchange that can be
// a home market.
async function lookupTicker(rawTicker) {
  const ticker = String(rawTicker || '').trim().toUpperCase();
  if (!ticker || !isEnabled()) return null;
  const p = await profile(ticker);
  if (!ordinaryShare(p) || !exchangeCountry(p.exchange)) return null;
  if (String(p.symbol).toUpperCase() !== ticker) return null;
  return toCandidate(p);
}

function clearCache() {
  cache.clear();
}

module.exports = {
  isEnabled, searchGlobal, lookupTicker, isValidIsin, isHomeListing, ordinaryShare, clearCache,
  EXCHANGE_COUNTRY,
};
