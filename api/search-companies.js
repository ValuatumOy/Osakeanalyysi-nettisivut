const { reportError } = require('../server/email');
const { searchCompaniesUpstreamWithStatus, resolveForOrder, toBrowserCompany } = require('../server/company-search-upstream');

module.exports = async (req, res) => {
  if (req.method !== 'GET') return res.status(405).end();

  // ?check=<ticker>&name=: can the picked company be ordered? Here rather than in
  // a function of its own because the Vercel plan's function count is used up.
  const check = String(req.query?.check || '').trim();
  if (check) {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const { status } = await resolveForOrder(check.slice(0, 20), String(req.query?.name || '').slice(0, 200));
      return res.status(200).json({ status });
    } catch (error) {
      console.error('search-companies check:', error.message);
      return res.status(502).json({ error: 'Company lookup is temporarily unavailable' });
    }
  }

  const query = String(req.query?.q || '').trim();
  if (!query || query.length > 100) {
    return res.status(400).json({ error: 'A valid company search query is required' });
  }

  try {
    const { results: rows, partial } = await searchCompaniesUpstreamWithStatus(query);
    const results = rows.map(toBrowserCompany);
    res.setHeader('Cache-Control', partial ? 'no-store' : 's-maxage=60, stale-while-revalidate=300');
    return res.status(200).json({ query, results });
  } catch (error) {
    console.error('search-companies:', error.message);
    await reportError('vercel search-companies', error, { query: req.query?.q });
    return res.status(502).json({ error: 'Company search is temporarily unavailable' });
  }
};
