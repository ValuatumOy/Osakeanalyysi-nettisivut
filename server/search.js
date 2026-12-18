// Wisdom company-search proxy (Task B).
//
// The fresh-report picker must only offer companies Wisdom actually covers
// (a fixed followed universe): an empty result means "not covered", and a
// free-text order for an uncovered company would fail at render time.
//
// This module holds the Wisdom bearer token server-side and calls
// GET {WISDOM_REST_BASE}/rest/company?ticker=<q> (prefix match) or ?name=<q>
// (substring match). It returns a trimmed list — companyName, ticker, industry
// — and never exposes the token or the ISIN (companyCode) to the browser.
//
// ticker on the Wisdom result is SYMBOL.EXCHANGE (e.g. NESTE.HE) — exactly the
// companyCode the engine expects — so the picker carries it straight into the
// fresh-checkout call.
//
// Only companies listed where Wisdom's statements are kept current are offered:
// US listings (no suffix, EDGAR) and the Nordic and Baltic exchanges (CNS,
// NewsWeb). Since 29 October 2026 the other models in Wisdom (Tokyo, London,
// Toronto, ...) no longer get new statements, so a fresh report on them would be
// built on stale figures. The listing is read from the ticker suffix, not the
// ISIN (Toyota carries its US ADR ISIN) or the domicile (Cayman, Bermuda, ...).
// `.IS` is Istanbul, not Iceland (`.IC`). SEARCH_TICKER_VENUES overrides the
// list (comma-separated suffixes without the dot; US for no suffix).

const globalSearch = require('./global-search');

const REST_BASE = (process.env.WISDOM_REST_BASE || 'https://wisdom.valuatum.com').replace(/\/$/, '');
const TOKEN = () => process.env.WISDOM_API_TOKEN;
const TIMEOUT_MS = Number.parseInt(process.env.WISDOM_TIMEOUT_MS || '6000', 10);
const MAX_RESULTS = Number.parseInt(process.env.WISDOM_MAX_RESULTS || '10', 10);
// Shortest query sent to the worldwide lookup (newCompanies).
const MIN_GLOBAL_QUERY = 3;
const CACHE_TTL_MS = Number.parseInt(process.env.WISDOM_CACHE_TTL_MS || '60000', 10);
const DEFAULT_VENUES = 'US,ST,OL,CO,HE,IC,TL,RG,VS';

function coveredVenues() {
  return new Set(
    String(process.env.SEARCH_TICKER_VENUES || DEFAULT_VENUES)
      .split(',')
      .map((v) => v.trim().toUpperCase())
      .filter(Boolean),
  );
}

// The listing venue of a Wisdom ticker: the suffix after the last dot, or US
// for a ticker without one (TSLA, BRK-B).
function venueOf(ticker) {
  const dot = ticker.lastIndexOf('.');
  return dot === -1 ? 'US' : ticker.slice(dot + 1).toUpperCase();
}

function isCoveredTicker(ticker) {
  return coveredVenues().has(venueOf(String(ticker || '')));
}

// Small in-memory TTL cache so debounced keystrokes don't hammer Wisdom.
const cache = new Map(); // key -> { at, value }

function cacheGet(key) {
  const hit = cache.get(key);
  if (!hit) return undefined;
  if (Date.now() - hit.at > CACHE_TTL_MS) { cache.delete(key); return undefined; }
  return hit.value;
}

function cacheSet(key, value) {
  cache.set(key, { at: Date.now(), value });
  if (cache.size > 500) cache.delete(cache.keys().next().value); // crude cap
}

// A query "looks like a name" (rather than a ticker) if it contains whitespace.
// Tickers are single tokens (NESTE, NESTE.HE, TSLA); names have spaces.
function looksLikeName(query) {
  return /\s/.test(query);
}

