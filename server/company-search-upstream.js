const { isCoveredTicker } = require('./search');

const UPSTREAM = process.env.COMPANY_SEARCH_UPSTREAM || 'https://files.valuatum.com/api/search-companies';
const TIMEOUT_MS = Number.parseInt(process.env.COMPANY_SEARCH_TIMEOUT_MS || '8000', 10);

async function searchCompaniesUpstream(query) {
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
    return data.results.map(toPublicCompany).filter(Boolean)
      .filter((company) => company.orderable || isCoveredTicker(company.ticker))
      .sort((a, b) => Number(b.ticker.toUpperCase() === query.toUpperCase()) - Number(a.ticker.toUpperCase() === query.toUpperCase()))
      .slice(0, 10);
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
    // Only for a company Wisdom does not have yet, and only server-side: the
    // checkout needs its ISIN; api/search-companies.js strips it for the browser.
    ...(company?.newCompany === true && isin ? { newCompany: true, isin } : {}),
  };
}

// What the browser sees of a row: no ISIN, and no word on whether Wisdom has
// the company — a buyer orders a report, not a data import.
function toBrowserCompany(company) {
  const { isin, newCompany, orderable, ...rest } = company;
  return rest;
}

module.exports = { searchCompaniesUpstream, toBrowserCompany };
