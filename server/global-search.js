// Listed companies Wisdom does not have yet, for the fresh-report picker.
//
// Since wisdom-data-collector can create a company in Trunk from its ISIN
// (collector report-import.md §17.15, live 2026-12-09), a fresh order no longer
// needs the company to be in Wisdom: the order's gap fill creates it with five
// years of history before the report is rendered (server/reconciler.js).
//
// Both the search and the ISIN come from the collector's `company-lookup`
// Lambda (its core/company_lookup.py): one row per company on its home
// exchange, and, for a chosen company, an ISIN confirmed against its ticker.
// The two are separate calls because the ISIN takes seconds, at worst a web
// search of about half a minute, and only the company the buyer picks needs one.
//
// Off unless GLOBAL_SEARCH_ENABLED is true and COMPANY_LOOKUP_FUNCTION is set.

const FUNCTION = () => process.env.COMPANY_LOOKUP_FUNCTION || '';
const SEARCH_TIMEOUT_MS = Number.parseInt(process.env.COMPANY_LOOKUP_SEARCH_TIMEOUT_MS || '10000', 10);
const ISIN_TIMEOUT_MS = Number.parseInt(process.env.COMPANY_LOOKUP_ISIN_TIMEOUT_MS || '20000', 10);
const SEARCH_TTL_MS = 10 * 60 * 1000;

function isEnabled() {
  return /^(1|true|yes|on)$/i.test(process.env.GLOBAL_SEARCH_ENABLED || '') && Boolean(FUNCTION());
}

const ISIN_RE = /^[A-Z]{2}[A-Z0-9]{9}[0-9]$/;
const cache = new Map(); // query -> { at, value }

async function invoke(payload, timeoutMs) {
  const { InvokeCommand } = require('@aws-sdk/client-lambda');
  const { lambda } = require('./aws/clients');
  const res = await lambda().send(
    new InvokeCommand({ FunctionName: FUNCTION(), Payload: Buffer.from(JSON.stringify(payload)) }),
    { abortSignal: AbortSignal.timeout(timeoutMs) },
  );
  const body = JSON.parse(Buffer.from(res.Payload || []).toString('utf8') || 'null');
  if (res.FunctionError) throw new Error(`company-lookup ${payload.op}: ${body?.errorMessage || res.FunctionError}`);
  return body;
}

// Companies for a free-text query or a ticker, best match first. Rows:
// { companyName, ticker, industry, exchange, country, newCompany: true }.
// Throws when the lookup cannot be reached; [] when nothing fits.
async function searchGlobal(rawQuery) {
  const query = String(rawQuery || '').trim();
  if (!query || !isEnabled()) return [];
  const key = query.toLowerCase();
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < SEARCH_TTL_MS) return hit.value;
  const { companies } = await module.exports.invoke({ op: 'search', q: query }, SEARCH_TIMEOUT_MS);
  const value = (companies || []).filter((c) => c.ticker && c.companyName).map((c) => ({
    companyName: c.companyName,
    ticker: String(c.ticker).toUpperCase(),
    industry: c.industry || undefined,
    exchange: c.exchange || undefined,
    country: c.country || undefined,
    newCompany: true,
  }));
  cache.set(key, { at: Date.now(), value });
  if (cache.size > 1000) cache.delete(cache.keys().next().value);
  return value;
}

// { status: 'found', isin } | { status: 'pending' } (ask again in a few
// seconds) | { status: 'not_found' }. Throws when a source is down.
async function findIsin(ticker, companyName) {
  const answer = await module.exports.invoke({ op: 'isin', ticker, companyName }, ISIN_TIMEOUT_MS);
  if (answer?.status === 'found') {
    if (!ISIN_RE.test(answer.isin || '')) throw new Error(`company-lookup returned a malformed ISIN for ${ticker}`);
    return { status: 'found', isin: answer.isin };
  }
  return { status: answer?.status === 'pending' ? 'pending' : 'not_found' };
}

module.exports = { isEnabled, searchGlobal, findIsin, invoke, clearCache: () => cache.clear() };
