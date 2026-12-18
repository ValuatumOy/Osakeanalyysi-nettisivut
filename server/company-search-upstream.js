const { isCoveredTicker } = require('./search');

const UPSTREAM = process.env.COMPANY_SEARCH_UPSTREAM || 'https://files.valuatum.com/api/search-companies';
const TIMEOUT_MS = Number.parseInt(process.env.COMPANY_SEARCH_TIMEOUT_MS || '15000', 10);

async function searchCompaniesUpstream(query) {
  return (await searchCompaniesUpstreamWithStatus(query)).results;
}

// `partial`: the API's worldwide lookup failed, so these rows are Wisdom's
// alone and no cache may keep them. The timeout outlasts the API's own wait
// for that lookup (10 s, a cold start).
async function searchCompaniesUpstreamWithStatus(query) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(`${UPSTREAM}?q=${encodeURIComponent(query)}`, {
      headers: { accept: 'application/json' },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`upstream returned ${response.status}`);
    const data = await response.json();
    if (!Array.isArray(data?.results)) throw new Error('upstream returned invalid company results');
    // `orderable` is the API's word that a fresh report can be ordered for the
    // row whatever its venue (global search on); otherwise the venue list decides.
    const results = data.results.map(toPublicCompany).filter(Boolean)
      .filter((company) => company.orderable || isCoveredTicker(company.ticker))
      .sort((a, b) => Number(b.ticker.toUpperCase() === query.toUpperCase()) - Number(a.ticker.toUpperCase() === query.toUpperCase()))
      .slice(0, 10);
    return { results, partial: data.partial === true };
  } finally {
    clearTimeout(timeout);
  }
}

function toPublicCompany(company) {
  const ticker = String(company?.ticker || '').trim();
  if (!ticker) return null;
  const isin = String(company?.isin || '').trim().toUpperCase();
  return {
    companyName: String(company?.companyName || '').trim() || ticker,
    ticker,
    industry: String(company?.industry || '').trim() || undefined,
    ...(company?.exchange ? { exchange: String(company.exchange).trim() } : {}),
    ...(company?.orderable === true ? { orderable: true } : {}),
    // Only for a company Wisdom does not have yet, and only server-side
    // (api/search-companies.js strips both). The ISIN comes with resolveForOrder.
    ...(company?.newCompany === true ? { newCompany: true, ...(isin ? { isin } : {}) } : {}),
  };
}

// The API's word on one picked company: { status: 'ready', company } |
// { status: 'pending' | 'unavailable' | 'unknown' } (server/search.js
// resolveCompany). `waitMs` keeps asking while the ISIN is being looked up.
async function resolveForOrder(ticker, name, { waitMs = 0 } = {}) {
  const url = new URL(UPSTREAM.replace(/search-companies$/, 'company-order'));
  url.searchParams.set('ticker', ticker);
  url.searchParams.set('name', name || '');
  const deadline = Date.now() + waitMs;
  for (;;) {
    const response = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(28000) });
    if (!response.ok) throw new Error(`upstream returned ${response.status}`);
    const answer = await response.json();
    if (answer.status !== 'pending' || Date.now() + 3000 > deadline) {
      return answer.status === 'ready' ? { status: 'ready', company: toPublicCompany(answer.company) } : answer;
    }
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
}

// What the browser sees of a row: no ISIN, and no word on whether Wisdom has
// the company — a buyer orders a report, not a data import.
function toBrowserCompany(company) {
  const { isin, newCompany, orderable, ...rest } = company;
  return rest;
}

module.exports = { searchCompaniesUpstream, searchCompaniesUpstreamWithStatus, resolveForOrder, toBrowserCompany };