// `target` points the call at another Trunk than Wisdom ({ base, token }): the
// test worker reads trunkdev, where the test collector lane creates companies.
async function getJson(path, target = {}, timeoutMs = TIMEOUT_MS) {
  const base = (target.base || REST_BASE).replace(/\/$/, '');
  const token = target.base ? target.token : TOKEN();
  if (!token) throw new Error(target.base ? `no API token for ${base}` : 'WISDOM_API_TOKEN is not set');
  const url = `${base}/rest/${path}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(url, {
      method: 'GET',
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      signal: controller.signal,
    });
  } catch (err) {
    throw new Error(err.name === 'AbortError' ? 'wisdom search timed out' : `wisdom search request failed: ${err.message}`);
  } finally {
    clearTimeout(timer);
  }

  if (res.status === 401 || res.status === 403) throw new Error(`wisdom auth rejected (${res.status}) — check WISDOM_API_TOKEN`);
  if (!res.ok) throw new Error(`wisdom search ${res.status}: ${res.statusText}`);

  return res.json().catch(() => null);
}

async function fetchWisdom(param, query, target = {}) {
  const data = await getJson(`company?${param}=${encodeURIComponent(query)}`, target);
  // The endpoint returns a JSON array; tolerate a {companies:[...]} envelope too.
  if (Array.isArray(data)) return data;
  if (data && Array.isArray(data.companies)) return data.companies;
  return [];
}

// A model's saved figures: { dataMap: { <period>: { <variable>: value } }, currentYear, ... }.
// Far bigger than a search answer, so it gets longer.
async function fetchModelData(fid, target = {}) {
  return getJson(`modeldata/${encodeURIComponent(fid)}`, target, Math.max(TIMEOUT_MS, 30000));
}

// Trim an upstream row to what the browser is allowed to see. Drops rows with no
// usable ticker (can't be rendered) and the ISIN (companyCode).
function toPublic(row) {
  const ticker = (row.ticker || '').trim();
  if (!ticker) return null;
  return {
    companyName: (row.companyName || '').trim() || ticker,
    ticker,
    industry: (row.industry || '').trim() || undefined,
  };
}

function dedupe(rows) {
  const seen = new Set();
  const out = [];
  for (const r of rows) {
    if (!r || seen.has(r.ticker)) continue;
    seen.add(r.ticker);
    out.push(r);
  }
  return out;
}

// Public API: resolve a user query to a list of companies a fresh report can be
// ordered for. Returns [] for "not covered" (empty upstream) — never throws for that case.
//
// options.global (the shop's picker; GLOBAL_SEARCH_ENABLED on):
// any listed company, not only the ones in Wisdom. Wisdom's rows come first and
// are no longer limited to the venues above, because the order's gap fill now
// fetches a company's missing reports wherever it is listed; after them come
// companies Wisdom does not have (server/global-search.js), each marked
// `newCompany`, which the order's gap fill creates in Trunk.
// Every row is then marked `orderable`, which the Vercel side trusts in place
// of its own venue list. options.allowNew === false leaves the new companies
// out (the daily cap on creations, server/lambda/api.js).
// Callers without options.global (the members area) get exactly the old list.
async function searchCompanies(rawQuery, options = {}) {
  return (await searchCompaniesWithStatus(rawQuery, options)).results;
}

// As searchCompanies, with `complete: false` when the worldwide lookup failed
// (a cold lookup can outlast its timeout): the Wisdom rows alone are then not
// the answer, so neither this cache nor a CDN may keep them.
async function searchCompaniesWithStatus(rawQuery, options = {}) {
  const query = String(rawQuery || '').trim();
  if (query.length < 1) return { results: [], complete: true };
  if (!TOKEN()) throw new Error('WISDOM_API_TOKEN is not set');

  const withGlobal = Boolean(options.global) && globalSearch.isEnabled();
  const allowNew = withGlobal && options.allowNew !== false;
  const key = `${withGlobal ? (allowNew ? 'g+' : 'g-') : 'w'}:${query.toLowerCase()}`;
  const cached = cacheGet(key);
  if (cached) return { results: cached, complete: true };

  // Route by shape: names (with spaces) go to ?name=, single tokens to ?ticker=.
  // For a single token, if the ticker prefix search comes back empty, fall back
  // to a name substring search so "neste" still finds "Neste Oyj".
  let rows;
  if (looksLikeName(query)) {
    rows = await fetchWisdom('name', query);
  } else {
    rows = await fetchWisdom('ticker', query);
    if (rows.length === 0) rows = await fetchWisdom('name', query);
  }

  const exactFirst = (a, b) => Number(b.ticker.toUpperCase() === query.toUpperCase()) - Number(a.ticker.toUpperCase() === query.toUpperCase());
  let result = dedupe(rows.map(toPublic).filter(Boolean))
    .filter((r) => withGlobal || isCoveredTicker(r.ticker))
    .sort(exactFirst)
    .slice(0, MAX_RESULTS);

  let complete = true;
  if (withGlobal) {
    result = result.map((r) => ({ ...r, orderable: true }));
    // One or two letters fit thousands of listed companies: those queries
    // stay with Wisdom, and the worldwide lookup starts from the third.
    if (allowNew && query.length >= MIN_GLOBAL_QUERY && result.length < MAX_RESULTS) {
      const found = await newCompanies(query, rows);
      complete = found.complete;
      result = [...result, ...found.rows].sort(exactFirst).slice(0, MAX_RESULTS);
    }
  }
  if (complete) cacheSet(key, result);
  return { results: result, complete };
}

// Companies for the query that Wisdom does not have, as far as a name and a
// ticker can tell; the ISIN settles it when the buyer picks one
// (resolveCompany). A lookup failure leaves the Wisdom rows alone.
async function newCompanies(query, wisdomRows) {
  const knownTickers = new Set(wisdomRows.map((row) => String(row.ticker || '').trim().toUpperCase()).filter(Boolean));
  let found = [];
  try {
    found = await globalSearch.searchGlobal(query);
  } catch (err) {
    console.warn('search: global company search failed:', err.message);
    return { rows: [], complete: false };
  }
  // The same company under another line (ASML's New York shares in Wisdom vs
  // ASML.AS) is Wisdom's, not new: the collector would refuse to create it.
  const knownNames = new Set(wisdomRows.map((row) => nameKey(row.companyName)).filter(Boolean));
  const candidates = found.filter((c) => !knownTickers.has(c.ticker) && !knownNames.has(nameKey(c.companyName)));
  // Wisdom's name search misses companies under another spelling ("neste oyj"
  // found no Neste), so each candidate's ticker is looked up too.
  const rows = await Promise.all(candidates.map(async (c) => {
    try {
      const known = (await wisdomExact('ticker', 'ticker', c.ticker))[0];
      return { ...(known ? toPublic(known) : c), orderable: true };
    } catch (err) {
      console.warn('search: Wisdom ticker check failed, candidate left out:', c.ticker, err.message);
      return null;
    }
  }));
  return { rows: dedupe(rows.filter(Boolean)), complete: true };
}

// The company behind a picked row, ready to be ordered:
//   { status: 'ready', company }  company.isin when Wisdom does not have it
//   { status: 'pending' }         the ISIN is still being looked up; ask again
//   { status: 'unavailable' }     a new company without a confirmed ISIN
//   { status: 'unknown' }         not a row the search offers
// A company Wisdom turns out to have under the ISIN (Toyota under another
// ticker) comes back as Wisdom's row.
async function resolveCompany(rawTicker, companyName, options = {}) {
  const ticker = String(rawTicker || '').trim().toUpperCase();
  const pick = (rows) => rows.find((row) => row.ticker.toUpperCase() === ticker);
  let match = pick(await searchCompanies(ticker, { ...options, global: true }));
  if (!match && companyName) match = pick(await searchCompanies(companyName, { ...options, global: true }));
  if (!match || !(match.orderable || isCoveredTicker(match.ticker))) return { status: 'unknown' };
  if (!match.newCompany) return { status: 'ready', company: match };

  const answer = await globalSearch.findIsin(match.ticker, match.companyName);
  if (answer.status === 'pending') return { status: 'pending' };
  if (answer.status !== 'found') return { status: 'unavailable' };
  const known = (await wisdomExact('code', 'companyCode', answer.isin)).map(toPublic).find(Boolean);
  return { status: 'ready', company: known ? { ...known, orderable: true } : { ...match, isin: answer.isin } };
}

// A company name without case, accents, punctuation or legal form, for telling
// two lines of one company apart from two companies ("ASML Holding N.V." and
// "ASML Holding NV" match; "Toyota Tsusho" and "Toyota Motor" do not).
const LEGAL_FORMS = new Set(['nv', 'plc', 'oyj', 'abp', 'ab', 'publ', 'asa', 'as', 'a', 's', 'sa', 'se', 'ag', 'inc',
  'corp', 'corporation', 'co', 'company', 'ltd', 'limited', 'llc', 'holding', 'holdings', 'group', 'the', 'spa', 'bhd', 'berhad', 'kk']);
function nameKey(name) {
  return String(name || '')
    .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/\./g, '').replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ')
    .split(' ').filter((word) => word && !LEGAL_FORMS.has(word)).join(' ');
}

// Wisdom's companies with exactly this ticker or ISIN (its filters
// prefix-match), remembered as long as a search result.
function wisdomExact(param, field, wanted) {
  const key = `${param}=${wanted}`;
  const hit = cacheGet(key);
  if (hit) return hit;
  const value = fetchWisdom(param, wanted)
    .then((rows) => rows.filter((row) => String(row[field] || '').trim().toUpperCase() === wanted));
  cacheSet(key, value);
  value.catch(() => cache.delete(key));
  return value;
}

module.exports = { searchCompanies, searchCompaniesWithStatus, resolveCompany, venueOf, isCoveredTicker, fetchWisdom, fetchModelData };
