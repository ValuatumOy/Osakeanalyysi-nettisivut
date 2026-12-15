// Every Stripe Checkout the report shop sells, in one place.
//
// The Vercel functions under api/ and the since-retired Express server each
// carried their own copy of every session builder, reading their own env
// vars and drifting apart (the Express copies never learned about revisions
// at all). The functions now call these. The members Lambda shares the
// extra-round builder for the same reason: two doors, one product, one price.
//
// Ready-report callers pass the catalog entry in; fresh orders are resolved
// against the same covered-company search as the report picker before charging.

const { getStripePricing, includedRevisions } = require('./stripe-pricing');
const { isCoveredTicker } = require('./search');
const { searchCompaniesUpstream, resolveForOrder } = require('./company-search-upstream');

const MAX_EXTRA_ROUNDS = 10;

// Stripe Tax on every session this site creates. Prices are VAT-inclusive (the
// account default), so Stripe splits the VAT out of the advertised amount and a
// valid EU VAT id from another member state reverse-charges at the same gross
// with a 0 VAT line. A post-payment invoice carries the VAT breakdown and both
// VAT ids; it needs a Customer, which customer_creation provides for guests.
//
// existingCustomer: the session passes a `customer`. Checkout may then only
// compute tax and save the VAT id if it is allowed to write the billing address
// and business name back to that Customer, and customer_creation is rejected.
// invoice: false for subscription mode, which invoices on its own.
function taxParams({ existingCustomer = false, invoice = true } = {}) {
  return {
    automatic_tax: { enabled: true },
    tax_id_collection: { enabled: true },
    ...(existingCustomer
      ? { customer_update: { address: 'auto', name: 'auto' } }
      : { billing_address_collection: 'required' }),
    ...(invoice
      ? {
          ...(existingCustomer ? {} : { customer_creation: 'always' }),
          invoice_creation: {
            enabled: true,
            invoice_data: { footer: 'Valuatum Oy – AI Equity Reports' },
          },
        }
      : {}),
  };
}

// Tax fields for an inline price_data line item, matching the dashboard prices.
const INLINE_TAX = { tax_behavior: 'inclusive' };
const INLINE_PRODUCT_TAX = { tax_code: 'txcd_10000000' };

// A refusal the HTTP layer can pass straight through to the buyer, as
// opposed to an unexpected failure that should be logged and become a 500.
// The Stripe account is shared with other Valuatum sites, and every webhook
// in it receives every checkout. This tag on a session's metadata says the
// session is this site's; the webhook handles nothing without it.
const SITE_TAG = 'aiequityreports';

// Sessions created before the tag existed carry a reportId or the fresh
// flag instead. A checkout session lives 24 hours, so that fallback can go
// a day after the tag is deployed.
function isOurSession(session) {
  const meta = session?.metadata || {};
  return meta.site === SITE_TAG || meta.isFresh === 'true' || Boolean(meta.reportId);
}

class CheckoutError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'CheckoutError';
    this.status = status;
  }
}

function siteUrl() {
  return (process.env.SITE_URL || 'https://www.aiequityreports.com').replace(/\/+$/, '');
}

// A checkout session counts as done when it was paid, or when a promotion
// code brought the total to zero. A session charged only on delivery
// (captureOnDelivery, manual capture) is done once the card is authorized:
// Stripe completes it with payment_status "unpaid" and the reconciler captures
// the PaymentIntent when the report goes out.
function isCompletedCheckout(session) {
  return session?.payment_status === 'paid'
    || (session?.status === 'complete' && session?.payment_status === 'no_payment_required' && session?.amount_total === 0)
    || (session?.status === 'complete' && session?.payment_status === 'unpaid' && session?.metadata?.captureOnDelivery === 'true');
}

// NEW_COMPANY_MANUAL_CAPTURE: charge an order for a company Wisdom does not
// have yet only when its report is delivered. Off by default because Stripe
// refuses invoice_creation with manual capture, so such an order gets a
// receipt but no invoice with the VAT breakdown.
function manualCaptureForNewCompanies() {
  return /^(1|true|yes|on)$/i.test(process.env.NEW_COMPANY_MANUAL_CAPTURE || '');
}

// The durable, emailable page for an order that carries revisions. The
// checkout session id is the order id everywhere.
function orderPageUrl(sessionId) {
  return `${siteUrl()}/order/index.html?session_id=${encodeURIComponent(sessionId)}`;
}

// The Stripe Price when the kind resolved to one, otherwise an inline amount.
// The inline branch exists only for the two base kinds, which keep a
// hardcoded fallback so the shop stays open when Stripe cannot be reached.
function lineItem(pricing, { name, description, quantity = 1 }) {
  if (pricing.priceId) return { price: pricing.priceId, quantity };
  return {
    price_data: {
      currency: pricing.currency || 'eur',
      product_data: { name, description, ...INLINE_PRODUCT_TAX },
      unit_amount: pricing.unitAmount,
      ...INLINE_TAX,
    },
    quantity,
  };
}

function isFreeReport(report) {
  return Boolean(report.isFree) || Number(report.price) <= 0;
}

// Which price kind a catalog report sells under. A free report has nothing
// to sell on its own; it becomes purchasable only together with revisions.
function readyReportKind(report, withRevisions) {
  if (!withRevisions) {
    if (isFreeReport(report)) throw new CheckoutError(400, 'Report is free');
    return 'ready';
  }
  // Never trust the client's button state alone — a report only supports
  // revisions when the engine jobId that produced it was recoverable.
  if (!report.revisable) throw new CheckoutError(400, 'This report does not support revisions');
  return isFreeReport(report) ? 'free-revisions' : 'ready-revisions';
}

function readyReportCopy(report, kind, included) {
  const name = report.name || report.companyName;
  if (kind === 'free-revisions') {
    return {
      name: `Report Revisions - ${name}`,
      description: `${report.ticker} - ${included} report-revision requests on the free report.`,
    };
  }
  if (kind === 'ready-revisions') {
    return {
      name: `AI Equity Report + Revisions - ${name}`,
      description: `${report.ticker} - Full PDF, plus ${included} report-revision requests after purchase.`,
    };
  }
  return {
    name: `AI Equity Report - ${name}`,
    description: `${report.ticker} - Full PDF with value pool analysis, reverse valuation, risks & financials.`,
  };
}

// A ready (already published) catalog report, with or without revisions.
async function createReadyReportCheckout(stripe, report, options = {}) {
  if (!report) throw new CheckoutError(404, 'Report not found');
  const withRevisions = Boolean(options.withRevisions);
  const kind = readyReportKind(report, withRevisions);
  const pricing = await getStripePricing(stripe, kind, { bypassCache: true });
  const included = withRevisions ? includedRevisions(pricing) : 0;

  return stripe.checkout.sessions.create({
    payment_method_types: ['card'],
    line_items: [lineItem(pricing, readyReportCopy(report, kind, included))],
    mode: 'payment',
    allow_promotion_codes: true,
    ...taxParams(),
    metadata: {
      site: SITE_TAG,
      reportId: report.id,
      reportName: report.name || report.companyName || '',
      reportFileName: report.fileName || '',
      reportDate: report.reportDate || '',
      revisable: report.revisable ? 'true' : 'false',
      ticker: report.ticker || '',
      price: String(pricing.unitAmount / 100),
      // What was actually bought. A free report's buyer paid for revisions
      // only, and the receipt page and email must not thank them for a
      // report they already had — the catalog's free flag rotates weekly,
      // so the session is the durable record of that.
      kind,
      withRevisions: withRevisions ? 'true' : 'false',
      revisionsAllowed: String(included),
      // A signed-in member's purchase belongs to the member, whichever email
      // they give Stripe. The members webhook links it to their account.
      ...(options.userId ? { userId: options.userId } : {}),
    },
    success_url: `${siteUrl()}/checkout/success.html?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${siteUrl()}/reports.html`,
  });
}

// A same-site path, or the catalog. Anything with a scheme, a host or a
// traversal is refused rather than sanitised.
function cancelPath(requested) {
  const raw = String(requested || '');
  if (!/^\/[A-Za-z0-9\-._~/]*(?:#[A-Za-z0-9\-._~]*)?$/.test(raw) || raw.includes('//') || raw.includes('..')) {
    return '/reports.html#order-fresh';
  }
  return raw;
}

function freshReportCopy(company, ticker, withRevisions, included) {
  const label = `${company}${ticker ? ` (${ticker})` : ''}`;
  return withRevisions
    ? {
      name: `Fresh AI Equity Report + Revisions - ${company}`,
      description: `Latest-data report for ${label}, plus ${included} report-revision requests after delivery.`,
    }
    : {
      name: `Fresh AI Equity Report - ${company}`,
      description: `Latest-data report for ${label}. Delivered by email, usually within an hour.`,
    };
}

// A report generated on demand for a company, with or without revisions.
// How long the checkout waits for a new company's ISIN. The order form asks for
// it as soon as a company is picked, so this is rarely used.
const ISIN_WAIT_MS = Number.parseInt(process.env.ISIN_WAIT_MS || '25000', 10);

async function createFreshReportCheckout(stripe, order = {}) {
  const requestedCompany = String(order.company || '').trim();
  if (!requestedCompany) throw new CheckoutError(400, 'Company name required');
  let ticker = String(order.ticker || '').trim().toUpperCase();
  if (!ticker) throw new CheckoutError(400, 'Select a company from the search results before ordering.');
  // The search decides what can be ordered: with global search on (the API
  // marks its rows `orderable`) any listed company, otherwise the covered venues.
  let match;
  try {
    const results = await searchCompaniesUpstream(ticker);
    match = results.find(item => item.ticker.toUpperCase() === ticker);
    // A short ticker can be hidden by the upstream's prefix-result limit.
    // Retry by name, but still require the exact ticker before charging.
    if (!match && requestedCompany.toUpperCase() !== ticker) {
      const byName = await searchCompaniesUpstream(requestedCompany);
      match = byName.find(item => item.ticker.toUpperCase() === ticker);
    }
  } catch {
    throw new CheckoutError(503, 'Company lookup is temporarily unavailable. Please try again shortly.');
  }
  if (!match || !(match.orderable || isCoveredTicker(ticker))) {
    throw new CheckoutError(400, 'This listing is not covered for fresh reports. Select a company from the search results or request coverage.');
  }
  // A company Wisdom does not have yet: the order's gap fill creates it in
  // Trunk from its ISIN, which the API looks up (never the browser). No ISIN,
  // no sale: the order could not be delivered.
  if (match.newCompany) {
    let answer;
    try {
      answer = await resolveForOrder(ticker, match.companyName, { waitMs: ISIN_WAIT_MS });
    } catch {
      answer = { status: 'pending' };
    }
    if (answer.status === 'pending') {
      throw new CheckoutError(503, 'We are still looking this company up. Please try again in a minute.');
    }
    if (answer.status !== 'ready' || !answer.company) {
      throw new CheckoutError(400, 'We cannot offer a report on this company yet. Please request coverage instead.');
    }
    match = answer.company;
    ticker = match.ticker.toUpperCase();
  }
  const company = match.companyName;
  const newCompany = Boolean(match.newCompany && match.isin);
  const captureOnDelivery = newCompany && manualCaptureForNewCompanies();
  const withRevisions = Boolean(order.withRevisions);
  const pricing = await getStripePricing(stripe, withRevisions ? 'fresh-revisions' : 'fresh', { bypassCache: true });
  const included = withRevisions ? includedRevisions(pricing) : 0;

  return stripe.checkout.sessions.create({
    payment_method_types: ['card'],
    line_items: [lineItem(pricing, freshReportCopy(company, ticker, withRevisions, included))],
    mode: 'payment',
    allow_promotion_codes: true,
    // Stripe refuses invoice_creation together with manual capture.
    ...taxParams({ invoice: !captureOnDelivery }),
    ...(captureOnDelivery ? { payment_intent_data: { capture_method: 'manual' } } : {}),
    customer_email: order.email || undefined,
    metadata: {
      site: SITE_TAG,
      isFresh: 'true',
      company,
      ticker,
      exchange: order.exchange || match.exchange || '',
      customerEmail: order.email || '',
      purpose: order.purpose || '',
      source: order.source || '',
      withRevisions: withRevisions ? 'true' : 'false',
      revisionsAllowed: String(included),
      ...(newCompany ? { newCompany: 'true', isin: match.isin } : {}),
      ...(captureOnDelivery ? { captureOnDelivery: 'true' } : {}),
    },
    success_url: `${siteUrl()}/checkout/success.html?session_id={CHECKOUT_SESSION_ID}&type=fresh`,
    // Abandoning the checkout returns to the page the order was started from —
    // a company page otherwise dropped its buyer on the catalog, which is the
    // one place their company is hardest to find again.
    cancel_url: `${siteUrl()}${cancelPath(order.returnTo)}`,
  });
}

function clampRounds(value) {
  return Math.min(MAX_EXTRA_ROUNDS, Math.max(1, Math.round(Number(value) || 1)));
}

// More revision rounds on an order somebody already has. Nothing is credited
// here: the members Lambda's billing webhook reads the `extraRevisions`
// metadata off every completed checkout in the account, so an abandoned
// return trip cannot lose rounds that were paid for.
//
// `extraMetadata` is for the caller's own bookkeeping (the members door adds
// the buyer's userId for its audit trail); it can never override the keys
// the webhook credits from.
async function createExtraRoundsCheckout(stripe, { orderId, rounds, email, companyLabel, successUrl, cancelUrl, extraMetadata } = {}) {
  if (!orderId) throw new CheckoutError(400, 'Missing order id');
  const quantity = clampRounds(rounds);
  const pricing = await getStripePricing(stripe, 'extra-revision', { bypassCache: true });

  const session = await stripe.checkout.sessions.create({
    mode: 'payment',
    allow_promotion_codes: true,
    ...taxParams(),
    ...(email ? { customer_email: email } : {}),
    line_items: [lineItem(pricing, {
      quantity,
      name: `Extra revision round — ${companyLabel || 'your report'}`,
      description: 'One more round of steering on a report you already have.',
    })],
    metadata: {
      site: SITE_TAG,
      ...(extraMetadata || {}),
      extraRevisions: String(quantity),
      generationId: orderId,
    },
    success_url: successUrl,
    cancel_url: cancelUrl,
  });
  return { session, rounds: quantity, priceEur: (quantity * pricing.unitAmount) / 100 };
}

// True when the session bought revisions on a report the buyer already had
// for free — the PDF was never the purchase.
function isRevisionsOnly(session) {
  return session?.metadata?.kind === 'free-revisions';
}

module.exports = {
  CheckoutError,
  SITE_TAG,
  isOurSession,
  isRevisionsOnly,
  MAX_EXTRA_ROUNDS,
  cancelPath,
  clampRounds,
  createExtraRoundsCheckout,
  createFreshReportCheckout,
  createReadyReportCheckout,
  isCompletedCheckout,
  lineItem,
  taxParams,
  INLINE_TAX,
  INLINE_PRODUCT_TAX,
  orderPageUrl,
  readyReportKind,
  siteUrl,
};
